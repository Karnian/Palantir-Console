'use strict';
const path = require('node:path');
const { validateCwd } = require('./ownedSessionService');
const error = (code, status = 409) => Object.assign(new Error(code), { code, status });
const EVENT_LIMIT = 256 * 1024;

function receipt(row, clock) {
  if (!row || row.found === false) return null;
  let summary = null,
    outcome = row.outcome || null;
  if (row.result_json && !row.tainted) {
    try {
      const result = JSON.parse(row.result_json);
      summary = result.result_preview || null;
      if (
        outcome === 'outcome_unknown' &&
        typeof result.is_error === 'boolean'
      ) {
        outcome = result.is_error ? 'errored' : 'completed';
      }
    } catch {
      /* Old or truncated record. */
    }
  }
  return {
    state: row.state,
    outcome,
    reason: row.reason || null,
    deleted: !!row.session_deleted,
    session: row.session_id,
    incarnation: row.incarnation_id,
    summary,
    ...(outcome === 'outcome_unknown' && Number.isSafeInteger(row.updated_at)
      ? { outcome_unknown_age_ms: Math.max(0, clock() - row.updated_at) } : {}),
  };
}

// This is also the complete interface of the SSH peer. The local host remains the authority on requests.
async function managerHostCall(service, request, { clock = Date.now } = {}) {
  const { op, directory, session, incarnation, key } = request;
  const cwd = validateCwd(directory);
  if (cwd !== directory) throw error('project_binding_changed');
  if (op === 'sessions') {
    const result = await service.list(cwd);
    if (result.reason === 'never_started') return [];
    if (result.host !== 'running') throw error('host_unreachable', 503);
    return result.sessions
      .filter((s) => s.cwd === cwd && s.incarnation && !['deleting','deleted'].includes(s.state))
      .sort((a, b) => b.last_activity_seq - a.last_activity_seq)
      .slice(0, 50)
      .map((s) => ({
        session: s.id,
        incarnation: s.incarnation?.id,
        title: s.title || path.basename(cwd),
        state: s.state !== 'active' ? s.state : s.attribution_uncertain ? 'unknown' : s.incarnation?.state,
        provider: 'claude',
        pending: s.pending_approvals,
        recent: s.last_instruction || null,
        activity: s.last_activity_seq,
      }));
  }
  if (op === 'preview') return service.settingsPreview(cwd);
  if (op === 'lookup') {
    const value = await service.lookup(key);
    if (value.host !== 'running') throw error('host_unreachable', 503);
    return receipt(value.result, clock);
  }
  if (op === 'start') return accept({ kind: 'start', cwd, confirmed_settings: true, request_key: key });
  const value = await service.snapshot(session);
  if (value.host !== 'running') throw error('host_unreachable', 503);
  const state = value.state;
  if (
    state?.session?.id !== session ||
    state.session.cwd !== cwd ||
    ['deleted', 'deleting'].includes(state.session.state)
  )
    throw error('target_changed');
  const execution = state.incarnations.find((item) => item.id === incarnation);
  if (!execution) throw error('target_changed');
  const current = state.session.state === 'active' && state.current_incarnation_id === incarnation;
  if (op === 'chunk') {
    const { seq, offset } = request;
    if (!Number.isSafeInteger(seq) || seq < 1 || seq === Number.MAX_SAFE_INTEGER ||
        !Number.isSafeInteger(offset) || offset < 0 || offset >= EVENT_LIMIT)
      throw error('invalid_request', 400);
    const page = await service.transcript(session, seq + 1, 1);
    if (page.host !== 'running') throw error('host_unreachable', 503);
    const event = page.events[0];
    if (event?.seq !== seq || event.incarnation_id !== incarnation || !event.truncated)
      throw error('event_not_found', 404);
    if (event.bytes > EVENT_LIMIT) throw error('event_too_large', 413);
    const chunk = await service.chunk(session, 'event', seq, offset);
    if (chunk.host !== 'running') throw error('host_unreachable', 503);
    if (!chunk.found) throw error('event_not_found', 404);
    if (chunk.total_bytes > EVENT_LIMIT) throw error('event_too_large', 413);
    const result = { offset, data: chunk.data, done: chunk.done, total_bytes: chunk.total_bytes };
    // Leave room for SSH's JSON envelope, including escaped control characters.
    if (Buffer.byteLength(JSON.stringify(result)) <= 240 * 1024) return result;
    const bytes = Buffer.from(result.data);
    let end = 32 * 1024;
    while ((bytes[end] & 0xc0) === 0x80) end--;
    return { ...result, data: bytes.subarray(0, end).toString('utf8'), done: false };
  }
  if (op === 'conversation') {
    const page = await service.transcript(session, request.before, 16);
    if (page.host !== 'running') throw error('host_unreachable', 503);
    return {
      can_send: current && execution.state === 'alive' && !execution.attribution_uncertain,
      events: page.events.filter((event) => event.incarnation_id === incarnation),
      before: page.next_before_seq,
      prompts: state.deliveries
        .filter((d) => d.kind === 'prompt' && d.incarnation_id === incarnation)
        .slice(-30)
        .map((d) => ({
          id: d.id,
          text: d.body,
          truncated: d.body_truncated,
          at: d.created_at,
          state: d.state,
          message_uuid: d.message_uuid,
        })),
    };
  }
  if (!current) throw error('target_changed');
  if (op === 'detail') {
    const delivery = state.deliveries.find((d) => d.request_key === key && d.incarnation_id === incarnation);
    const current = state.incarnations.find((i) => i.id === incarnation);
    const active =
      delivery &&
      current &&
      !current.attribution_uncertain &&
      delivery.turn_gen != null &&
      current.turn_gen === delivery.turn_gen &&
      !delivery.outcome;
    const questions = active
      ? state.tool_requests
          .filter((q) => q.incarnation_id === incarnation && q.state === 'pending')
          .map((q) => ({
            id: q.tool_use_id,
            tool: q.tool_name,
            input: q.input,
            truncated: q.input_truncated,
            ref: q.id,
          }))
      : [];
    for (const q of questions) {
      if (!q.truncated) continue;
      const full = await service.chunk(session, 'tool_input', q.ref, 0);
      if (full.host === 'running' && full.found && full.done && full.total_bytes <= 16384) {
        q.input = full.data;
        q.truncated = false;
      }
    }
    return { receipt: receipt(delivery, clock), questions };
  }
  if (op === 'prompt')
    return accept({
      kind: 'prompt',
      session_id: session,
      incarnation_id: incarnation,
      body: request.instruction,
      request_key: key,
    });
  if (op === 'answer') {
    const command = {
      session_id: session,
      incarnation_id: incarnation,
      target_tool_use_id: request.question,
      request_key: key,
    };
    const decision = request.behavior !== undefined;
    if (decision && !['allow', 'deny'].includes(request.behavior)) throw error('invalid_decision', 400);
    const prior = await service.lookup(key);
    if (prior.host !== 'running') throw error('host_unreachable', 503);
    if (!receipt(prior.result, clock)) {
      const detail = await managerHostCall(service, { ...request, op: 'detail', key: request.promptKey }, { clock });
      const card = detail.questions.find((q) => q.id === request.question);
      if (!card || card.truncated || (card.tool === 'AskUserQuestion') === decision)
        throw error('question_changed');
    }
    // A retry goes through the same host fingerprint check, even after a decision is consumed.
    return accept({
      ...command,
      kind: decision ? 'tool_decision' : 'question_answer',
      body: decision ? { behavior: request.behavior } : { answer: request.answer },
    });
  }
  throw error('invalid_operation', 400);
  async function accept(command) {
    const r = await service.submit(command);
    return { acceptance: r.acceptance, code: r.code, result: receipt(r.result, clock) };
  }
}
module.exports = { managerHostCall, error, EVENT_LIMIT };
