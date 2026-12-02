'use strict';

const { conversationIdForProject } = require('../utils/conversationId');
const { RUNNING_RECONCILE_MIN_AGE_MS } = require('./operatorScheduleService');
const {
  parseTerminalEventPayload,
  isTerminalEventForInvocation,
} = require('./terminalEventReconciliation');
const { evaluateArtifactPrecheck } = require('./precheckEvaluator');
const {
  cwdFromWorkspacePath,
  repoSourceHash,
  resolveMaterializedRepoCwd,
} = require('../utils/repoOperatorThread');

const DEFAULT_INTERVAL_MS = 20000;
const DEFAULT_MAX_JOBS = 20;
// A delivery can cold-spawn an Operator (materialize → clone → CLI spawn), so
// deliveries run in parallel lanes rather than one after another: a slow or
// hung one must not hold up every other Operator's turn (issue #458 allows
// "per-job timeout OR isolation" — this is the isolation half).
//
// Kept deliberately small. Operator materialization does NOT pass through the
// worker materialization gate (that counter is `is_manager = 0`), so this is
// the only bound on concurrent clones/CLI spawns from the scheduler. 2 matches
// the per-node worker default.
const DEFAULT_MAX_CONCURRENT_DELIVERIES = 2;
const DEFAULT_MAX_CONCURRENT_PRECHECKS = 2;
const DEFAULT_RUNNING_STALE_MS = RUNNING_RECONCILE_MIN_AGE_MS;
const RETRY_BASE_MS = 60 * 1000;
const RETRY_CAP_MS = 15 * 60 * 1000;
const RETRY_JITTER_RATIO = 0.2;

function retryDelayMs(attempts, random = Math.random) {
  const exponent = Math.max(0, Math.min(30, Number(attempts || 1) - 1));
  const nominal = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * (2 ** exponent));
  const sample = Math.max(0, Math.min(1, Number(random()) || 0));
  const jittered = nominal * (1 - RETRY_JITTER_RATIO + (2 * RETRY_JITTER_RATIO * sample));
  return Math.min(RETRY_CAP_MS, Math.round(jittered));
}

