'use strict';
const { createInflight } = require('./inflight');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { managerHostCall, error, EVENT_LIMIT } = require('./managerWorkHost');
const { validateCwd } = require('./ownedSessionService');
const { redactSecrets } = require('./memorySanitize');
const credentialKey = /pass(word)?|passwd|pwd|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key/i;
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const { initializationDeadlineMs } = require('../sessionHost/pin');
const { createManagerCodexHost } = require('./managerCodexHost');

// The same operator can read raw text via owned-session chunks and conversation previews.
// Redaction here is best-effort. Keep free-text heuristics in the shared redactor.
function redactEventValue(key, value) {
  if (credentialKey.test(key)) return '[REDACTED]';
  return typeof value === 'string' ? redactSecrets(value).text : value;
}

function providerFor(session, choice) {
  if (session != null && typeof session !== 'string') throw error('invalid_request', 400);
  const inferred = session?.startsWith('cx_') ? 'codex' : 'claude';
  if (choice !== undefined && (!['claude', 'codex'].includes(choice) || (session && choice !== inferred)))
    throw error('invalid_provider', 400);
  return choice ?? inferred;
}
const terminal = new Set(['finished', 'failed']);
const targetChanges = new Set([
  'target_changed', 'project_binding_changed', 'project_unavailable', 'invalid_cwd',
  'incarnation_mismatch', 'session_inactive', 'not_controllable',
]);
const isTargetChange = (err) => targetChanges.has(err.code || err.message);
const approvalScope = (row) => [row.id, row.project_id, row.node_id, row.binding, row.provider];
const approvalVersion = (row, settingsHash = null) => hash([
  ...approvalScope(row),
  settingsHash === null ? ['session', row.session_id, row.incarnation_id] : ['new session', settingsHash],
  row.instruction,
]);
const followupTarget = (row) => hash([...approvalScope(row), row.session_id, row.incarnation_id]);
function createManagerWork({ db, nodeService, owned, peers = {}, clock = Date.now, codexLaunch, codexIdentityProbe,
  inflight = createInflight(), deployControl }) {
  if (
    !peers ||
    typeof peers !== 'object' ||
    Array.isArray(peers) ||
    Object.entries(peers).some(
      ([id, script]) =>
        id === 'local' ||
        !/^[A-Za-z0-9:_-]{1,128}$/.test(id) ||
        typeof script !== 'string' ||
        !path.posix.isAbsolute(script) ||
        /[\x00-\x1f\x7f]/.test(script)
    )
  ) {
    throw error('invalid_manager_peers', 400);
  }
  const storedRequest = db.prepare('SELECT request_key FROM manager_work_requests WHERE work_id=? AND step=?');
  const findRequestKey = (row, step) => storedRequest.get(row.id, JSON.stringify(step))?.request_key;
  // Start the host's receipt TTL on first submission, even for a proposal reviewed days later.
  function requestKey(row, step, create = false) {
    const name = JSON.stringify(step);
    if (create) {
      db.prepare(
        'INSERT INTO manager_work_requests(work_id,step,request_key) VALUES(?,?,?) ON CONFLICT(work_id,step) DO NOTHING'
      ).run(row.id, name, `rk_${clock()}_${hash([row.id, step]).slice(0, 32)}`);
    }
    const key = findRequestKey(row, step);
    if (!key) throw error('receipt_unavailable');
    return key;
  }
  const codex = createManagerCodexHost({
    db,
    nodeService,
    clock,
    launch: codexLaunch,
    identityProbe: codexIdentityProbe,
    inflight,
  });
  const catalog = db.prepare(`SELECT p.id, p.name, p.directory, n.id AS node, n.name AS machine, n.kind,
    n.ssh_host, n.ssh_user, n.ssh_port, n.exposed_roots, n.node_prefix, n.cordoned, n.reachable, n.last_heartbeat_at, n.can_execute, n.files_only
    FROM projects p JOIN nodes n ON n.id=coalesce(p.node_id,'local') WHERE p.directory IS NOT NULL ORDER BY p.name,p.id`);
  const get = (id) => db.prepare('SELECT * FROM manager_work WHERE id=?').get(id);
  const approvals = db.prepare('SELECT * FROM manager_work_approvals WHERE work_id=?');
  const saveApproval = db.prepare(`INSERT INTO manager_work_approvals
    (work_id,version_hash,actor,approved_at,settings_hash,session_id,incarnation_id) VALUES(?,?,?,?,?,?,?)`);
  function matchesApproval(row, record) {
    return record.session_id === row.session_id && record.incarnation_id === row.incarnation_id &&
      record.version_hash === approvalVersion(row, record.settings_hash);
  }
  function review(row) {
    const record = approvals.get(row.id);
    return {
      original_request: row.original_request,
      assistant_authored: !row.turn_id.startsWith('direct-'),
      approval: record
        ? (matchesApproval(row, record) ? record.version_hash : null)
        : (row.session_id && row.incarnation_id ? approvalVersion(row) : null),
      approval_recorded: !!record,
      followup_target: row.session_id ? followupTarget(row) : null,
    };
  }
  const list = (thread) =>
    db
      .prepare('SELECT * FROM manager_work WHERE thread_id=? ORDER BY created_at DESC,rowid DESC LIMIT 100')
      .all(thread);
  const active = (thread) => {
    if (
      thread !==
      db
        .prepare(
          'SELECT t.id AS thread_id FROM assistant_active_thread a JOIN assistant_threads t ON t.id=a.thread_id WHERE singleton=1 AND t.deleting=0 AND t.archived_at IS NULL'
        )
        .get()?.thread_id
    )
      throw error('thread_not_active');
  };
  const allowed = (p, provider) =>
    p.can_execute &&
    !p.files_only &&
    (p.node === 'local' || (p.kind === 'ssh' && (provider !== 'claude' || Object.hasOwn(peers, p.node))));
  const targets = () =>
    catalog
      .all()
      .filter((p) => allowed(p))
      .map((p) => ({
        project: p.id,
        providers: allowed(p, 'claude') ? ['claude', 'codex'] : ['codex'],
        name: p.name,
        directory: p.directory,
        node: p.node,
        machine: p.machine,
        cordoned: !!p.cordoned,
      }));
  function projectBinding(p, directory) {
    return hash([
      p.node,
      p.ssh_host,
      p.ssh_user,
      p.ssh_port,
      p.exposed_roots,
      p.node_prefix,
      peers[p.node],
      p.directory,
      directory,
    ]);
  }
  async function resolve(project, provider = 'claude') {
    const p = catalog.all().find((p) => p.id === project);
    if (!p || !allowed(p, provider)) throw error('project_unavailable', 404);
    const executor = p.node === 'local' ? null : nodeService.pickExecutor(p.node);
    const directory = executor ? await executor.assertWithinRoots(p.directory) : validateCwd(p.directory);
    const binding = projectBinding(p, directory);
    return {
      p,
      provider,
      directory,
      binding,
      call: (data) =>
        provider === 'codex'
          ? codex.call({ binding, directory, p }, data)
          : executor
            ? executor.managerWork(peers[p.node], { ...data, directory })
            : managerHostCall(owned, { ...data, directory }, { clock }),
    };
  }
  async function bound(row) {
    const endpoint = await resolve(row.project_id, row.provider ?? providerFor(row.session_id));
    if (endpoint.binding !== row.binding) throw error('project_binding_changed');
    return endpoint;
  }
  async function sessions(project, provider) {
    const endpoint = await resolve(project, providerFor(null, provider ?? 'codex'));
    if (provider)
      return {
        binding: endpoint.binding,
        sessions: await endpoint.call({ op: 'sessions' }),
      };
    const codexSessions = await codex.call(endpoint, { op: 'sessions' });
    if (!allowed(endpoint.p, 'claude'))
      return {
        binding: endpoint.binding,
        sessions: codexSessions,
        providers: ['codex'],
      };
    try {
      const claude = await resolve(project, 'claude');
      if (claude.binding !== endpoint.binding) throw error('project_binding_changed');
      const claudeSessions = await claude.call({ op: 'sessions' });
      return {
        binding: endpoint.binding,
        sessions: [...claudeSessions.map((s) => ({ ...s, provider: 'claude' })), ...codexSessions],
      };
    } catch (err) {
      if (!['host_unreachable', 'peer_unavailable', 'MCP_WRAPPER_RUNTIME_UNAVAILABLE'].includes(err.code))
        throw err;
      return {
        binding: endpoint.binding,
        sessions: codexSessions,
        unavailable: ['claude'],
      };
    }
  }
  function proposal(handle, endpoint, spec) {
    active(handle.thread_id);
    const identity = [endpoint.binding, spec.project, spec.session || null, spec.incarnation || null];
    if (endpoint.provider === 'codex') identity.push('codex');
    const target = hash(identity);
    if (handle.turn_id.startsWith('direct-')) {
      const previous = db
        .prepare('SELECT * FROM manager_work WHERE thread_id=? AND turn_id=?')
        .get(handle.thread_id, handle.turn_id);
      if (previous && (previous.target !== target || previous.instruction !== spec.instruction))
        throw error('request_conflict');
    }
    const existing = db
      .prepare('SELECT * FROM manager_work WHERE thread_id=? AND turn_id=? AND target=? AND instruction=?')
      .get(handle.thread_id, handle.turn_id, target, spec.instruction);
    if (existing) return existing;
    if (
      db
        .prepare('SELECT count(*) AS n FROM manager_work WHERE thread_id=? AND turn_id=?')
        .get(handle.thread_id, handle.turn_id).n >= 12
    )
      throw error('proposal_limit', 429);
    const id = randomUUID();
    db.prepare(
      `INSERT INTO manager_work (id,thread_id,turn_id,project_id,node_id,binding,directory,project_name,node_name,
      target,session_id,incarnation_id,instruction,created_at,provider,original_request)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      id,
      handle.thread_id,
      handle.turn_id,
      spec.project,
      endpoint.p.node,
      endpoint.binding,
      endpoint.directory,
      endpoint.p.name,
      endpoint.p.machine,
      target,
      spec.session || null,
      spec.incarnation || null,
      spec.instruction,
      clock(),
      endpoint.provider,
      handle.request_text ?? null
    );
    return get(id);
  }
  async function propose(handle, spec, recheck, listedBinding) {
    if (
      typeof spec?.instruction !== 'string' ||
      !spec.instruction.trim() ||
      Buffer.byteLength(spec.instruction) > 8000 ||
      !!spec.session !== !!spec.incarnation
    )
      throw error('invalid_request', 400);
    const endpoint = await resolve(spec.project, providerFor(spec.session, spec.provider));
    if (listedBinding !== endpoint.binding) throw error('project_binding_changed');
    if (endpoint.p.cordoned) throw error('node_cordoned');
    if (spec.session) {
      const rows = await endpoint.call({ op: 'sessions' });
      if (
        !rows.some(
          (s) => s.session === spec.session && s.incarnation === spec.incarnation && s.state === 'alive'
        )
      )
        throw error('target_changed');
    }
    recheck();
    return proposal(handle, endpoint, spec);
  }
  const update = (row, stage, outcome = null, summary = null) => {
    const changed = db
      .prepare('UPDATE manager_work SET stage=?,outcome=?,summary=? WHERE id=? AND stage=? AND outcome IS ?')
      .run(stage, outcome, summary, row.id, row.stage, row.outcome);
    if (!changed.changes) throw error('work_changed');
    return get(row.id);
  };
  // The new session identity comes from the receipt for the approved start key.
  const saveStartedTarget = db.transaction((row, receipt) => {
    const current = get(row.id);
    const record = approvals.get(row.id);
    if (!current || current.stage !== 'starting') throw error('work_changed');
    if (record && (record.settings_hash === null || !matchesApproval(current, record)))
      throw error('approval_stale');
    db.prepare("UPDATE manager_work SET stage='ready', session_id=?, incarnation_id=? WHERE id=?")
      .run(receipt.session, receipt.incarnation, row.id);
    if (record) {
      db.prepare('UPDATE manager_work_approvals SET session_id=?,incarnation_id=? WHERE work_id=?')
        .run(receipt.session, receipt.incarnation, row.id);
    }
    return get(row.id);
  });
  function absorb(row, phase, receipt) {
    if (!receipt) return row;
    if (receipt.deleted) return update(row, 'failed', 'deleted');
    if (receipt.session && row.session_id && receipt.session !== row.session_id)
      throw error('target_changed');
    if (
      ['failed', 'rejected', 'blocked', 'deleted', 'abandoned', 'cancelled', 'expired'].includes(
        receipt.state
      )
    )
      return update(row, 'failed', receipt.reason || receipt.state);
    if (phase === 'start') {
      if (receipt.state === 'done' && receipt.session && receipt.incarnation) {
        return saveStartedTarget(row, receipt);
      }
      return row;
    }
    if (receipt.incarnation && receipt.incarnation !== row.incarnation_id) throw error('target_changed');
    if (receipt.outcome || receipt.state === 'completed') {
      const next = update(
        row,
        receipt.outcome === 'errored' ? 'failed' : 'finished',
        receipt.outcome || receipt.state,
        receipt.summary ? redactSecrets(receipt.summary).text : null
      );
      if (next.outcome === 'outcome_unknown') next.outcome_unknown_age_ms = receipt.outcome_unknown_age_ms;
      return next;
    }
    return update(row, 'delivered', receipt.state);
  }
  const locks = new Map();
  async function locked(id, operation) {
    const previous = locks.get(id);
    const work = (previous ? previous.catch(() => {}) : Promise.resolve()).then(operation);
    locks.set(id, work);
    try {
      return await work;
    } finally {
      if (locks.get(id) === work) locks.delete(id);
    }
  }
  function rowFor(thread, id) {
    const row = get(id);
    if (!row || row.thread_id !== thread) throw error('work_not_found', 404);
    return row;
  }
  const inspections = new Map();
  async function inspect(thread, id) {
    rowFor(thread, id);
    if (inspections.has(id)) return inspections.get(id);
    const reading = readStatus(thread, id);
    inspections.set(id, reading);
    try {
      return await reading;
    } finally {
      inspections.delete(id);
    }
  }
  async function readStatus(thread, id) {
    return locked(id, async () => {
      let row = rowFor(thread, id);
      if (
        !['starting', 'sending', 'delivered'].includes(row.stage) &&
        !(row.stage === 'finished' && row.outcome === 'outcome_unknown' && !row.summary)
      )
        return { work: row };
      const endpoint = await bound(row);
      const phase = row.stage === 'starting' ? 'start' : 'prompt';
      const key = requestKey(row, phase);
      const receipt = await endpoint.call({ op: 'lookup', key });
      row = absorb(row, phase, receipt);
      if (row.stage !== 'delivered' || !receipt) return { work: row, unconfirmed: !receipt };
      const info = await endpoint.call({
        op: 'detail',
        session: row.session_id,
        incarnation: row.incarnation_id,
        key,
      });
      return {
        work: absorb(row, 'prompt', info.receipt),
        questions: info.questions,
      };
    });
  }
  async function preview(thread, id) {
    const row = rowFor(thread, id);
    active(thread);
    if (row.session_id || row.stage !== 'proposed') throw error('invalid_stage');
    const endpoint = await bound(row);
    const settings = await endpoint.call({ op: 'preview' });
    return {
      settings,
      confirmation: settings.ok ? approvalVersion(row, hash(settings)) : null,
      work: row,
    };
  }
  async function execute(thread, id, approval, actor, approve = false) {
    return locked(id, async () => {
      let row = rowFor(thread, id);
      active(thread);
      if (typeof approval !== 'string' || !/^[a-f0-9]{64}$/.test(approval) || !actor)
        throw error('approval_stale');
      function verifyRecord(record, current) {
        if (record.actor !== actor || record.version_hash !== approval || !matchesApproval(current, record))
          throw error('approval_stale');
      }

      const recorded = approvals.get(id);
      if (recorded) verifyRecord(recorded, row);
      else if (row.session_id && approval !== approvalVersion(row)) throw error('approval_stale');
      if (terminal.has(row.stage) || row.stage === 'delivered') {
        if ((!recorded && !row.session_id) || row.outcome === 'approval_stale') throw error('approval_stale');
        // Legacy receipts can be returned without attributing a past send to today's operator.
        return { work: row };
      }
      const endpoint = await bound(row).catch((err) => {
        if (isTargetChange(err)) throw error('approval_stale');
        throw err;
      });
      function checkAdmission() {
        active(thread);
        const p = catalog.all().find((item) => item.id === row.project_id);
        if (!p || !allowed(p, row.provider) || p.node !== row.node_id ||
            projectBinding(p, endpoint.directory) !== row.binding) throw error('approval_stale');
        if (p.cordoned) throw error('node_cordoned');
        if (p.node !== 'local' && p.last_heartbeat_at && !p.reachable) throw error('node_offline');
      }
      checkAdmission();

      const queue = db.transaction((phase, stage, settingsHash) => {
        const current = rowFor(thread, id);
        const record = approvals.get(id);
        if (record) verifyRecord(record, current);
        else {
          if (approval !== approvalVersion(current, settingsHash) ||
              (settingsHash !== null && current.session_id)) throw error('approval_stale');
          // A legacy key can be checked for receipts, but first delivery needs a review action.
          if (phase === 'prompt' && findRequestKey(current, phase) && approve !== true)
            throw error('approval_required');
          saveApproval.run(id, approval, actor, clock(), settingsHash, current.session_id, current.incarnation_id);
        }
        if (approvalVersion(row) !== approvalVersion(current) || row.stage !== current.stage ||
            row.outcome !== current.outcome) throw error('work_changed');
        const key = requestKey(current, phase, true);
        return { key, queued: update(current, stage) };
      });
      async function submit(phase, command, stage, settingsHash = null) {
        checkAdmission();
        const previous = row;
        const { key, queued } = queue(phase, stage, settingsHash);
        row = queued;
        try {
          return await endpoint.call({ ...command, key });
        } catch (err) {
          if (isTargetChange(err)) return { acceptance: 'rejected', code: 'approval_stale' };
          if (err.code === 'invalid_operation') {
            // The peer declined the operation. Preserve the phase and original key for retry.
            row = update(row, previous.stage, previous.outcome, previous.summary);
            throw err;
          }
          if (err.code === 'invalid_request_key') return { acceptance: 'rejected', code: err.code };
          // Reply loss and failure before acceptance look alike. Preserve the key for retry.
          return { acceptance: 'acceptance_unknown' };
        }
      }
      function absorbSubmission(phase, result) {
        if (result.code === 'approval_stale' || targetChanges.has(result.code) ||
            targetChanges.has(result.result?.reason)) {
          row = update(row, 'failed', 'approval_stale');
          throw error('approval_stale');
        }
        return result.acceptance === 'rejected'
          ? update(row, 'failed', result.code)
          : absorb(row, phase, result.result);
      }
      async function sendPrompt() {
        const result = await submit('prompt', {
          op: 'prompt',
          session: row.session_id,
          incarnation: row.incarnation_id,
          instruction: row.instruction,
        }, 'sending');
        return absorbSubmission('prompt', result);
      }
      const phase = row.session_id ? 'prompt' : 'start';
      const legacyPromptKey = phase === 'prompt' && !recorded && findRequestKey(row, phase);
      if (legacyPromptKey || ['starting', 'sending'].includes(row.stage)) {
        // An interrupted legacy start has no confirmed settings to recover from.
        if (phase === 'start' && !recorded) throw error('approval_stale');
        const key = legacyPromptKey || requestKey(row, phase);
        const existing = await endpoint.call({ op: 'lookup', key });
        if (existing) {
          const current = rowFor(thread, id);
          if (recorded) verifyRecord(recorded, current);
          else if (approval !== approvalVersion(current)) throw error('approval_stale');
          if (row.stage !== current.stage) throw error('work_changed');
          row = absorbSubmission(phase, { result: existing });
          return { work: row.stage === 'ready' ? await sendPrompt() : row };
        }
      }
      if (phase === 'prompt') return { work: await sendPrompt() };
      const settings = await endpoint.call({ op: 'preview' });
      const settingsHash = hash(settings);
      if (!settings.ok || approval !== approvalVersion(row, settingsHash))
        throw error('approval_stale');
      const result = await submit('start', { op: 'start' }, 'starting', settingsHash);
      row = absorbSubmission('start', result);
      const deadline = Date.now() + initializationDeadlineMs;
      while (result.acceptance === 'accepted' && row.stage === 'starting' && Date.now() < deadline) {
        await delay(endpoint.p.node === 'local' ? 500 : 1500);
        row = absorbSubmission('start', {
          result: await endpoint.call({ op: 'lookup', key: requestKey(row, 'start') }),
        });
      }
      return { work: row.stage === 'ready' ? await sendPrompt() : row };
    });
  }
  const readDecision = db.prepare('SELECT * FROM manager_work_decisions WHERE request_key=?');
  const saveDecision = db.prepare(`INSERT INTO manager_work_decisions
    (request_key,work_id,session_id,incarnation_id,tool_request_id,decision_json,actor,decided_at)
    VALUES(?,?,?,?,?,?,?,?)`);
  const recordDecision = db.transaction((row, question, decision, actor) => {
    const current = rowFor(row.thread_id, row.id);
    if (current.stage !== 'delivered' || followupTarget(row) !== followupTarget(current))
      throw error('question_changed');
    const promptKey = requestKey(row, 'prompt');
    const key = requestKey(row, ['answer', question], true);
    const previous = readDecision.get(key);
    if (previous) {
      if (previous.work_id !== row.id || previous.session_id !== row.session_id ||
          previous.incarnation_id !== row.incarnation_id || previous.tool_request_id !== question ||
          previous.actor !== actor || !isDeepStrictEqual(JSON.parse(previous.decision_json), decision))
        throw error('fingerprint_conflict');
    } else {
      saveDecision.run(key, row.id, row.session_id, row.incarnation_id, question, JSON.stringify(decision), actor, clock());
    }
    return { key, promptKey };
  });

  async function answer(thread, id, { question, answer, behavior }, actor) {
    return locked(id, async () => {
      if (!actor) throw error('forbidden', 403);
      const row = rowFor(thread, id);
      active(thread);
      if (
        !question ||
        typeof question !== 'string' ||
        question.length > 256 ||
        (!['allow', 'deny'].includes(behavior) &&
          (!answer || typeof answer !== 'object' || Array.isArray(answer)))
      )
        throw error('invalid_answer', 400);
      if (behavior !== undefined && !['allow', 'deny'].includes(behavior)) throw error('invalid_decision', 400);
      if (row.stage !== 'delivered') throw error('invalid_stage');
      const decision = behavior === undefined ? { answer } : { behavior };
      const endpoint = await bound(row);
      active(thread);
      const { key, promptKey } = recordDecision(row, question, decision, actor);
      const result = await endpoint.call({
        op: 'answer',
        session: row.session_id,
        incarnation: row.incarnation_id,
        key,
        promptKey,
        question,
        ...decision,
      });
      if (result.acceptance === 'rejected' || result.result?.state === 'rejected')
        throw error(result.code || result.result.reason || 'answer_rejected');
      return result;
    });
  }
  async function conversation(thread, id, before) {
    const row = rowFor(thread, id);
    if (!row.session_id) throw error('invalid_stage');
    return (await bound(row)).call({
      op: 'conversation',
      session: row.session_id,
      incarnation: row.incarnation_id,
      before,
    });
  }
  async function resolveWorkTurn(thread, id, actor, confirmation) {
    return locked(id, async () => {
      const row = rowFor(thread, id);
      if (row.provider !== 'codex' || !row.session_id ||
          !['sending', 'delivered', 'finished'].includes(row.stage)) throw error('invalid_stage');
      const endpoint = await bound(row);
      await endpoint.call({
        op: 'resolve',
        session: row.session_id,
        incarnation: row.incarnation_id,
        key: requestKey(row, 'prompt'),
        actor,
        ...confirmation,
      });
      return get(id);
    });
  }
  async function directEndpoint(project, { binding, session }) {
    const endpoint = await resolve(project, providerFor(session));
    if (endpoint.binding !== binding) throw error('project_binding_changed');
    return endpoint;
  }
  async function directTarget(project, scope, writable = true) {
    const { binding, session, incarnation } = scope;
    const endpoint = await directEndpoint(project, scope);
    if (endpoint.provider === 'codex') {
      const status = await endpoint.call({ op: 'session', session, incarnation });
      if (writable && !status.can_send) throw error('target_changed');
    } else {
      const listed = await endpoint.call({ op: 'sessions' });
      if (!listed.some(
        (item) =>
          item.session === session &&
          item.incarnation === incarnation &&
          (!writable || item.state === 'alive')
      )) throw error('target_changed');
    }
    return {
      project_id: project,
      session_id: session,
      incarnation_id: incarnation,
      binding,
    };
  }
  async function directConversation(project, scope, before) {
    const endpoint = providerFor(scope.session) === 'codex'
      ? await directEndpoint(project, scope)
      : await bound(await directTarget(project, scope, false));
    return endpoint.call({
      op: 'conversation',
      session: scope.session,
      incarnation: scope.incarnation,
      before,
    });
  }
  async function resolveDirectTurn(project, scope, seq, actor, confirmation) {
    if (providerFor(scope.session) !== 'codex') throw error('invalid_stage');
    if (!Number.isSafeInteger(seq) || seq < 1) throw error('invalid_request', 400);
    const endpoint = await directEndpoint(project, scope);
    return endpoint.call({
      op: 'resolve',
      session: scope.session,
      incarnation: scope.incarnation,
      seq,
      actor,
      ...confirmation,
    });
  }
  async function readEvent(row, seq) {
    if (!row.session_id) throw error('invalid_stage');
    if (providerFor(row.session_id, row.provider) !== 'claude') throw error('event_not_found', 404);
    const endpoint = await bound(row);
    let offset = 0;
    let total;
    let text = '';
    do {
      const chunk = await endpoint.call({
        op: 'chunk',
        session: row.session_id,
        incarnation: row.incarnation_id,
        seq,
        offset,
      });
      total ??= chunk.total_bytes;
      if (total > EVENT_LIMIT) throw error('event_too_large', 413);
      if (!Number.isSafeInteger(total) || total < 1 || chunk.total_bytes !== total ||
          chunk.offset !== offset || typeof chunk.data !== 'string' || !chunk.data.length)
        throw error('invalid_chunk');
      offset += Buffer.byteLength(chunk.data);
      if (offset > total || chunk.done !== (offset === total)) throw error('invalid_chunk');
      text += chunk.data;
    } while (offset < total);
    // Redact after assembly so a secret split across parts is still matched. Preserve the event JSON.
    try {
      text = JSON.stringify(JSON.parse(text, redactEventValue));
    } catch {
      throw error('invalid_chunk');
    }
    if (Buffer.byteLength(text) > EVENT_LIMIT) throw error('event_too_large', 413);
    return { text };
  }
  const eventText = (thread, id, seq) => readEvent(rowFor(thread, id), seq);
  const directEventText = async (project, scope, seq) => readEvent(await directTarget(project, scope, false), seq);
  async function followup(thread, id, body, actor) {
    const parent = rowFor(thread, id);
    if (body.target !== followupTarget(parent)) throw error('approval_stale');
    return sendFollowup(thread, parent, body, actor);
  }
  async function directFollowup(thread, project, scope, body, actor) {
    active(thread);
    const previous = typeof body?.request_id === 'string' && db.prepare(
      'SELECT project_id,session_id,incarnation_id FROM manager_work WHERE thread_id=? AND turn_id=?'
    ).get(thread, 'direct-' + body.request_id);
    const replay = previous && previous.project_id === project &&
      previous.session_id === scope.session && previous.incarnation_id === scope.incarnation;
    try {
      return await sendFollowup(thread, await directTarget(project, scope, !replay), body, actor);
    } catch (err) {
      if (isTargetChange(err)) throw error('approval_stale');
      throw err;
    }
  }
  async function sendFollowup(thread, parent, { instruction, request_id, approve }, actor) {
    if (
      !parent.session_id ||
      typeof instruction !== 'string' ||
      !instruction.trim() ||
      Buffer.byteLength(instruction) > 8000 ||
      typeof request_id !== 'string' ||
      !/^[a-zA-Z0-9_-]{12,100}$/.test(request_id)
    )
      throw error('invalid_request', 400);
    const endpoint = await bound(parent).catch((err) => {
      if (isTargetChange(err)) throw error('approval_stale');
      throw err;
    });
    const row = proposal({ thread_id: thread, turn_id: 'direct-' + request_id }, endpoint, {
      project: parent.project_id,
      session: parent.session_id,
      incarnation: parent.incarnation_id,
      instruction,
    });
    // Sending a human-authored follow-up approves the submitted text and the selected target.
    return execute(thread, row.id, approvalVersion(row), actor, approve === true);
  }
  const trackWork = (fn, turnArg) => (...args) => {
    return inflight.run('work', () => {
      deployControl?.assertAccepting(args[turnArg]);
      return fn(...args);
    });
  };
  return {
    shutdown: codex.shutdown,
    targets,
    sessions: trackWork(sessions, 2),
    directConversation: trackWork(directConversation),
    directFollowup: trackWork(directFollowup),
    directEventText: trackWork(directEventText),
    resolveDirectTurn: trackWork(resolveDirectTurn),
    propose: trackWork(propose, 2),
    list,
    inspect: trackWork(inspect, 2),
    execute: trackWork(execute),
    review,
    preview: trackWork(preview),
    answer: trackWork(answer),
    conversation: trackWork(conversation),
    followup: trackWork(followup),
    eventText: trackWork(eventText),
    resolveWorkTurn: trackWork(resolveWorkTurn),
  };
}
module.exports = { createManagerWork };
