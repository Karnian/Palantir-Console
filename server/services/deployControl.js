'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const Database = require('better-sqlite3');
const { WORK_KINDS } = require('./inflight');

const MAX_TIMER_MS = 2_147_483_647;
const DRAIN_KEEP_ALIVE_MS = 250;
const COMMIT_HTTP_TIMEOUT_MS = 5000;
const DEPLOY_ID = /^[a-zA-Z0-9-]{1,80}$/;
const failure = error => ({ ok: false, error });
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
// These reads can start a CLI, a remote executor, or an owned-session host.
const PROCESS_READS = [
  /^\/api\/(?:usage|owned-sessions)(?:\/|$)/i,
  /^\/api\/(?:agents(?:\/[^/]+(?:\/usage)?)?|fs|nodes\/[^/]+\/usage)$/i,
  /^\/api\/(?:manager\/(?:status|output)|runs\/[^/]+\/(?:diff|output))$/i,
  // Conversation probes can dispose a dead remote Manager and run remote cleanup.
  /^\/api\/conversations\/(?:top|(?:pm|operator)(?::|%3a)[^/]+)(?:\/events)?$/i,
  /^\/api\/(?:observe\/answers$|session-hub\/answers(?:\/|$))/i,
  /^\/api\/session-hub\/work\/(?:targets$|projects\/[^/]+\/sessions(?:\/|$)|threads\/[^/]+\/[^/]+(?:\/|$))/i,
];

function restarting(res) {
  return res.status(503).json({ error: 'restarting', reason: 'restarting' });
}

function createRequestGate(control, isBrokerRequest, captureTurn) {
  return (req, res, next) => {
    if (control.currentState() === 'accepting') return next();
    let route = (req.baseUrl + req.path).replace(/\/$/, '');
    // Express decodes route parameters before dispatching them.
    try { route = decodeURI(route); } catch { /* Malformed escapes cannot match a decoded parameter. */ }
    if (/^\/api\/health$/i.test(route)
      || req.method === 'POST' && /^\/api\/auth\/(?:login|logout)$/i.test(route)) return next();
    const work = WRITE_METHODS.has(req.method)
      || (['GET', 'HEAD'].includes(req.method) && PROCESS_READS.some(pattern => pattern.test(route)));
    if (!work) return next();
    if (isBrokerRequest(req) && control.acceptsWork(() => captureTurn(req))) return next();
    return restarting(res);
  };
}

function lockSocketBind(socketPath) {
  const directory = path.dirname(socketPath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const parent = fs.lstatSync(directory);
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o777) !== 0o700) {
    throw new Error('invalid_control_socket_directory');
  }
  // Keep the lock file in place so all contenders serialize on one inode.
  const lockPath = `${socketPath}.bind-lock`;
  if (!fs.existsSync(lockPath)) {
    try { fs.closeSync(fs.openSync(lockPath, 'wx', 0o600)); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  const info = fs.lstatSync(lockPath);
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600) {
    throw new Error('invalid_control_socket_bind_lock');
  }
  const lock = new Database(lockPath, { timeout: 0, fileMustExist: true });
  try { lock.exec('BEGIN EXCLUSIVE'); }
  catch (err) {
    lock.close();
    if (err.code === 'SQLITE_BUSY' || err.code === 'SQLITE_LOCKED') throw new Error('control_socket_bind_locked');
    throw err;
  }
  return lock;
}

async function prepareSocket(socketPath) {
  const stat = fs.lstatSync(socketPath, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isSocket() || stat.uid !== process.getuid()) throw new Error('invalid_control_socket');
  await new Promise((resolve, reject) => {
    const peer = net.createConnection(socketPath);
    peer.once('connect', () => {
      peer.destroy();
      reject(new Error('control_socket_in_use'));
    });
    peer.once('error', err => {
      if (err.code === 'ECONNREFUSED') resolve();
      else reject(err);
    });
  });
  const current = fs.lstatSync(socketPath, { throwIfNoEntry: false });
  if (!current?.isSocket() || current.dev !== stat.dev || current.ino !== stat.ino) {
    throw new Error('control_socket_changed');
  }
  fs.unlinkSync(socketPath);
}

