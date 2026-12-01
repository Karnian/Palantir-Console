'use strict';
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createHash, randomUUID } = require('node:crypto');
const { managerHostCall, error, EVENT_LIMIT } = require('./managerWorkHost');
const { validateCwd } = require('./ownedSessionService');
const { redactSecrets } = require('./memorySanitize');
const credentialKey = /pass(word)?|passwd|pwd|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key/i;
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const { initializationDeadlineMs } = require('../sessionHost/pin');
const { createManagerCodexHost } = require('./managerCodexHost');

function* eventAssignments(text) {
  const keys = /("(?:[^"\\]|\\[\s\S])*")\s*([:=])\s*|((?<![\w.-])[\w.-]+)[ \t]*([:=])[ \t]*/g;
  const content = /"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|["'][^\r\n\u2028\u2029]*|(?![\[{])(?:\[REDACTED\]|[^\s,}\];])+/y;
  for (let pair; (pair = keys.exec(text));) {
    const rawKey = pair[1] ?? pair[3];
    let key = rawKey;
    if (pair[1]) {
      try { key = JSON.parse(key); } catch { /* Retain the raw key for malformed JSON. */ }
    }
    if (!credentialKey.test(key)) continue;
    const start = keys.lastIndex;
    content.lastIndex = start;
    const value = content.exec(text)?.[0];
    const end = start + (value?.length ?? 0);
    const quote = value && /^["']/.test(value) ? value[0] : '';
    const separator = pair.index + pair[0].indexOf(pair[2] ?? pair[4], rawKey.length);
    yield { start, end, quote, separator, value, quotedKey: !!pair[1] };
    keys.lastIndex = end;
  }
}

function redactEventString(value) {
  // Keep the shared scanner's first pass over the complete string. Temporarily hide only
  // assignment separators whose values it could split at quotes or consume past a delimiter.
  let marker, offset = 0, protectedText = '';
  for (const entry of eventAssignments(value)) {
    if (entry.quotedKey) continue;
    const needsProtection = !entry.value || (entry.quote
      ? entry.value.includes('\\' + entry.quote) || !entry.value.endsWith(entry.quote)
      : /[,}\];]/.test(value[entry.end] || ''));
    if (!needsProtection) continue;
    if (!marker) {
      do { marker = '\uE000' + randomUUID().slice(0, 8) + '\uE001'; } while (value.includes(marker));
    }
    protectedText += value.slice(offset, entry.separator) + marker;
    offset = entry.separator;
  }
  const shared = redactSecrets(protectedText + value.slice(offset)).text;
  const text = (marker ? shared.replaceAll(marker, '') : shared)
    .replace(/^([ \t]*(?:authorization|(?:set-)?cookie)[ \t]*:[ \t]*)[^\r\n\u2028\u2029]*/gim, '$1[REDACTED]');
  let redacted = '';
  offset = 0;
  for (const { start, end, quote, value: scalar } of eventAssignments(text)) {
    if (!scalar) continue;
    redacted += text.slice(offset, start) + quote + '[REDACTED]' + quote;
    offset = end;
  }
  return redacted + text.slice(offset);
}

