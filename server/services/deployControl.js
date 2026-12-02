'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { WORK_KINDS } = require('./inflight');

const MAX_TIMER_MS = 2_147_483_647;
const DEPLOY_ID = /^[a-zA-Z0-9-]{1,80}$/;
const failure = error => ({ ok: false, error });

function restarting(res) {
  return res.status(503).json({ error: 'restarting', reason: 'restarting' });
}

async function prepareSocket(socketPath) {
  const directory = path.dirname(socketPath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const parent = fs.lstatSync(directory);
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o777) !== 0o700) {
    throw new Error('invalid_control_socket_directory');
  }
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
  fs.unlinkSync(socketPath);
}

function createDeployControl({ socketPath, admitTimeoutMs = 300_000, inflight }) {
  let state = socketPath ? 'held' : 'accepting';
  let ready = false;
  let deployId = null;
  let admitExpired = false;
  let admitTimer;
  let drainTimer;
  let deadlineMs;
  let controlServer;
  let httpServer;
  let commitResult;
  let metadata;

  function accepting(id = null) {
    clearTimeout(admitTimer);
    clearTimeout(drainTimer);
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
    if (state === 'held' && admitExpired) accepting();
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
    httpServer.close();
    const closedAt = Date.now();
    inflight.endStreams();
    await inflight.waitForHttp(5000);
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
      return { ok: true };
    }
    if (request.cmd === 'drain') {
      if (current !== 'accepting') return failure('invalid_state');
      const delay = request.deadlineMs - Date.now();
      if (!Number.isSafeInteger(request.deadlineMs) || delay <= 0 || delay > MAX_TIMER_MS) {
        return failure('invalid_deadline');
      }
      state = 'draining';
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
    if (WORK_KINDS.some(kind => inflight.counts()[kind] > 0)) return failure('not_idle');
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
    if (!Number.isSafeInteger(admitTimeoutMs) || admitTimeoutMs < 1 || admitTimeoutMs > MAX_TIMER_MS) {
      throw new Error('invalid_admit_timeout');
    }
    metadata = info;
    httpServer = server;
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
    admitTimer = setTimeout(() => {
      if (state !== 'held') return;
      admitExpired = true;
      if (ready) accepting();
    }, admitTimeoutMs);
    admitTimer.unref();
  }

  function close() {
    clearTimeout(admitTimer);
    clearTimeout(drainTimer);
    controlServer?.close();
  }

  return { listen, close, markReady, currentState, isReady: () => ready, acceptsWork, assertAccepting };
}

module.exports = { createDeployControl, restarting };