function createDeployControl({ socketPath, inflight }) {
  let state = socketPath ? 'held' : 'accepting';
  let ready = false;
  let deployId = null;
  let drainTimer;
  let deadlineMs;
  let controlServer;
  let httpServer;
  let keepAliveTimeout;
  let keepAliveTimeoutBuffer;
  let commitResult;
  let metadata;
  const admissionCallbacks = [];

  function accepting(id = null) {
    clearTimeout(drainTimer);
    if (state === 'draining') {
      inflight.setDraining(false);
      httpServer.keepAliveTimeout = keepAliveTimeout;
      if (keepAliveTimeoutBuffer !== undefined) httpServer.keepAliveTimeoutBuffer = keepAliveTimeoutBuffer;
    }
    state = 'accepting';
    deployId = id;
    deadlineMs = undefined;
  }

  function currentState() {
    if (state === 'draining' && Date.now() >= deadlineMs) accepting();
    return state;
  }

  function markReady() {
    ready = true;
  }

  function onAdmission(callback) {
    if (state === 'held') admissionCallbacks.push(callback);
    else callback();
  }

  function acceptsWork(checkTurn) {
    const current = currentState();
    if (current === 'accepting') return true;
    if (current !== 'draining' || typeof checkTurn !== 'function') return false;
    try { checkTurn(); return true; }
    catch { return false; }
  }

  function assertAccepting(checkTurn) {
    if (!acceptsWork(checkTurn)) throw Object.assign(new Error('restarting'), { code: 'restarting', status: 503 });
  }

  function status() {
    return {
      ...metadata, state: currentState(), deployId, ready,
      inflight: inflight.counts(), aborted: inflight.aborted(),
    };
  }

  async function commit() {
    // HTTP Server.close() destroys sockets whose request headers have yet to
    // arrive. Stop accepting first and let already accepted requests reach HTTP.
    let timer;
    const grace = new Promise(resolve => { timer = setTimeout(resolve, DRAIN_KEEP_ALIVE_MS); });
    const closed = new Promise(resolve => net.Server.prototype.close.call(httpServer, resolve));
    const closedAt = Date.now();
    const started = performance.now();
    inflight.endStreams();
    await Promise.race([grace, closed]);
    clearTimeout(timer);
    httpServer.close();
    await inflight.waitForHttp(Math.max(0, COMMIT_HTTP_TIMEOUT_MS - (performance.now() - started)));
    httpServer.closeIdleConnections();
    return { committed: true, aborted: inflight.aborted(), closedAt };
  }

  function command(request) {
    if (request?.cmd === 'status') return status();
    if (!['admit', 'drain', 'cancel', 'commit'].includes(request?.cmd)) return failure('invalid_command');
    const id = request.deployId;
    if (typeof id !== 'string' || !DEPLOY_ID.test(id)) return failure('invalid_deploy_id');
    const current = currentState();
    if (request.cmd === 'admit') {
      if (request.bootId !== undefined && request.bootId !== metadata.bootId) return failure('boot_mismatch');
      if (current !== 'held') return failure('invalid_state');
      if (!ready) return failure('not_ready');
      accepting(id);
      for (const callback of admissionCallbacks.splice(0)) {
        try { callback(); }
        catch (err) { console.warn('[deploy-control] work startup failed:', err.message); }
      }
      return { ok: true };
    }
    if (request.cmd === 'drain') {
      if (current !== 'accepting') return failure('invalid_state');
      const delay = request.deadlineMs - Date.now();
      if (!Number.isSafeInteger(request.deadlineMs) || delay <= 0 || delay > MAX_TIMER_MS) {
        return failure('invalid_deadline');
      }
      state = 'draining';
      inflight.setDraining(true);
      keepAliveTimeout = httpServer.keepAliveTimeout;
      keepAliveTimeoutBuffer = httpServer.keepAliveTimeoutBuffer;
      httpServer.keepAliveTimeout = Math.min(keepAliveTimeout || DRAIN_KEEP_ALIVE_MS, DRAIN_KEEP_ALIVE_MS);
      if (keepAliveTimeoutBuffer !== undefined) httpServer.keepAliveTimeoutBuffer = 0;
      deployId = id;
      deadlineMs = request.deadlineMs;
      drainTimer = setTimeout(() => accepting(), delay);
      drainTimer.unref();
      return { ok: true };
    }
    if (id !== deployId) return failure('deploy_mismatch');
    if (current === 'committed' && request.cmd === 'commit') return commitResult;
    if (current !== 'draining') return failure('invalid_state');
    if (request.cmd === 'cancel') {
      accepting();
      return { ok: true };
    }
    const counts = inflight.counts();
    if (WORK_KINDS.some(kind => counts[kind] > 0)) return failure('not_idle');
    clearTimeout(drainTimer);
    state = 'committed';
    commitResult = commit();
    return commitResult;
  }

  function handlePeer(socket) {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('error', () => socket.destroy());
    socket.setTimeout(8000, () => socket.destroy());
    socket.on('data', async chunk => {
      buffer += chunk;
      if (buffer.length > 64 * 1024) { socket.destroy(); return; }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      socket.pause();
      let response;
      try { response = await command(JSON.parse(buffer.slice(0, newline))); }
      catch { response = failure('invalid_request'); }
      socket.end(JSON.stringify(response) + '\n');
    });
  }

  async function listen(server, info) {
    if (!socketPath) return;
    metadata = info;
    httpServer = server;
    const lock = lockSocketBind(socketPath);
    try {
      await prepareSocket(socketPath);
      controlServer = net.createServer(handlePeer);
      await new Promise((resolve, reject) => {
        controlServer.once('error', reject);
        controlServer.listen(socketPath, () => {
          try { fs.chmodSync(socketPath, 0o600); }
          catch (err) { reject(err); return; }
          resolve();
        });
      });
    } finally {
      lock.close();
    }
  }

  function close() {
    clearTimeout(drainTimer);
    controlServer?.close();
  }

  return { listen, close, markReady, onAdmission, currentState, isReady: () => ready, acceptsWork, assertAccepting };
}

module.exports = { createDeployControl, createRequestGate, restarting };