function providerFor(session, choice) {
  if (session != null && typeof session !== 'string') throw error('invalid_request', 400);
  const inferred = session?.startsWith('cx_') ? 'codex' : 'claude';
  if (choice !== undefined && (!['claude', 'codex'].includes(choice) || (session && choice !== inferred)))
    throw error('invalid_provider', 400);
  return choice ?? inferred;
}
const terminal = new Set(['finished', 'failed']);
function createManagerWork({ db, nodeService, owned, peers = {}, clock = Date.now, codexLaunch, codexIdentityProbe }) {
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
  // Start the host's receipt TTL on first submission, even for a proposal reviewed days later.
  function requestKey(row, step, create = false) {
    const name = JSON.stringify(step);
    if (create) {
      db.prepare(
        'INSERT INTO manager_work_requests(work_id,step,request_key) VALUES(?,?,?) ON CONFLICT(work_id,step) DO NOTHING'
      ).run(row.id, name, `rk_${clock()}_${hash([row.id, step]).slice(0, 32)}`);
    }
    const request = db
      .prepare('SELECT request_key FROM manager_work_requests WHERE work_id=? AND step=?')
      .get(row.id, name);
    if (!request) throw error('receipt_unavailable');
    return request.request_key;
  }
  const codex = createManagerCodexHost({
    db,
    nodeService,
    clock,
    launch: codexLaunch,
    identityProbe: codexIdentityProbe,
  });
  const catalog = db.prepare(`SELECT p.id, p.name, p.directory, n.id AS node, n.name AS machine, n.kind,
    n.ssh_host, n.ssh_user, n.ssh_port, n.exposed_roots, n.node_prefix, n.cordoned, n.reachable, n.last_heartbeat_at, n.can_execute, n.files_only
    FROM projects p JOIN nodes n ON n.id=coalesce(p.node_id,'local') WHERE p.directory IS NOT NULL ORDER BY p.name,p.id`);
  const get = (id) => db.prepare('SELECT * FROM manager_work WHERE id=?').get(id);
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
      target,session_id,incarnation_id,instruction,created_at,provider) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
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
      endpoint.provider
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
        const change = db
          .prepare(
            "UPDATE manager_work SET stage='ready', session_id=?, incarnation_id=? WHERE id=? AND stage='starting'"
          )
          .run(receipt.session, receipt.incarnation, row.id);
        if (!change.changes) throw error('work_changed');
        return get(row.id);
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
    if (row.session_id || !['proposed', 'starting'].includes(row.stage)) throw error('invalid_stage');
    const endpoint = await bound(row);
    const settings = await endpoint.call({ op: 'preview' });
    return {
      settings,
      confirmation: settings.ok ? hash([id, endpoint.binding, settings]) : null,
    };
  }
  async function execute(thread, id, confirmation, checkTurn = () => {}) {
    return locked(id, async () => {
      let row = rowFor(thread, id);
      active(thread);
      if (terminal.has(row.stage) || row.stage === 'delivered') return { work: row };
      const endpoint = await bound(row);
      if (endpoint.p.cordoned) throw error('node_cordoned');
      function checkAdmission() {
        active(thread);
        checkTurn();
        const p = catalog.all().find((item) => item.id === row.project_id);
        if (!p || !allowed(p, row.provider) || projectBinding(p, endpoint.directory) !== row.binding)
          throw error('project_binding_changed');
        if (p.cordoned) throw error('node_cordoned');
        if (p.node !== 'local' && p.last_heartbeat_at && !p.reachable) throw error('node_offline');
      }
      checkAdmission();
      async function submit(command) {
        try {
          return await endpoint.call(command);
        } catch (err) {
          if (
            ['target_changed', 'invalid_cwd', 'project_binding_changed', 'invalid_request_key'].includes(
              err.code
            )
          )
            return { acceptance: 'rejected', code: err.code };
          // Reply loss and failure before acceptance look alike. Preserve the key for retry.
          return { acceptance: 'acceptance_unknown' };
        }
      }
      async function sendPrompt() {
        checkAdmission();
        const key = requestKey(row, 'prompt', true);
        row = update(row, 'sending');
        const result = await submit({
          op: 'prompt',
          key,
          session: row.session_id,
          incarnation: row.incarnation_id,
          instruction: row.instruction,
        });
        return result.acceptance === 'rejected'
          ? update(row, 'failed', result.code)
          : absorb(row, 'prompt', result.result);
      }
      const phase = row.session_id ? 'prompt' : 'start';
      if (['starting', 'sending'].includes(row.stage)) {
        const key = requestKey(row, phase);
        const existing = await endpoint.call({ op: 'lookup', key });
        if (existing) {
          row = absorb(row, phase, existing);
          return { work: row.stage === 'ready' ? await sendPrompt() : row };
        }
      }
      if (phase === 'start') {
        const settings = await endpoint.call({ op: 'preview' });
        if (!settings.ok || hash([id, endpoint.binding, settings]) !== confirmation)
          throw error('settings_confirmation_required');
      }
      if (phase === 'prompt') return { work: await sendPrompt() };
      checkAdmission();
      const key = requestKey(row, 'start', true);
      row = update(row, 'starting');
      const result = await submit({ op: 'start', key });
      if (result.acceptance === 'rejected') return { work: update(row, 'failed', result.code) };
      row = absorb(row, 'start', result.result);
      const deadline = Date.now() + initializationDeadlineMs;
      while (result.acceptance === 'accepted' && row.stage === 'starting' && Date.now() < deadline) {
        await delay(endpoint.p.node === 'local' ? 500 : 1500);
        row = absorb(row, 'start', await endpoint.call({ op: 'lookup', key }));
      }
      return { work: row.stage === 'ready' ? await sendPrompt() : row };
    });
  }
  async function answer(thread, id, { question, answer, behavior }) {
    return locked(id, async () => {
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
      if (row.stage !== 'delivered') throw error('invalid_stage');
      const endpoint = await bound(row);
      const key = requestKey(row, ['answer', question], true);
      active(thread);
      const result = await endpoint.call({
        op: 'answer',
        session: row.session_id,
        incarnation: row.incarnation_id,
        key,
        promptKey: requestKey(row, 'prompt'),
        question,
        answer,
        behavior,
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
      text = JSON.stringify(JSON.parse(text, (key, value) => {
        if (credentialKey.test(key)) return '[REDACTED]';
        return typeof value === 'string' ? redactEventString(value) : value;
      }));
    } catch {
      throw error('invalid_chunk');
    }
    if (Buffer.byteLength(text) > EVENT_LIMIT) throw error('event_too_large', 413);
    return { text };
  }
  const eventText = (thread, id, seq) => readEvent(rowFor(thread, id), seq);
  const directEventText = async (project, scope, seq) => readEvent(await directTarget(project, scope, false), seq);
  async function followup(thread, id, body) {
    return sendFollowup(thread, rowFor(thread, id), body);
  }
  async function directFollowup(thread, project, scope, body) {
    active(thread);
    const previous = typeof body?.request_id === 'string' && db.prepare(
      'SELECT project_id,session_id,incarnation_id FROM manager_work WHERE thread_id=? AND turn_id=?'
    ).get(thread, 'direct-' + body.request_id);
    const replay = previous && previous.project_id === project &&
      previous.session_id === scope.session && previous.incarnation_id === scope.incarnation;
    return sendFollowup(thread, await directTarget(project, scope, !replay), body);
  }
  async function sendFollowup(thread, parent, { instruction, request_id }) {
    if (
      !parent.session_id ||
      typeof instruction !== 'string' ||
      !instruction.trim() ||
      Buffer.byteLength(instruction) > 8000 ||
      typeof request_id !== 'string' ||
      !/^[a-zA-Z0-9_-]{12,100}$/.test(request_id)
    )
      throw error('invalid_request', 400);
    const endpoint = await bound(parent);
    const row = proposal({ thread_id: thread, turn_id: 'direct-' + request_id }, endpoint, {
      project: parent.project_id,
      session: parent.session_id,
      incarnation: parent.incarnation_id,
      instruction,
    });
    return execute(thread, row.id);
  }
  return {
    shutdown: codex.shutdown,
    targets,
    sessions,
    directConversation,
    directFollowup,
    directEventText,
    resolveDirectTurn,
    propose,
    list,
    inspect,
    execute,
    preview,
    answer,
    conversation,
    followup,
    eventText,
    resolveWorkTurn,
  };
}
module.exports = { createManagerWork };
