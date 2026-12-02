'use strict';

const WORK_KINDS = Object.freeze(['c1', 'work', 'codex_turn', 'owned', 'snapshot', 'answer']);
const SSE_PATHS = new Set(['/api/events', '/api/session-hub/chat/stream', '/api/owned-sessions/stream']);

function createInflight() {
  const counts = Object.fromEntries([...WORK_KINDS, 'http'].map(kind => [kind, 0]));
  let aborted = 0;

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

  function http(req, res, next) {
    if (['GET', 'HEAD'].includes(req.method) && SSE_PATHS.has(req.path.toLowerCase().replace(/\/$/, ''))) {
      return next();
    }
    const release = track('http');
    res.once('finish', release);
    res.once('close', () => {
      if (!res.writableFinished) aborted++;
      release();
    });
    next();
  }

  return { track, run, http, counts: () => ({ ...counts }), aborted: () => aborted };
}

module.exports = { createInflight, WORK_KINDS };
