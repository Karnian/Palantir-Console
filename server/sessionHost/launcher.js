'use strict';
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn, execFile } = require('node:child_process');
const { isClaudeOAuthTokenValue } = require('../services/authResolver');
const { assertSpawnAllowed } = require('../utils/spawnGuard');
const { PROTOCOL_GENERATION: EXPECTED_PROTOCOL_GENERATION } = require('./protocol');
const MAX_CAPABILITY_BYTES = 1024;
const SYSTEMCTL_ENV_KEYS = ['HOME', 'PATH', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'USER'];
function hostEnvironment(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter(([key, value]) =>
    !key.startsWith('PALANTIR_') && key !== 'CLAUDE_CODE_OAUTH_TOKEN' &&
    !(key === 'ANTHROPIC_API_KEY' && isClaudeOAuthTokenValue(value))));
}
function checkCapabilityFile(stat) {
  if (!stat.isFile() || stat.size > MAX_CAPABILITY_BYTES) {
    throw Object.assign(new Error('invalid_host_storage'), { code: 'invalid_host_storage' });
  }
}
async function readCapability(runtimeDir, signal) {
  const file = path.join(runtimeDir, 'capability');
  checkCapabilityFile(await fs.lstat(file));
  signal.throwIfAborted();
  // Recheck the opened file in case the directory entry changed after lstat.
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    signal.throwIfAborted();
    const stat = await handle.stat();
    checkCapabilityFile(stat);
    signal.throwIfAborted();
    const buffer = Buffer.alloc(MAX_CAPABILITY_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stat.size) throw Object.assign(new Error('invalid_host_storage'), { code: 'invalid_host_storage' });
    return buffer.toString('utf8', 0, bytesRead).trim();
  } finally {
    await handle.close();
  }
}
function createClient({ runtimeDir, timeoutMs = 2000, onDisconnect = () => {} }) {
  let socket;
  let bootId;
  let protocolGeneration;
  let bootChanged = false;
  let connected = false;
  let nextId = 0;
  let connecting;
  const pending = new Map();
  const uncertain = new Map();
  function remember(metadata, result) {
    const key = metadata.request_key;
    if (result.found === false || Object.hasOwn(result, 'session_deleted') || Object.hasOwn(result, 'expires_at')) {
      uncertain.delete(key);
      return;
    }
    const kind = result.kind || metadata.kind;
    const previous = metadata.lastState || {};
    // Keep only correlation and state facts, never a request or a returned row containing a body.
    const lastState = {
      id: result.id ?? previous.id,
      state: result.state ?? previous.state,
      outcome: Object.hasOwn(result, 'outcome') ? result.outcome : previous.outcome
    };
    const control = ['start', 'resume', 'close', 'stop', 'handoff', 'delete'].includes(kind);
    const unfinished = control ? lastState.state === 'accepted' : kind === 'prompt' ?
      lastState.outcome == null && !['rejected', 'cancelled', 'expired'].includes(lastState.state) :
      ['queued', 'sending', 'written', 'provider_observed'].includes(lastState.state);
    if (unfinished) uncertain.set(key, { request_key: key, kind, lastState });
    else uncertain.delete(key);
  }
  function rememberUnknown(metadata) {
    if (!uncertain.has(metadata.request_key)) {
      uncertain.set(metadata.request_key, { request_key: metadata.request_key, kind: metadata.kind,
        lastState: { state: 'acceptance_unknown' } });
    }
  }
  function observeEvents(events) {
    for (const event of events || []) {
      if (event.type !== 'transition') continue;
      const change = event.json;
      if (!['deliveries', 'control_requests'].includes(change?.table)) continue;
      for (const metadata of [...uncertain.values()]) {
        const id = change.table === 'control_requests' ? metadata.request_key : metadata.lastState.id;
        if (id !== undefined && id === change.id) remember(metadata, change);
      }
    }
  }
  function request(type, fields) {
    if (!connected) return Promise.reject(new Error('host_disconnected'));
    const id = ++nextId;
    const trackedFields = type === 'submit' ?
      { request: { request_key: fields.request.request_key, kind: fields.request.kind } } : fields;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        if (type === 'submit') rememberUnknown(trackedFields.request);
        reject(new Error(type === 'submit' ? 'acceptance_unknown' : 'request_timeout'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, type, fields: trackedFields });
      socket.write(JSON.stringify({ type, id, ...fields }) + '\n');
    });
  }
  async function connect() {
    if (connected) return api;
    if (connecting) return connecting;
    const abort = new AbortController();
    let current;
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('handshake_timeout');
        abort.abort(error);
        current?.destroy(error);
        reject(error);
      }, timeoutMs);
    });
    const handshake = (async () => {
      const capability = await readCapability(runtimeDir, abort.signal);
      abort.signal.throwIfAborted();
      await new Promise((resolve, reject) => {
        let buffer = '';
        let greeted = false;
        current = net.createConnection(path.join(runtimeDir, 'host.sock'));
        current.setEncoding('utf8');
        socket = current;
        current.on('connect', () => current.write(JSON.stringify({ type: 'hello', capability }) + '\n'));
        current.on('data', chunk => {
          buffer += chunk.toString();
          if (Buffer.byteLength(buffer) > 16777216) return current.destroy(new Error('response_too_large'));
          let end;
          while ((end = buffer.indexOf('\n')) !== -1) {
            let message;
            try { message = JSON.parse(buffer.slice(0, end)); } catch { return current.destroy(new Error('invalid_response')); }
            buffer = buffer.slice(end + 1);
            if (!greeted) {
              if (message.type !== 'hello') return current.destroy(new Error('invalid_handshake'));
              greeted = true;
              bootChanged = bootId !== undefined && bootId !== message.host_boot_id;
              bootId = message.host_boot_id;
              const generation = message.protocol_generation;
              protocolGeneration = Number.isSafeInteger(generation) && generation > 0 ? generation : undefined;
              connected = true;
              resolve();
            } else {
              const entry = pending.get(message.id);
              if (!entry) continue;
              pending.delete(message.id);
              clearTimeout(entry.timer);
              if (['error', 'not_accepted', 'rejected'].includes(message.type)) {
                const unknown = message.type === 'error' && entry.type === 'submit';
                if (unknown) rememberUnknown(entry.fields.request);
                entry.reject(Object.assign(new Error(unknown ? 'acceptance_unknown' : message.code || message.type),
                  { code: message.code || message.type }));
              } else {
                if (entry.type === 'submit') remember(entry.fields.request, message.result);
                if (entry.type === 'lookup' && uncertain.has(entry.fields.request_key)) {
                  remember(uncertain.get(entry.fields.request_key), message.result);
                }
                if (entry.type === 'abandon') {
                  const metadata = uncertain.get(entry.fields.request_key);
                  if (message.result.abandoned) uncertain.delete(entry.fields.request_key);
                  else if (metadata && message.result.existing) remember(metadata, message.result.existing);
                }
                if (entry.type === 'events_since') observeEvents(message.result.events);
                entry.resolve(message.result);
              }
            }
          }
        });
        current.on('error', error => { if (!greeted) reject(error); });
        current.on('close', () => {
          if (socket !== current) return;
          connected = false;
          if (greeted) onDisconnect();
          if (!greeted) reject(new Error('handshake_closed'));
          for (const entry of pending.values()) {
            clearTimeout(entry.timer);
            if (entry.type === 'submit') rememberUnknown(entry.fields.request);
            entry.reject(new Error(entry.type === 'submit' ? 'acceptance_unknown' : 'host_disconnected'));
          }
          pending.clear();
        });
      });
      return api;
    })();
    connecting = Promise.race([handshake, expired]);
    try { return await connecting; } finally { clearTimeout(timer); connecting = null; }
  }
  const api = {
    connect,
    get hostBootId() { return bootId; },
    get hostProtocolGeneration() { return protocolGeneration; },
    get hostBootChanged() { return bootChanged; },
    submit: value => request('submit', { request: value }),
    lookup: request_key => request('lookup', { request_key }),
    abandon: request_key => request('abandon', { request_key }),
    snapshot: session_id => request('snapshot', { session_id }),
    transcript: (session_id, before_seq, limit = 50) => request('transcript', { session_id, before_seq, limit }),
    chunk: (session_id, source, id_or_seq, offset = 0) => request('chunk', { session_id, source, id_or_seq, offset }),
    list: cwd => request('list', cwd === undefined ? {} : { cwd }),
    settingsPreview: cwd => request('settings_preview', { cwd }),
    eventsSince: (seq, options = {}) => request('events_since', { seq,
      ...(options.maxBytes !== undefined ? { max_bytes: options.maxBytes } : {}) }),
    async reconcile() {
      await connect();
      const results = new Map();
      for (const key of [...uncertain.keys()]) {
        results.set(key, await api.lookup(key));
      }
      return results;
    },
    close() { socket?.destroy(); }
  };
  return api;
}
// Resolve the directory once so exclusion and storage use the same runtime.
// Reject file aliases before SQLite can follow them into another host's store.
function inspectHostRuntime(runtimeDir, create = false) {
  const syncFs = require('node:fs');
  if (create) syncFs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  let canonical;
  try { canonical = syncFs.realpathSync(runtimeDir); }
  catch (error) {
    if (!create && error.code === 'ENOENT') return { runtimeDir: path.resolve(runtimeDir), history: false };
    throw Object.assign(new Error('invalid_host_storage'), { code: 'invalid_host_storage' });
  }
  if (!syncFs.statSync(canonical).isDirectory()) {
    throw Object.assign(new Error('invalid_host_storage'), { code: 'invalid_host_storage' });
  }
  let history = false;
  for (const name of ['host.db', 'host.db-wal', 'host.db-shm', 'host.db-journal', 'host.lock', 'host.lock-journal', 'host.lock-wal', 'host.lock-shm']) {
    const file = path.join(canonical, name);
    try {
      const stat = syncFs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || syncFs.realpathSync(file) !== file) {
        throw Object.assign(new Error('invalid_host_storage'), { code: 'invalid_host_storage' });
      }
      if (name === 'host.db') history = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw Object.assign(new Error('invalid_host_storage'), { code: 'invalid_host_storage' });
    }
  }
  return { runtimeDir: canonical, history };
}
async function ensureHost({ runtimeDir, entry = path.join(__dirname, 'main.js'), timeoutMs = 5000,
  execFile: run = execFile, spawn: launch = spawn, assertSpawnAllowed: guard = assertSpawnAllowed }) {
  if (process.env.PALANTIR_LEGACY_CLAUDE_CREDENTIAL_ACCESS === '1') {
    throw Object.assign(new Error('legacy_credential_mode'), { code: 'legacy_credential_mode' });
  }
  const unit = process.env.PALANTIR_SESSION_HOST_UNIT;
  if (unit !== undefined && !/^(?!-)[A-Za-z0-9@._-]+\.service$/.test(unit)) {
    throw Object.assign(new Error('invalid_session_host_unit'), { code: 'invalid_session_host_unit' });
  }
  runtimeDir = inspectHostRuntime(runtimeDir).runtimeDir;
  const deadline = Date.now() + timeoutMs;
  async function probe(budgetMs) {
    const client = createClient({ runtimeDir, timeoutMs: budgetMs });
    try { return await client.connect(); } catch { client.close(); return null; }
  }
  let launched = false;
  while (Date.now() < deadline) {
    const client = await probe(Math.max(1, Math.min(250, deadline - Date.now())));
    if (client) return client;
    if (!launched) {
      if (unit !== undefined) {
        const timeout = deadline - Date.now();
        if (timeout <= 0) break;
        try {
          guard({ command: 'systemctl', source: 'session-host:systemd' });
          const env = {};
          for (const key of SYSTEMCTL_ENV_KEYS) {
            const value = process.env[key];
            if (value !== undefined) env[key] = value;
          }
          run('systemctl', ['--user', 'start', '--', unit], { shell: false, timeout, killSignal: 'SIGKILL', env }, () => {});
        } catch { /* The handshake decides whether the host is available. */ }
      } else {
        const child = launch(process.execPath, [entry, '--runtime-dir', runtimeDir],
          { detached: true, stdio: 'ignore', env: hostEnvironment() });
        child.on('error', () => {});
        child.unref();
      }
      launched = true;
    }
    const pause = Math.min(15, deadline - Date.now());
    if (pause > 0) await new Promise(resolve => setTimeout(resolve, pause));
  }
  if (unit !== undefined && timeoutMs > 0) {
    // Check once at the polling deadline, with a small budget for filesystem and socket I/O.
    const client = await probe(Math.min(25, timeoutMs));
    if (client) return client;
  }
  throw new Error('host_start_timeout');
}
module.exports = { ensureHost, createClient, hostEnvironment, inspectHostRuntime, EXPECTED_PROTOCOL_GENERATION };
