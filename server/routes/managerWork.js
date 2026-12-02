'use strict';
const express = require('express');
const { requireSessionHubCookie } = require('../middleware/sessionHubCookie');
const { redactSecrets } = require('../services/memorySanitize');
const clean = (value, limit) => redactSecrets(String(value ?? '').slice(0, limit)).text;
const { error } = require('../services/managerWorkHost');
// Cookie authentication identifies the installation's shared operator.
const cookieActor = 'cookie_operator';
const eventStatus = new Map([['event_not_found', 404], ['event_too_large', 413]]);
const sshTransportErrors = new Set([
  'SSH_TRANSPORT', 'ETIMEDOUT', 'EPIPE', 'ECONNRESET', 'ECONNABORTED', 'ECONNREFUSED',
  'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ERR_STREAM_DESTROYED', 'EOF',
  'MCP_WRAPPER_RUNTIME_UNAVAILABLE',
]);

function createManagerWorkRouter({ work, hub, postBodyGate }) {
  const router = express.Router();
  const resolutionConsent = (req) => ({
    remoteStoppedConfirmed: req.body?.remote_stopped_confirmed === true,
    localStoppedConfirmed: req.body?.local_stopped_confirmed === true,
  });
  const human = (row) => ({
    id: row.id,
    turn: row.turn_id,
    node: row.node_id,
    machine: row.node_name,
    project: row.project_name,
    project_id: row.project_id,
    provider: row.provider,
    directory: row.directory,
    session: row.session_id,
    incarnation_id: row.incarnation_id,
    instruction: row.instruction,
    stage: row.stage,
    outcome: row.outcome,
    outcome_unknown_age_ms: row.outcome_unknown_age_ms,
    summary: row.summary,
    ...work.review(row),
  });
  const handle = (fn) => async (req, res, next) => {
    try {
      res.json(await fn(req));
    } catch (err) {
      next(err);
    }
  };
  let turnBudget;
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.auth?.actor !== 'session_hub') return requireSessionHubCookie(req, res, next);
    if (!(
      (req.method === 'GET' && req.path === '/targets') ||
      (req.method === 'POST' && req.path === '/proposals')
    ))
      return next(error('forbidden', 403));
    try {
      const token = req.headers.authorization.slice(7);
      const capture = () => hub.captureHubTurn(token);
      const handle = capture();
      if (!turnBudget || turnBudget.turn !== handle.turn_id)
        turnBudget = { turn: handle.turn_id, reads: 0, targets: new Map() };
      if (++turnBudget.reads > 30) throw error('turn_limit', 429);
      req.workTurn = handle;
      req.workBudget = turnBudget;
      req.checkTurn = () => {
        const current = capture();
        if (current.turn_id !== handle.turn_id || current.generation !== handle.generation)
          throw error('turn_changed');
      };
      next();
    } catch (err) {
      next(err);
    }
  });
  // An 8000-byte instruction can occupy up to 48000 bytes after JSON escaping.
  router.use(express.json({ limit: 65536 }));
  if (postBodyGate) router.use(postBodyGate);
  router.get(
    '/targets',
    handle(async (req) => {
      if (!req.workTurn) throw error('forbidden', 403);
      const { project } = req.query;
      if (project === undefined) {
        const recent = work.list(req.workTurn.thread_id).slice(0, 12);
        const pending = recent
          .filter(
            (row) =>
              ['starting', 'sending', 'delivered'].includes(row.stage) || row.outcome === 'outcome_unknown'
          )
          .slice(0, 4);
        const refreshed = await Promise.allSettled(
          pending.map((row) => work.inspect(req.workTurn.thread_id, row.id, req.checkTurn))
        );
        const unavailable = new Set(
          pending.filter((row, i) => refreshed[i].status === 'rejected').map((row) => row.id)
        );
        req.checkTurn();
        return {
          projects: work.targets().slice(0, 100),
          work: work
            .list(req.workTurn.thread_id)
            .slice(0, 12)
            .map((r) => ({
              project: r.project_name,
              provider: r.provider,
              machine: r.node_name,
              instruction: clean(r.instruction, 400),
              stage: r.stage,
              current:
                !unavailable.has(r.id) &&
                (!pending.length ||
                  pending.some((p) => p.id === r.id) ||
                  ['proposed', 'finished', 'failed', 'ready'].includes(r.stage)),
              outcome: r.outcome,
              summary: r.summary,
            })),
        };
      }
      if (typeof project !== 'string') throw error('invalid_project', 400);
      const targets = await work.sessions(project, req.query.provider, req.checkTurn);
      req.checkTurn();
      req.workBudget.targets.set(project, targets);
      return {
        unavailable: targets.unavailable,
        sessions: targets.sessions.map((s) => ({
          ...s,
          title: clean(s.title, 128),
          recent: clean(s.recent, 180),
        })),
      };
    })
  );
  router.post(
    '/proposals',
    handle(async (req) => {
      const turn = req.workTurn;
      if (!turn) throw error('forbidden', 403);
      if (req.body?.session != null && typeof req.body.session !== 'string') throw error('invalid_request', 400);
      const targets = req.workBudget.targets.get(req.body?.project);
      if (
        !targets ||
        targets.unavailable?.includes(
          req.body.provider || (req.body.session?.startsWith('cx_') ? 'codex' : 'claude')
        ) ||
        (req.body.session &&
          !targets.sessions.some(
            (s) => s.session === req.body.session && s.incarnation === req.body.incarnation
          ))
      )
        throw error('target_not_listed', 409);
      const row = await work.propose(turn, req.body, req.checkTurn, targets.binding);
      return {
        id: row.id,
        stage: row.stage,
        node: row.node_name,
        project: row.project_name,
        provider: row.provider,
      };
    })
  );
  router.get(
    '/projects',
    handle(() => ({ projects: work.targets() }))
  );
  router.get(
    '/projects/:project/sessions',
    handle((req) => work.sessions(req.params.project, req.query.provider))
  );
  const selection = (req) => ({
    session: req.params.session,
    incarnation: req.query.incarnation,
    binding: req.query.binding,
  });
  function cursor(req) {
    const before = req.query.before === undefined ? undefined : Number(req.query.before);
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1))
      throw error('invalid_request', 400);
    return before;
  }
  function eventSeq(req) {
    const seq = Number(req.params.seq);
    if (!Number.isSafeInteger(seq) || seq < 1 || seq === Number.MAX_SAFE_INTEGER)
      throw error('invalid_request', 400);
    return seq;
  }
  router.get(
    '/projects/:project/sessions/:session/conversation',
    handle((req) => work.directConversation(req.params.project, selection(req), cursor(req)))
  );
  router.get(
    '/projects/:project/sessions/:session/conversation/events/:seq',
    handle((req) => work.directEventText(req.params.project, selection(req), eventSeq(req)))
  );
  router.post(
    '/projects/:project/sessions/:session/resolve',
    handle((req) => work.resolveDirectTurn(
      req.params.project, selection(req), req.body?.seq, cookieActor, resolutionConsent(req)
    ))
  );
  router.post(
    '/projects/:project/sessions/:session/followup',
    handle(async (req) => ({
      work: human(
        (await work.directFollowup(req.body?.thread, req.params.project, selection(req), req.body || {}, cookieActor)).work
      ),
    }))
  );
  router.get(
    '/threads/:thread',
    handle((req) => ({ work: work.list(req.params.thread).map(human) }))
  );
  router.get(
    '/threads/:thread/:id',
    handle(async (req) => {
      const { work: row, ...rest } = await work.inspect(req.params.thread, req.params.id);
      return { ...rest, work: human(row) };
    })
  );
  router.post(
    '/threads/:thread/:id/preview',
    handle(async (req) => {
      const { work: row, ...preview } = await work.preview(req.params.thread, req.params.id);
      return { ...preview, work: human(row) };
    })
  );
  router.post(
    '/threads/:thread/:id/send',
    handle(async (req) => ({
      work: human((await work.execute(
        req.params.thread, req.params.id, req.body?.approval ?? req.body?.confirmation,
        cookieActor, req.body?.approve === true
      )).work),
    }))
  );
  router.get(
    '/threads/:thread/:id/conversation',
    handle((req) => work.conversation(req.params.thread, req.params.id, cursor(req)))
  );
  router.get(
    '/threads/:thread/:id/conversation/events/:seq',
    handle((req) => work.eventText(req.params.thread, req.params.id, eventSeq(req)))
  );
  router.post(
    '/threads/:thread/:id/resolve',
    handle(async (req) => ({
      work: human(await work.resolveWorkTurn(
        req.params.thread, req.params.id, cookieActor, resolutionConsent(req)
      )),
    }))
  );
  router.post(
    '/threads/:thread/:id/followup',
    handle(async (req) => ({
      work: human((await work.followup(req.params.thread, req.params.id, req.body || {}, cookieActor)).work),
    }))
  );
  router.post(
    '/threads/:thread/:id/answer',
    handle((req) => work.answer(req.params.thread, req.params.id, req.body || {}, cookieActor))
  );
  router.use((req, res) => res.status(404).json({ error: 'not_found' }));
  router.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.code === 'invalid_operation') return res.status(501).json({ error: 'peer_outdated' });
    if (sshTransportErrors.has(err.code))
      return res.status(503).json({ error: 'host_unreachable', reason: 'host_unreachable' });
    const code =
      typeof err.code === 'string' && /^[a-z_]{1,64}$/.test(err.code) ? err.code : 'work_unavailable';
    const status = err.status >= 400 && err.status < 600 ? err.status : eventStatus.get(code) ?? 503;
    res.status(status).json({
      error: code, reason: code, ...(err.localConfirmationRequired ? { local_confirmation_required: true } : {}),
    });
  });
  return router;
}
module.exports = { createManagerWorkRouter };
