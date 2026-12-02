'use strict';

const WORK_KINDS = Object.freeze(['c1', 'work', 'codex_turn', 'owned', 'snapshot', 'answer',
  'agent_runs', 'schedules', 'reaping']);
const SSE_PATHS = new Set(['/api/events', '/api/session-hub/chat/stream', '/api/owned-sessions/stream']);
const REAP_POLL_MS = 250;

function createInflight() {
  const counts = Object.fromEntries([...WORK_KINDS, 'http'].map(kind => [kind, 0]));
  const observed = new Map();
  const retainedGroups = new Set();
  let reapTimer;
  let aborted = 0;
  const responses = new Map();
  const streams = new Set();
  let httpIdle;
  let draining = false;
  let closingStreams = false;

  function track(kind) {
    counts[kind]++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      counts[kind]--;
    };
  }

  async function run(kind, operation) {
    const release = track(kind);
    try { return await operation(); }
    finally { release(); }
  }

  function probeRetainedGroups() {
    for (const group of retainedGroups) {
      try { group.kill(-group.pgid, 0); }
      catch (err) {
        // ESRCH proves absence. EPERM and unexpected probe failures do not.
        if (err.code === 'ESRCH') group.release();
      }
    }
  }

  function retainProcessGroup(pgid, { kill = process.kill, onRelease } = {}) {
    const releaseCount = track('reaping');
    const group = { pgid, kill, release() {
      if (!retainedGroups.delete(group)) return;
      releaseCount();
      if (!retainedGroups.size) {
        clearInterval(reapTimer);
        reapTimer = undefined;
      }
      onRelease?.();
    } };
    retainedGroups.add(group);
    if (!reapTimer) {
      reapTimer = setInterval(probeRetainedGroups, REAP_POLL_MS);
      reapTimer.unref();
    }
    return group.release;
  }

  function http(req, res, next) {
    if (['GET', 'HEAD'].includes(req.method) && SSE_PATHS.has(req.path.toLowerCase().replace(/\/$/, ''))) {
      if (closingStreams) {
        res.setHeader('Connection', 'close');
        return res.status(503).json({ error: 'restarting', reason: 'restarting' });
      }
      streams.add(res);
      res.once('close', () => streams.delete(res));
      res.once('finish', () => streams.delete(res));
      return next();
    }
    if (draining) res.setHeader('Connection', 'close');
    const release = track('http');
    const settle = (interrupted) => {
      if (!responses.delete(res)) return;
      if (interrupted) aborted++;
      release();
      if (responses.size === 0) httpIdle?.();
    };
    responses.set(res, settle);
    res.once('finish', () => settle(false));
    res.once('close', () => settle(true));
    next();
  }

  function setDraining(value) {
    draining = value;
    if (draining) {
      for (const res of responses.keys()) {
        if (!res.headersSent) res.setHeader('Connection', 'close');
      }
    }
  }

  function endStreams() {
    closingStreams = true;
    for (const res of streams) {
      if (res.destroyed || res.writableEnded) continue;
      if (res.headersSent && String(res.getHeader('Content-Type')).includes('text/event-stream')) {
        res.end('event: restarting\ndata: {"reason":"restarting"}\n\n');
      } else if (!res.headersSent) {
        res.setHeader('Connection', 'close');
        res.status(503).json({ error: 'restarting', reason: 'restarting' });
      }
    }
  }

  async function waitForHttp(timeoutMs) {
    if (!responses.size) return;
    let timer;
    try {
      await new Promise(resolve => {
        httpIdle = resolve;
        timer = setTimeout(resolve, timeoutMs);
      });
    } finally {
      clearTimeout(timer);
      httpIdle = undefined;
    }
    for (const [res, settle] of responses) {
      settle(true);
      res.destroy();
    }
  }

  function observe(kind, readCount) {
    observed.set(kind, readCount);
  }

  function snapshot() {
    probeRetainedGroups();
    const result = { ...counts };
    for (const [kind, readCount] of observed) result[kind] += readCount();
    return result;
  }

  return { track, run, observe, retainProcessGroup, http, setDraining, endStreams, waitForHttp, counts: snapshot,
    aborted: () => aborted };
}

module.exports = { createInflight, WORK_KINDS };