function createOperatorScheduler({
  operatorScheduleService,
  conversationService,
  managerRegistry,
  projectService,
  nodeService,
  verifyCheckService,
  runService,
  eventBus,
  canStartWork = () => true,
  logger,
  intervalMs = DEFAULT_INTERVAL_MS,
  maxJobs = DEFAULT_MAX_JOBS,
  maxConcurrentDeliveries = DEFAULT_MAX_CONCURRENT_DELIVERIES,
  maxConcurrentPrechecks = DEFAULT_MAX_CONCURRENT_PRECHECKS,
  runningStaleMs = DEFAULT_RUNNING_STALE_MS,
  clock = () => new Date(),
  random = Math.random,
  artifactPrecheckEvaluator = evaluateArtifactPrecheck,
} = {}) {
  if (!operatorScheduleService) throw new Error('operatorScheduleService is required');
  const log = logger || ((message) => console.warn(`[operator-scheduler] ${message}`));
  let timer = null;
  let inflight = null;
  let unsubscribe = null;
  let stopped = false;
  const configuredRunningStaleMs = Number(runningStaleMs);
  const runningReconcileAgeMs = Number.isFinite(configuredRunningStaleMs)
    && configuredRunningStaleMs >= 0
    ? configuredRunningStaleMs
    : DEFAULT_RUNNING_STALE_MS;
  const configuredConcurrency = Number(maxConcurrentDeliveries);
  const deliveryConcurrency = Number.isInteger(configuredConcurrency) && configuredConcurrency > 0
    ? configuredConcurrency
    : DEFAULT_MAX_CONCURRENT_DELIVERIES;
  const configuredPrecheckConcurrency = Number(maxConcurrentPrechecks);
  const precheckConcurrency = Number.isInteger(configuredPrecheckConcurrency)
    && configuredPrecheckConcurrency > 0
    ? configuredPrecheckConcurrency
    : DEFAULT_MAX_CONCURRENT_PRECHECKS;

  // Returns { cwd, generation } for the workspace the evaluation will ACTUALLY
  // read, never the project row's idea of it: reporting project.source_generation
  // while reading a thread workspace built from an older generation would let a
  // mid-flight workspace swap pass the three-way commit check (§4.2).
  function workspaceForPrecheck(project, occurrence, nodeId) {
    if (project.source_type !== 'git') {
      return project.directory ? { cwd: project.directory, generation: null } : null;
    }
    if (!runService || typeof runService.getOperatorInstance !== 'function') return null;
    const thread = runService.getOperatorInstance(occurrence.operator_instance_id);
    if (!thread?.workspace_path || !thread.source_hash) return null;
    if ((thread.node_id || 'local') !== nodeId) return null;
    if (thread.source_hash !== repoSourceHash(project)) return null;

    // Operator thread state stores the durable materialized workspace fields,
    // while resolveMaterializedRepoCwd accepts their run-row equivalents. Use
    // the shared resolver so generation and repo_subdir semantics cannot drift.
    const cwd = resolveMaterializedRepoCwd({
      workspace_path: thread.workspace_path,
      resolved_commit: thread.source_hash,
      workspace_generation: thread.source_generation,
      repo_subdir_snapshot: project.repo_subdir || null,
    }, project);
    if (!cwd) return null;
    const expectedCwd = cwdFromWorkspacePath(thread.workspace_path, project);
    if (thread.cwd && thread.cwd !== expectedCwd) return null;
    return { cwd, generation: thread.source_generation == null ? null : String(thread.source_generation) };
  }

  async function evaluateOccurrence(occurrence) {
    let check;
    let project;
    try {
      if (!verifyCheckService || typeof verifyCheckService.getCheck !== 'function') {
        throw new Error('verify check service is unavailable');
      }
      check = verifyCheckService.getCheck(occurrence.precheck_check_id_snapshot);
      if (check.kind !== 'artifact') throw new Error('unsupported precheck kind');
      const spec = verifyCheckService.validateSpec(check.kind, JSON.parse(check.spec_json));
      project = projectService.getProject(check.project_id);
      const nodeId = project.node_id || 'local';

      if (!nodeService || typeof nodeService.pickExecutor !== 'function') {
        throw new Error('node executor service is unavailable');
      }
      let node = null;
      if (nodeId !== 'local') {
        if (typeof nodeService.getNode !== 'function') throw new Error('node service is unavailable');
        node = nodeService.getNode(nodeId);
        if (!node) throw new Error('precheck node is unavailable');
        if (Number(node.cordoned) === 1) throw new Error('precheck node is cordoned');
        if (Number(node.reachable) !== 1) throw new Error('precheck node is unreachable');
      }
      const executor = nodeService.pickExecutor(nodeId);
      if (!executor) throw new Error('precheck executor is unavailable');
      const workspace = workspaceForPrecheck(project, occurrence, nodeId);
      if (!workspace) throw new Error('precheck workspace is not materialized');
      const workspaceRoot = workspace.cwd;
      const workspaceGeneration = workspace.generation;
      const evaluated = await artifactPrecheckEvaluator({
        checkId: check.id,
        spec,
        nodeId,
        workspaceGeneration,
        workspaceRoot,
        executor,
        remote: node?.kind === 'ssh',
      });
      return operatorScheduleService.commitPrecheck(
        occurrence.id,
        occurrence.claim_token,
        evaluated.passed,
        {
          ...evaluated.evaluated,
          evaluator: evaluated.detail.evaluator,
          detail: evaluated.detail,
          now: clock(),
        },
      );
    } catch {
      // Every failure before a completed declarative evaluation is retryable.
      // releaseOccurrence owns durable backoff/deadline handling and fencing.
      try {
        return operatorScheduleService.releaseOccurrence(
          occurrence.id,
          occurrence.claim_token,
          { now: clock() },
        );
      } catch {
        return null;
      }
    }
  }

  async function evaluateOccurrenceGuarded(occurrence) {
    try {
      return await evaluateOccurrence(occurrence);
    } catch {
      // A single occurrence may never reject the tick or a sibling lane.
      try {
        return operatorScheduleService.releaseOccurrence(
          occurrence.id,
          occurrence.claim_token,
          { now: clock() },
        );
      } catch {
        return null;
      }
    }
  }

  async function drainPrechecks() {
    const results = [];
    let claimed = 0;
    const lane = async () => {
      for (;;) {
        if (claimed >= maxJobs || !canStartWork()) return;
        let occurrence;
        try {
          occurrence = operatorScheduleService.claimNextOccurrence(clock());
        } catch {
          return;
        }
        if (!occurrence) return;
        claimed += 1;
        results.push(await evaluateOccurrenceGuarded(occurrence));
      }
    };
    await Promise.allSettled(
      Array.from({ length: Math.min(precheckConcurrency, maxJobs) }, () => lane()),
    );
    return results;
  }

  function wait(invocation, reason, error) {
    // Top/node/operator recovery intentionally has no immediate wake-up in
    // this issue. Exponential jitter bounds retry writes while accepting up
    // to the 15-minute cap as recovery latency.
    return operatorScheduleService.releaseClaim(invocation.id, invocation.claim_token, {
      waitingReason: reason,
      error,
      delayMs: retryDelayMs(invocation.attempts, random),
      now: clock(),
    });
  }

  async function deliver(invocation) {
    let context;
    try {
      context = operatorScheduleService.getInvocationContext(invocation.id);
    } catch (err) {
      operatorScheduleService.cancelClaim(invocation.id, invocation.claim_token, 'invalid_snapshot', err.message);
      return null;
    }

    const { schedule, project, primaryProjectId } = context;
    if (schedule && (schedule.archived_at || schedule.revision !== invocation.schedule_revision)) {
      operatorScheduleService.cancelClaim(invocation.id, invocation.claim_token, 'schedule_changed');
      return null;
    }
    if (Number(project.pm_enabled) === 0) {
      operatorScheduleService.cancelClaim(invocation.id, invocation.claim_token, 'codebase_disabled');
      return null;
    }

    const activeTopRunId = managerRegistry && typeof managerRegistry.getActiveRunId === 'function'
      ? managerRegistry.getActiveRunId('top')
      : null;
    if (!activeTopRunId) {
      return wait(invocation, 'top_unavailable', 'Top manager is not active');
    }

    let primaryProject;
    try {
      primaryProject = projectService.getProject(primaryProjectId);
    } catch (err) {
      operatorScheduleService.cancelClaim(invocation.id, invocation.claim_token, 'primary_folder_missing', err.message);
      return null;
    }
    if (Number(primaryProject.pm_enabled) === 0) {
      operatorScheduleService.cancelClaim(invocation.id, invocation.claim_token, 'operator_disabled');
      return null;
    }

    const nodeId = primaryProject.node_id || 'local';
    if (nodeId !== 'local' && nodeService && typeof nodeService.getNode === 'function') {
      let node;
      try { node = nodeService.getNode(nodeId); } catch { node = null; }
      if (!node) return wait(invocation, 'node_unavailable', `Node not found: ${nodeId}`);
      if (Number(node.cordoned) === 1) return wait(invocation, 'node_cordoned', `Node is cordoned: ${nodeId}`);
      if (Number(node.reachable) !== 1) return wait(invocation, 'node_unreachable', `Node is unreachable: ${nodeId}`);
    }

    // Persist the non-atomic external delivery window before touching the
    // adapter. A process crash from here until markRunning is recovered as
    // uncertain and is never replayed automatically.
    operatorScheduleService.markDelivering(invocation.id, invocation.claim_token);

    let sent;
    try {
      sent = conversationService.sendMessage(
        conversationIdForProject(invocation.operator_instance_id),
        {
          text: invocation.prompt_snapshot,
          codebaseProjectId: project.id,
          turnMode: 'codebase',
          source: invocation.source === 'manual_run_now' ? 'manual_run_now' : 'scheduled',
          invocationId: invocation.id,
        },
      );
      sent = await sent;
    } catch (err) {
      const status = Number(err?.httpStatus || err?.status || 0);
      if (err?.retryable === true || err?.code === 'OPERATOR_BUSY') {
        const busy = err?.code === 'OPERATOR_BUSY';
        return wait(invocation, busy ? 'operator_busy' : 'operator_unavailable', err.message);
      }
      if (status === 404 || err?.code === 'OPERATOR_MISSING') {
        return wait(invocation, 'operator_missing', err.message);
      }
      if (status === 409 && !err?.code) {
        return wait(invocation, 'operator_unavailable', err.message);
      }
      if (
        status === 400
        || [
          'OPERATOR_BINDING_MISMATCH',
          'OPERATOR_DELIVERY_FAILED',
          'OPERATOR_DELIVERY_REJECTED',
          'OPERATOR_SPAWN_FAILED',
        ].includes(err?.code)
      ) {
        operatorScheduleService.failClaim(invocation.id, invocation.claim_token, err.message);
        return null;
      }
      // Delivery acceptance is uncertain for arbitrary transport failures. Do
      // not replay automatically: a duplicate LLM turn is more harmful than a
      // human-visible uncertain invocation.
      operatorScheduleService.markClaimUncertain(invocation.id, invocation.claim_token, err.message);
      return null;
    }

    const managerRunId = sent?.target?.runId;
    if (!managerRunId) {
      operatorScheduleService.markClaimUncertain(
        invocation.id,
        invocation.claim_token,
        'delivery was accepted without a manager run id',
      );
      return null;
    }
    const running = operatorScheduleService.markRunning(invocation.id, invocation.claim_token, managerRunId);
    try {
      runService.addRunEvent(managerRunId, 'operator:schedule_dispatched', JSON.stringify({
        invocation_id: invocation.id,
        schedule_id: invocation.schedule_id,
        source: invocation.source,
        codebase_project_id: project.id,
      }));
    } catch { /* annotate-only */ }
    return running;
  }

  async function deliverGuarded(invocation) {
    try {
      return await deliver(invocation);
    } catch (err) {
      log(`delivery ${invocation.id}: ${err.message}`);
      try { operatorScheduleService.failClaim(invocation.id, invocation.claim_token, err.message); } catch { /* lost claim */ }
      return null;
    }
  }

  // Lanes, not a queue: `claimNext` keeps handing out work until it runs dry or
  // `maxJobs` is reached, and each lane takes the next one as it frees up. A
  // delivery that cold-spawns for a minute therefore delays only its own lane.
  //
  // Claims stay serialized (claimNext is a synchronous CAS) and OS-4 guarantees
  // at most one active invocation per Operator, so concurrent lanes always hold
  // DIFFERENT Operators — no shared conversation, adapter slot, or queue lane.
  async function drainAll() {
    const results = [];
    let claimed = 0;
    const lane = async () => {
      for (;;) {
        if (claimed >= maxJobs || !canStartWork()) return;
        let invocation;
        // claimNext opens a BEGIN IMMEDIATE, so it CAN throw (a writer it races
        // past busy_timeout). That must end this lane only. Letting it escape
        // would reject the tick while sibling lanes are still delivering, and
        // tick()'s finally would clear `inflight` — so the next tick opens a
        // fresh set of lanes on top of them and the concurrency cap is gone.
        try {
          invocation = operatorScheduleService.claimNext(clock());
        } catch (err) {
          log(`claim failed: ${err.message}`);
          return;
        }
        if (!invocation) return;
        claimed += 1;
        results.push(await deliverGuarded(invocation));
      }
    };
    // allSettled, not all: `inflight` must stay held until every lane has
    // settled, for the same reason.
    await Promise.allSettled(
      Array.from({ length: Math.min(deliveryConcurrency, maxJobs) }, () => lane()),
    );
    return results;
  }

  async function runTick() {
    const now = clock();
    operatorScheduleService.reconcilePersistedTerminalEvents();
    operatorScheduleService.sweepTerminalRunning(now, runningReconcileAgeMs);
    operatorScheduleService.sweepExpired(now);
    operatorScheduleService.sweepStaleOccurrences(now);
    operatorScheduleService.materializeDue(now);
    // Concurrent, not sequential: a precheck that hangs (an unresponsive node,
    // a slow filesystem) must never starve every Operator's delivery — and
    // because tick() holds `inflight`, a starved tick also blocks all later
    // ticks. The cost is that an occurrence passing in THIS tick has its
    // invocation claimed by the NEXT one; both drains are DB-CAS'd, so running
    // them together is safe.
    const [, deliveries] = await Promise.all([
      drainPrechecks().catch((err) => { log(`precheck drain: ${err.message}`); return []; }),
      drainAll(),
    ]);
    return deliveries;
  }

  function tick() {
    if (stopped || inflight || !canStartWork()) return inflight;
    inflight = Promise.resolve()
      .then(runTick)
      .catch((err) => log(`tick failed: ${err.message}`))
      .finally(() => { inflight = null; });
    return inflight;
  }

  function onEvent(event) {
    if (event?.channel !== 'run:event') return;
    const type = event.data?.eventType;
    if (type !== 'mgr.turn_completed' && type !== 'mgr.turn_failed') return;
    try {
      const row = runService && typeof runService.getRunEventById === 'function'
        ? runService.getRunEventById(event.data.runId, event.data.eventId)
        : null;
      if (!row || row.event_type !== type) return;
      const payload = parseTerminalEventPayload(row.payload_json);
      const invocationId = payload?.data?.invocationId;
      if (!invocationId || !isTerminalEventForInvocation(payload, invocationId)) return;
      operatorScheduleService.completeInvocation(
        invocationId,
        event.data.runId,
        type === 'mgr.turn_completed',
        type === 'mgr.turn_failed' ? (payload?.summaryText || 'manager turn failed') : null,
      );
    } catch (err) {
      log(`completion correlation failed: ${err.message}`);
    }
  }

  function start() {
    if (timer) return { stop, tick, awaitDrain };
    stopped = false;
    operatorScheduleService.recoverAfterRestart(clock(), runningReconcileAgeMs);
    if (eventBus && typeof eventBus.subscribe === 'function') unsubscribe = eventBus.subscribe(onEvent);
    timer = setInterval(tick, Math.max(1000, Number(intervalMs) || DEFAULT_INTERVAL_MS));
    if (typeof timer.unref === 'function') timer.unref();
    tick();
    return { stop, tick, awaitDrain };
  }

  function stop() {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
  }

  function awaitDrain() {
    return inflight;
  }

  return { start, stop, tick, awaitDrain, drainPrechecks, drainAll, deliver };
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  DEFAULT_MAX_CONCURRENT_DELIVERIES,
  DEFAULT_MAX_CONCURRENT_PRECHECKS,
  DEFAULT_RUNNING_STALE_MS,
  RETRY_BASE_MS,
  RETRY_CAP_MS,
  RETRY_JITTER_RATIO,
  retryDelayMs,
  createOperatorScheduler,
};
