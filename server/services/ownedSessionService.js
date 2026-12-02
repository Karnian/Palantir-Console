'use strict';
const { createInflight } = require('./inflight');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const launcher = require('../sessionHost/launcher');
const { createPlatformIdentityProbe } = require('../sessionHost/psIdentity');
const { isWithinRoot } = require('../utils/pathGuard');
const POLL_MS = 500;
const MAX_BODY_BYTES = 512 * 1024;
const KINDS = new Set(['start', 'prompt', 'tool_decision', 'question_answer', 'interrupt', 'stop', 'resume', 'close', 'handoff', 'delete']);
const DELIVERY_KINDS = new Set(['prompt', 'tool_decision', 'question_answer', 'interrupt']);
const failure = (code, status = 400) => Object.assign(new Error(code), { code, status });
// The app and SSH peer prefer the environment, then ~/.config/palantir/session-host.json
// ({ "runtimeDir": "/absolute/path" }), then their respective checkout defaults.
function resolveSessionHostRuntimeDir(fallback = path.resolve(process.cwd(), 'runtime', 'session-host')) {
  let configured = process.env.PALANTIR_SESSION_HOST_RUNTIME_DIR;
  if (configured === undefined) {
    let contents;
    try {
      const file = path.join(os.homedir(), '.config', 'palantir', 'session-host.json');
      contents = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        console.warn('[owned-session] Using the default runtime directory because ~/.config/palantir/session-host.json could not be read.');
      }
      return fallback;
    }
    try {
      configured = JSON.parse(contents)?.runtimeDir;
    } catch {
      throw failure('invalid_session_host_runtime_dir');
    }
  }
  if (typeof configured !== 'string' || !path.isAbsolute(configured) || /\p{Cc}/u.test(configured) ||
      path.normalize(configured) !== configured || configured.split(path.sep).includes('..') ||
      (configured.endsWith(path.sep) && configured !== path.parse(configured).root)) {
    throw failure('invalid_session_host_runtime_dir');
  }
  try {
    const canonical = fs.realpathSync(configured);
    if (!fs.statSync(canonical).isDirectory() || /\p{Cc}/u.test(canonical)) throw failure('invalid_session_host_runtime_dir');
    return canonical;
  } catch (error) {
    if (error.code === 'ENOENT') return configured;
    throw failure('invalid_session_host_runtime_dir');
  }
}
function validateKey(key) {
  if (typeof key !== 'string' || key.length > 256 || !/^rk_\d{1,16}_[a-fA-F0-9]{16,}$/.test(key)) throw failure('invalid_request_key');
  return key;
}
function validateIncarnation(id) {
  if (typeof id !== 'string' || !/^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/.test(id)) {
    throw failure('invalid_incarnation_id');
  }
  return id;
}
function validateCwd(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || /[\0\r\n]/.test(cwd)) throw failure('invalid_cwd');
  try {
    const real = fs.realpathSync(cwd);
    // Console's documented system-directory policy, with canonical containment checks.
    const blocked = ['/', '/etc', '/var', '/usr', '/bin', '/sbin', '/System', '/private/etc', '/private/var'];
    if (blocked.some(root => root === '/' ? real === root : isWithinRoot(root, real)) || !fs.statSync(real).isDirectory()) {
      throw failure('invalid_cwd');
    }
    return real;
  } catch { throw failure('invalid_cwd'); }
}
function lockStatus(runtimeDir, identityProbe = createPlatformIdentityProbe()) {
  const file = path.join(runtimeDir, 'host.lock');
  if (!fs.existsSync(file)) return { held: false };
  let db;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true, timeout: 0 });
    db.prepare('SELECT pid FROM owner').get();
    return { held: false };
  } catch (error) {
    if (error.code !== 'SQLITE_BUSY' && error.code !== 'SQLITE_LOCKED') return { held: true, pid: null, identity: { status: 'query_failed' } };
    let copy;
    try {
      // Only the lock metadata is inspected. Never open the host's session database.
      copy = new Database(fs.readFileSync(file));
      const pid = copy.prepare('SELECT pid FROM owner').get()?.pid;
      if (!Number.isSafeInteger(pid) || pid <= 0) throw failure('invalid_lock');
      const identity = identityProbe.readStartTime(pid);
      return { held: true, pid, identity: identity.status === 'ok' ?
        { status: 'ok', startedAt: identity.startedAt } : { status: 'query_failed' } };
    } catch { return { held: true, pid: null, identity: { status: 'query_failed' } }; }
    finally { copy?.close(); }
  } finally { db?.close(); }
}
// The browser already retains rendered text. Failure recovery stores facts only.
function statusOnly(value) {
  const fields = new Set(['id', 'session_id', 'incarnation_id', 'current_incarnation_id', 'host_boot_id', 'request_key',
    'kind', 'state', 'outcome', 'reason', 'end_reason', 'stage', 'pid', 'has_pid', 'tool_use_id', 'tool_name',
    'created_at', 'updated_at', 'started_at', 'ended_at', 'seq', 'seq_high', 'last_activity_seq', 'pending_approvals',
    'attribution_uncertain', 'interrupt_unknown', 'close_after_turn', 'found', 'session_deleted', 'expires_at']);
  const containers = new Set(['state', 'session', 'sessions', 'incarnation', 'incarnations', 'deliveries', 'tool_requests', 'controls', 'result']);
  if (Array.isArray(value)) return value.map(statusOnly);
  if (!value || typeof value !== 'object') return value;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (containers.has(key) && item && typeof item === 'object') result[key] = statusOnly(item);
    else if (fields.has(key) && (item === null || ['string', 'number', 'boolean'].includes(typeof item))) result[key] = item;
  }
  return result;
}
function createOwnedSessionService({ runtimeDir = resolveSessionHostRuntimeDir(),
  createClient = launcher.createClient, ensureHost = launcher.ensureHost, diagnose = () => lockStatus(runtimeDir),
  timers = globalThis, pollMs = POLL_MS, clock = Date.now, inflight = createInflight(), deployControl } = {}) {
  const client = createClient({ runtimeDir, onDisconnect: disconnected });
  const cache = new Map();
  const deletedSessions = new Set();
  const subscribers = new Set();
  let closed = false;
  let timer;
  let polling;
  let connecting;
  let bootId;
  let startup;
  let startupFailed = false;
  let storageInvalid = false;
  let failures = 0;
  let nextRetryAt = 0;
  let connectedSince = null;
  let monitorStartup = false;
  function restartFailed() {
    failures++;
    nextRetryAt = clock() + Math.min(60000, 1000 * 2 ** Math.min(failures - 1, 6));
    startupFailed = true;
  }
  function stableConnection() {
    if (connectedSince !== null && clock() - connectedSince >= 30000) {
      failures = 0;
      nextRetryAt = 0;
      startupFailed = false;
      monitorStartup = false;
    }
  }
  function disconnected() {
    if (!closed) {
      stableConnection();
      if (monitorStartup) { monitorStartup = false; restartFailed(); }
    }
    connectedSince = null;
  }
  function history() {
    try {
      const runtime = launcher.inspectHostRuntime(runtimeDir);
      storageInvalid = false;
      return runtime;
    } catch {
      storageInvalid = true;
      return null;
    }
  }
  function emit(subscriber, event, data) {
    if (!subscribers.has(subscriber)) return;
    try { subscriber.send(event, data); } catch { subscribers.delete(subscriber); }
  }
  async function connect() {
    if (closed) throw failure('service_closed', 503);
    if (connecting) return connecting;
    connecting = (async () => {
      await client.connect();
      if (closed) { client.close(); throw failure('service_closed', 503); }
      const changed = bootId !== undefined && bootId !== client.hostBootId;
      if (changed) await client.reconcile();
      if (changed) connectedSince = null;
      connectedSince ??= clock();
      stableConnection();
      bootId = client.hostBootId;
      for (const subscriber of subscribers) {
        if (subscriber.offline) emit(subscriber, 'reconnected', { host_boot_id: bootId, seq: subscriber.seq });
        if (changed) {
          subscriber.paused = true;
          emit(subscriber, 'resync', { host_boot_id: bootId, seq: subscriber.seq });
        }
        subscriber.offline = false;
      }
      return client;
    })();
    try { return await connecting; } catch (error) {
      disconnected();
      throw error;
    } finally { connecting = null; }
  }
  function unavailable(key, error) {
    const diagnosis = diagnose();
    const previous = cache.get(key);
    if (!diagnosis.held) {
      const runtime = history();
      if (storageInvalid) return { host: 'not_running', reason: 'recovery_failed', diagnostics: { code: 'invalid_host_storage' } };
      if (!runtime?.history && !startupFailed) return { host: 'not_running', reason: 'never_started' };
      const backoff = clock() < nextRetryAt && error?.code !== 'host_unreachable';
      return { host: 'not_running', reason: backoff ? 'restart_backoff' : 'recovery_failed',
        diagnostics: { code: backoff ? 'host_restart_backoff' : 'host_start_failed', next_retry_at: nextRetryAt } };
    }
    return { host: 'unreachable', current_state_known: false, as_of: previous?.as_of ?? null,
      last_known: previous?.value ?? null, diagnostics: { pid: diagnosis.pid ?? null,
        identity: diagnosis.identity || { status: 'query_failed' } } };
  }
  function purgeSession(id) {
    if (!id) return;
    deletedSessions.add(id);
    for (const [key, entry] of cache) {
      if (key === 'list' || key === `snapshot:${id}` || entry.sessionId === id) cache.delete(key);
    }
  }
  function observe(result) {
    const session = result.state?.session;
    if (session && ['deleting', 'deleted'].includes(session.state)) purgeSession(session.id);
    if (result.sessions && !result.project_scope) {
      const visible = new Set(result.sessions.map(row => row.id));
      for (const row of result.sessions) if (['deleting', 'deleted'].includes(row.state)) purgeSession(row.id);
      for (const entry of [...cache.values()]) if (entry.sessionId && !visible.has(entry.sessionId)) purgeSession(entry.sessionId);
    }
    for (const event of result.events || []) {
      if (event.type === 'transition' && event.json?.table === 'owned_sessions' &&
          ['deleting', 'deleted'].includes(event.json.state)) purgeSession(event.session_id || event.json.id);
    }
  }
  function runningStatus() {
    const generation = client.hostProtocolGeneration;
    return { host: 'running', host_boot_id: bootId,
      ...(generation !== undefined ? { host_protocol_generation: generation } : {}) };
  }
  async function read(key, operation) {
    try {
      await readable();
      const result = await operation(client);
      observe(result);
      const sessionId = result.state?.session?.id || result.result?.session_id;
      if (!deletedSessions.has(sessionId)) cache.set(key, { as_of: clock(), value: statusOnly(result), sessionId });
      return { ...runningStatus(), ...result };
    } catch (error) {
      if (error.code === 'snapshot_too_large' || error.message === 'snapshot_too_large') throw failure('snapshot_too_large', 413);
      return unavailable(key, error);
    }
  }
  async function readable() {
    return writable(true);
  }
  async function writable(readOnly = false, manual = false) {
    try { return await connect(); } catch {
      if (closed || (readOnly && deployControl && !deployControl.acceptsWork()) || diagnose().held) {
        throw failure('host_unreachable', 503);
      }
      const runtime = history();
      if (!runtime) throw failure('invalid_host_storage', 503);
      if (readOnly && !runtime.history) throw failure('host_unreachable', 503);
      // Join an in-flight manual or automatic attempt before applying its cooldown.
      if (startup) return startup;
      if (!manual && clock() < nextRetryAt) throw failure('host_restart_backoff', 503);
      startup = (async () => {
        startupFailed = false;
        try {
          const ready = await ensureHost({ runtimeDir: runtime.runtimeDir });
          ready.close();
          const host = await connect();
          monitorStartup = true;
          return host;
        } catch {
          restartFailed();
          throw failure('host_unreachable', 503);
        }
      })().finally(() => { startup = null; });
      return startup;
    }
  }
  async function submit(request) {
    validateKey(request?.request_key);
    if (!KINDS.has(request.kind)) throw failure('invalid_request');
    if (DELIVERY_KINDS.has(request.kind) || request.kind === 'handoff') validateIncarnation(request.incarnation_id);
    if (Buffer.byteLength(JSON.stringify(request)) > MAX_BODY_BYTES) throw failure('body_too_large', 413);
    if (request.node_id !== undefined && request.node_id !== 'local') throw failure('local_node_required');
    if (request.kind === 'start') {
      if (request.confirmed_settings !== true) throw failure('settings_confirmation_required');
      request = { ...request, cwd: validateCwd(request.cwd) };
    }
    const host = await writable();
    try {
      const result = await host.submit(request);
      if (request.kind === 'delete' && result.state !== 'rejected') purgeSession(request.session_id);
      return { acceptance: 'accepted', request_key: request.request_key, result };
    } catch (error) {
      if (error.message === 'acceptance_unknown' && request.kind === 'delete') purgeSession(request.session_id);
      if (error.message === 'acceptance_unknown') return { acceptance: 'acceptance_unknown', request_key: request.request_key };
      const codes = new Set(['invalid_request', 'key_expired', 'key_future', 'fingerprint_conflict', 'not_accepted', 'invalid_answer', 'invalid_decision']);
      if (codes.has(error.code || error.message)) return { acceptance: 'rejected', request_key: request.request_key,
        code: error.code || error.message };
      throw failure('host_unreachable', 503);
    }
  }
  async function poll() {
    if (closed || !subscribers.size || (deployControl && !deployControl.acceptsWork())) return;
    try {
      await readable();
      for (const subscriber of [...subscribers]) {
        if (subscriber.paused) continue;
        const result = await client.eventsSince(subscriber.seq, { maxBytes: 4 * 1024 * 1024 });
        observe(result);
        // A deletion can erase the very transition needed to invalidate cached data.
        if (result.snapshot_required) {
          cache.clear();
          observe(await client.list());
        }
        if (result.snapshot_required) {
          subscriber.paused = true;
          emit(subscriber, 'resync', { seq: subscriber.seq, host_boot_id: bootId });
        } else {
          for (const event of result.events) {
            emit(subscriber, 'event', event);
            subscriber.seq = event.seq;
          }
        }
      }
    } catch (error) {
      const status = unavailable('list', error);
      for (const subscriber of subscribers) {
        if (!subscriber.offline) emit(subscriber, 'host_unreachable', { ...status, seq: subscriber.seq, current_state_known: false });
        subscriber.offline = true;
      }
    }
  }
  function schedule() {
    if (closed || !subscribers.size || timer !== undefined || polling) return;
    timer = timers.setTimeout(() => {
      timer = undefined;
      polling = poll().finally(() => { polling = null; schedule(); });
    }, pollMs);
    timer?.unref?.();
  }
  return {
    reconnect: () => inflight.run('owned', async () => {
      try { await writable(true, true); return runningStatus(); }
      catch (error) { return unavailable('list', error); }
    }),
    list: cwd => cwd === undefined ? read('list', host => host.list()) :
      read('project-list:' + validateCwd(cwd), async host => ({ ...await host.list(cwd), project_scope: true })),
    snapshot: id => read(`snapshot:${id}`, host => host.snapshot(id)),
    transcript: (id, before, limit) => read(`transcript:${id}`, host => host.transcript(id, before, limit)),
    async chunk(sessionId, source, ref, offset) {
      try {
        await readable();
        const result = await client.chunk(sessionId, source, ref, offset);
        return { ...runningStatus(), ...result };
      } catch (error) {
        if (['invalid_chunk', 'invalid_offset'].includes(error.code || error.message)) throw failure(error.code || error.message);
        return unavailable('chunk', error);
      }
    },
    lookup(key) { validateKey(key); return read(`lookup:${key}`, async host => ({ result: await host.lookup(key) })); },
    abandon: (key) => inflight.run('owned', async () => {
      validateKey(key);
      // Abandon must never start a host or fall back to a cached read.
      try {
        const host = await connect();
        return { host: 'running', ...await host.abandon(key) };
      } catch (error) {
        const code = error.code || error.message;
        if (['invalid_request', 'key_expired', 'key_future'].includes(code)) throw failure(code);
        throw failure('host_unreachable', 503);
      }
    }),
    submit: request => inflight.run('owned', () => submit(request)),
    settingsPreview: (cwd) => inflight.run('owned', async () => {
      cwd = validateCwd(cwd);
      const host = await writable();
      try { return await host.settingsPreview(cwd); } catch { throw failure('host_unreachable', 503); }
    }),
    subscribe(since, send) {
      if (!Number.isSafeInteger(since) || since < 0) throw failure('invalid_since');
      if (closed) throw failure('service_closed', 503);
      const subscriber = { seq: since, send, offline: false, paused: false };
      subscribers.add(subscriber); schedule();
      return () => {
        subscribers.delete(subscriber);
        if (!subscribers.size && timer !== undefined) { timers.clearTimeout(timer); timer = undefined; }
      };
    },
    async shutdown() {
      if (closed) return;
      closed = true;
      if (timer !== undefined) timers.clearTimeout(timer);
      for (const subscriber of subscribers) emit(subscriber, 'shutdown', { seq: subscriber.seq });
      subscribers.clear();
      client.close();
      await Promise.allSettled([polling, connecting, startup]);
    }
  };
}
module.exports = { createOwnedSessionService, resolveSessionHostRuntimeDir, validateKey, validateCwd, lockStatus,
  validateIncarnation, POLL_MS, MAX_BODY_BYTES };
