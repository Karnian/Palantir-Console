import { h } from '../../vendor/preact.module.js';
import { useEffect, useRef, useState } from '../../vendor/hooks.module.js';
import htm from '../../vendor/htm.module.js';
import { apiFetch } from '../lib/api.js';
import { createClientMessageKey, setSubmissionPending } from '../lib/clientMessageKey.js';
import { OWNED_COPY } from '../lib/copy.js';
import { Modal } from './Modal.js';
import { OwnedQuestion } from './owned/OwnedQuestion.js';
import { ownedLabel, parseOwnedJson } from './owned/format.js';

const html = htm.bind(h);
const providerName = (value) => (value === 'codex' ? 'Codex' : 'Claude');
const base = (thread) => '/api/session-hub/work/threads/' + encodeURIComponent(thread);
const url = (thread, id) => base(thread) + '/' + encodeURIComponent(id);
const post = (address, body, options) =>
  apiFetch(address, { method: 'POST', body: JSON.stringify(body), ...options });
const instructionLimit = 8000;
const resolveWarning = '작업이 일부 실행됐거나 원격 기기에서 아직 실행 중일 수 있습니다. 이 지시는 다시 보내지 않습니다. 종료된 것으로 처리할까요?';
const checkingReceipt = '전달 확인 중 — 다시 보내도 같은 요청으로 처리합니다';
const unconfirmedWorkAnswers = new Map();
const collapsedEventText = '긴 세션 기록 · 일부 생략';
const connectionError = '기기에서 상태를 확인하지 못했습니다. 연결 후 다시 확인하세요.';
const transportCodes = new Set(['host_unreachable', 'peer_unavailable', 'node_unreachable', 'connection_lost',
  'transport_error', 'MCP_WRAPPER_RUNTIME_UNAVAILABLE']);
const stageLabel = {
  proposed: '전달 전',
  starting: '시작 접수 확인 중',
  ready: '새 세션 준비됨',
  sending: '전달 확인 중',
  delivered: '접수됨',
  finished: '처리 종료',
  failed: '실패',
};
const stageOrder = Object.keys(stageLabel);
const pollsStage = (stage) => ['starting', 'sending', 'delivered'].includes(stage);
const lateResultWindow = 10 * 60_000;
const waitingForClaudeResult = (row) => row?.provider === 'claude' && row.stage === 'finished' &&
  row.outcome === 'outcome_unknown' && !row.summary;
const errorLabel = {
  invalid_request: '요청을 확인해 주세요. 지시는 UTF-8 기준 8000바이트까지 보낼 수 있습니다.',
  invalid_stage: '현재 작업 상태에서는 이 조작을 할 수 없습니다.',
  invalid_answer: '답변 내용과 선택지를 확인해 주세요.',
  proposal_limit: '이 대화 차례의 작업안 개수 한도에 도달했습니다.',
  work_not_found: '이 대화에서 작업을 찾을 수 없습니다.',
  work_changed: '작업 상태가 바뀌었습니다. 새로 확인해 주세요.',
  approval_stale: '현재 지시와 대상을 다시 검토한 뒤 승인해 주세요.',
  approval_required: '전송 승인 기록이 없습니다. 지시와 대상을 확인한 뒤 승인해 주세요.',
  project_unavailable: '이 프로젝트를 작업 위임에 사용할 수 없습니다.',
  answer_rejected: '세션 호스트가 답변을 거부했습니다.',
  codex_unavailable: '이 기기에서 Codex CLI를 확인할 수 없습니다.',
  session_busy: '이 세션의 앞선 작업이 진행 중입니다.',
  codex_thread_unavailable: '이 Codex 세션을 이어서 실행할 수 없습니다.',
  project_binding_changed: '프로젝트의 기기 또는 경로가 바뀌었습니다.',
  target_changed: '세션 실행이 바뀌었습니다.',
  settings_confirmation_required: '프로젝트 설정을 다시 확인해 주세요.',
  node_offline: '기기가 오프라인입니다.',
  request_conflict: '이 요청은 다른 지시로 이미 접수됐습니다.',
  restarting: '배포가 끝난 뒤 다시 시도해 주세요.',
  turn_running: '이 작업은 아직 이 서버에서 실행 중입니다.',
  turn_maybe_running: '이전 Codex 실행이 아직 이 기기에서 돌고 있습니다',
  remote_confirmation_required: '원격 기기에서 Codex 작업이 끝났는지 확인해 주세요.',
  node_cordoned: '이 기기는 새 작업을 받지 않습니다.',
  question_changed: '이 질문은 이미 처리됐거나 바뀌었습니다.',
  thread_not_active: '현재 대화에서만 전달할 수 있습니다.',
  event_not_found: '이 실행에서 해당 기록을 찾을 수 없습니다.',
  event_too_large: '기록이 256 KiB를 초과해 전문을 표시할 수 없습니다.',
  invalid_chunk: '기록 전문을 읽을 수 없습니다.',
  receipt_unavailable: '이 작업의 접수 기록을 찾을 수 없습니다.',
  invalid_request_key: '작업 요청 키를 확인할 수 없습니다.',
  abandoned: '요청이 폐기됐습니다.',
  incarnation_ended: '지시를 보낸 세션 실행이 종료됐습니다.',
  effect_invalidated: '작업 실행 조건이 바뀌었습니다.',
  effect_failed: '세션 호스트가 작업을 실행하지 못했습니다.',
  outcome_unknown: '결과 불명',
  outcome_resolved: '결과 불명 — 사람이 종료 처리',
};
const errorCode = (err) => err.data?.error || err.reason || err.code;
const isTransport = (err) => transportCodes.has(errorCode(err)) ||
  (err instanceof TypeError && !err.status);
function workLabel(code) {
  if (transportCodes.has(code)) return connectionError;
  if (Object.hasOwn(errorLabel, code)) return errorLabel[code];
  return Object.hasOwn(OWNED_COPY, code) && code !== 'unknown' ? ownedLabel(code) : OWNED_COPY.error;
}
function describe(err) {
  return isTransport(err) ? connectionError : workLabel(errorCode(err));
}

function readPendingFollowup(key) {
  try {
    const request = JSON.parse(window.sessionStorage.getItem(key));
    if (typeof request?.instruction === 'string' && request.instruction.trim() &&
        new TextEncoder().encode(request.instruction).length <= instructionLimit &&
        typeof request.request_id === 'string' && /^[a-zA-Z0-9_-]{12,100}$/.test(request.request_id))
      return request;
  } catch {
    // In-memory retry remains available while the panel is open.
  }
  return null;
}

function savePendingFollowup(key, request) {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(request));
  } catch {
    // Storage can be unavailable or blocked.
  }
}

function settlePendingFollowup(key, attempt, failedOutcome) {
  try {
    const current = readPendingFollowup(key);
    const sameRequest = current?.request_id === attempt.request_id;
    if (sameRequest && current.attempt_token !== attempt.attempt_token) return;
    setSubmissionPending('work:followup:' + attempt.request_id, false);
    if (!sameRequest) return;
    if (failedOutcome === undefined) window.sessionStorage.removeItem(key);
    else savePendingFollowup(key, { ...attempt, failed: true, outcome: failedOutcome });
  } catch {
    // Storage can be unavailable or blocked.
  }
}

function pollBackoff() {
  let previous, interval = 5000;
  return (err) => {
    const key = err && (errorCode(err) || err.message);
    interval = key && key === previous ? Math.min(interval * 2, 60000) : 5000;
    previous = key;
    return interval;
  };
}

function StartPreview({ preview, confirmed, setConfirmed, busy, onStart }) {
  const { settings, confirmation } = preview;
  const canConfirm = settings.ok && !!confirmation && !busy;
  return html`<section>
    ${settings.provider === 'codex'
      ? html`<dl>
          <dt>${OWNED_COPY.cli}</dt><dd>${settings.version}</dd>
          <dt>${OWNED_COPY.cwd}</dt><dd><code>${settings.cwd}</code></dd>
          <dt>승인 정책</dt><dd><code>${settings.approval_policy}</code> · 명령을 묻지 않고 실행</dd>
          <dt>샌드박스</dt><dd><code>${settings.sandbox}</code> · 프로젝트 폴더와 임시 폴더에만 쓰기</dd>
        </dl>`
      : html`<p>${OWNED_COPY.projectWarning}</p><p>${OWNED_COPY.userWarning}</p>
        <h3>${OWNED_COPY.hooks}</h3>
        ${(settings.hooks || []).map((hook) => html`<p key=${hook.event}>${hook.event} · ${hook.paths.join(' · ')}</p>`)}
        <h3>${OWNED_COPY.mcp}</h3>
        ${(settings.mcp_servers || []).map((server) => html`<p key=${server.name}>${server.name} · ${server.paths.join(' · ')}</p>`)}
        <h3>${OWNED_COPY.sources}</h3>
        ${(settings.source_paths || []).map((path) => html`<p key=${path}>${path}</p>`)}
        ${settings.warnings?.includes('permission_request_hook') &&
          html`<p class="owned-unknown" role="alert">${OWNED_COPY.permissionWarning}</p>`}`}
    ${!settings.ok && html`<p role="alert">${ownedLabel(settings.reason)} ${settings.detail || ''}</p>`}
    <label><input type="checkbox" checked=${confirmed} disabled=${!canConfirm}
      onChange=${(event) => setConfirmed(event.target.checked)} /> ${OWNED_COPY.confirm}</label>
    <button class="primary" disabled=${!canConfirm || !confirmed}
      onClick=${onStart}>설정 확인 후 승인하고 전송</button>
  </section>`;
}

function ResolveTurnButton({ remote, disabled, onResolve }) {
  const [open, setOpen] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [stopped, setStopped] = useState(false);
  function showConfirmation() {
    setAcknowledged(false);
    setStopped(false);
    setOpen(true);
  }
  async function confirm() {
    if (disabled) return;
    if (remote) showConfirmation();
    else if (window.confirm(resolveWarning) && await onResolve({})) showConfirmation();
  }
  return html`
    <button type="button" class="ghost" disabled=${disabled} onClick=${confirm}>종료된 것으로 처리</button>
    ${open && html`<${Modal} open=${true} ariaLabel="Codex 작업 종료 처리" onClose=${() => setOpen(false)}>
      <div class="modal-header"><h2>Codex 작업 종료 처리</h2></div>
      <div class="modal-body">
        <p>${resolveWarning}</p>
        <p>이전 작업이 끝나기 전에 이어서 지시하면 두 실행이 같은 대화를 동시에 사용할 수 있습니다.</p>
        <p><label><input type="checkbox" checked=${acknowledged}
          onChange=${(e) => setAcknowledged(e.target.checked)} /> 결과를 확인할 수 없는 작업으로 남기는 데 동의합니다.</label></p>
        <p><label><input type="checkbox" checked=${stopped}
          onChange=${(e) => setStopped(e.target.checked)} />
          ${remote ? '원격 기기에서 codex 작업이 끝난 것을 확인했습니다' : '이 기기에서 Codex 작업이 끝난 것을 확인했습니다'}</label></p>
      </div>
      <div class="modal-footer">
        <button type="button" class="ghost" onClick=${() => setOpen(false)}>취소</button>
        <button type="button" class="primary" disabled=${disabled || !acknowledged || !stopped} onClick=${() => {
          if (disabled || !acknowledged || !stopped) return;
          setOpen(false);
          onResolve(remote ? { remote_stopped_confirmed: true } : { local_stopped_confirmed: true });
        }}>확인하고 종료 처리</button>
      </div>
    </${Modal}>`}
  `;
}

function WorkCard({ thread, work, readOnly, onOpen }) {
  const [live, setLive] = useState(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [pollError, setPollError] = useState('');
  const [preview, setPreview] = useState(null),
    [confirmed, setConfirmed] = useState(false),
    [reviewRequired, setReviewRequired] = useState(false);
  const pending = useRef(false),
    submissionController = useRef(null),
    mounted = useRef(true),
    epoch = useRef(0),
    lateDeadline = useRef(null);
  const address = url(thread, work.id);
  const sendKey = 'work:send:' + address;
  const setAnswerPending = (question, active) => {
    const questions = unconfirmedWorkAnswers.get(address) || new Set();
    if (active) questions.add(question);
    else questions.delete(question);
    if (questions.size) unconfirmedWorkAnswers.set(address, questions);
    else unconfirmedWorkAnswers.delete(address);
    setSubmissionPending('work:answer:' + address + ':' + question, active);
  };
  const settleAnswers = questions => {
    if (!Array.isArray(questions)) return;
    for (const question of unconfirmedWorkAnswers.get(address) || []) {
      if (!questions.some(item => item.id === question)) setAnswerPending(question, false);
    }
  };
  const resultUpdated = waitingForClaudeResult(live?.work) && work.stage === 'finished' && !waitingForClaudeResult(work);
  const row = live && work.outcome !== 'outcome_resolved' && !resultUpdated &&
    stageOrder.indexOf(live.work.stage) >= stageOrder.indexOf(work.stage) ? live.work : work;
  const canPreview = !row.session && row.stage === 'proposed';
  const lateResult = waitingForClaudeResult(row);
  const pollable = pollsStage(row.stage) || lateResult;
  useEffect(() => {
    if (!['starting', 'sending', 'proposed'].includes(row.stage)) setSubmissionPending(sendKey, false);
    if (row.stage === 'finished' || row.stage === 'failed') settleAnswers([]);
  }, [address, row.stage]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      epoch.current++;
      submissionController.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (!pollable) return;
    let closed = false,
      timer;
    const backoff = pollBackoff();
    let lateDelay = 5000;
    function rememberDeadline(age) {
      const elapsed = Number.isFinite(age) ? Math.max(0, age) : 0;
      const deadline = performance.now() + Math.max(0, lateResultWindow - elapsed);
      lateDeadline.current = Math.min(lateDeadline.current ?? deadline, deadline);
    }
    if (lateResult) rememberDeadline(row.outcome_unknown_age_ms);
    const refresh = async () => {
      if (lateResult && performance.now() >= lateDeadline.current) return;
      const version = epoch.current;
      let failure;
      try {
        if (!pending.current) {
          const next = await apiFetch(address);
          if (!closed && version === epoch.current) {
            if (!['starting', 'sending'].includes(next.work.stage)) setSubmissionPending(sendKey, false);
            settleAnswers(next.questions);
            setLive(next);
            setPollError('');
            if (waitingForClaudeResult(next.work)) rememberDeadline(next.work.outcome_unknown_age_ms);
            if (lateResult ? !waitingForClaudeResult(next.work) : !pollsStage(next.work.stage)) return;
          }
        }
      } catch (err) {
        if (!closed && version === epoch.current) {
          failure = err;
          setPollError(describe(err));
        }
      }
      if (closed) return;
      const delay = lateResult ? lateDelay : backoff(failure);
      if (!lateResult || performance.now() + delay < lateDeadline.current) timer = setTimeout(refresh, delay);
      lateDelay = Math.min(lateDelay * 2, 60_000);
    };
    void refresh();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [address, pollable, lateResult]);
  async function act(name, body = {}) {
    if (pending.current || (readOnly && name !== 'resolve')) return;
    pending.current = true;
    const controller = new AbortController();
    submissionController.current = controller;
    const version = ++epoch.current;
    setBusy(true);
    setError('');
    if (name === 'preview') {
      setPreview(null);
      setConfirmed(false);
    }
    let received = false;
    try {
      // Proposal sends are keyed by work and phase, answers by work and question.
      let result = await post(address + '/' + name, body, {
        signal: controller.signal, restartRetry: name === 'send' || name === 'answer'
      });
      received = true;
      if (name === 'send') setSubmissionPending(sendKey, ['starting', 'sending'].includes(result.work.stage));
      if (name === 'answer') setAnswerPending(body.question, result.acceptance === 'acceptance_unknown');
      if (name === 'answer' && mounted.current && version === epoch.current)
        result = await apiFetch(address);
      if (!mounted.current || version !== epoch.current) return;
      setPollError('');
      if (name === 'preview') {
        if (result.work) setLive({ work: result.work });
        setPreview(result);
      } else {
        setLive(result);
        setPreview(null);
        setConfirmed(false);
      }
    } catch (err) {
      if (!received && (isTransport(err) || err.name === 'AbortError')) {
        if (name === 'send') setSubmissionPending(sendKey, true);
        if (name === 'answer') setAnswerPending(body.question, true);
      }
      if (mounted.current && version === epoch.current) {
        const code = errorCode(err);
        if (code === 'settings_confirmation_required' || code === 'approval_stale') {
          setPreview(null);
          setConfirmed(false);
        }
        setError(describe(err));
        if ((code === 'approval_stale' || code === 'approval_required') && name === 'send') {
          if (code === 'approval_required') setReviewRequired(true);
          setSubmissionPending(sendKey, false);
          try {
            const latest = await apiFetch(address, { signal: controller.signal });
            if (latest.work && mounted.current && version === epoch.current) setLive(latest);
          } catch { /* The card list will refresh independently. */ }
        }
        if (name === 'resolve') return err.data?.local_confirmation_required === true;
      }
    } finally {
      submissionController.current = null;
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  const canSend = ['proposed', 'ready', 'starting', 'sending'].includes(row.stage);
  const needsReview = reviewRequired && !row.approval_recorded;
  const uncertain = ['outcome_unknown', 'outcome_resolved'].includes(row.outcome);
  const status = uncertain ? workLabel(row.outcome) : stageLabel[row.stage] || row.stage;
  const questions = row.stage === 'delivered' ? live?.questions || [] : [];
  const notice = error || (pollable && pollError);
  return html`<article class="session-hub-proposal manager-work-card">
    <section aria-label="전송 승인 검토">
      <strong>${row.machine} / ${row.project}</strong><span> · ${providerName(row.provider)} · ${status}</span>
      <div class="manager-work-target" role="group" aria-label="세션 식별 정보">
        <code>${row.directory}</code>
        ${row.session
          ? html`<div>세션 <code>${row.session}</code> · 실행 ID <code>${row.incarnation_id}</code></div>`
          : html`<div>새 세션</div>`}
      </div>
      ${row.assistant_authored && html`<h3>사용자의 원래 요청</h3>
        <blockquote><p>${row.original_request ?? '원래 요청을 불러올 수 없습니다.'}</p></blockquote>`}
      <h3>${row.assistant_authored ? '비서가 작성한 지시' : '지시'}</h3>
      <p>${row.instruction}</p>
      ${row.outcome && !uncertain && html`<small>${workLabel(row.outcome)}</small>`}
      ${row.summary && html`<p>${row.summary}</p>`} ${notice && html`<p role="status">${notice}</p>`}
      <footer>
        ${row.session && html`<button class="ghost" onClick=${() => onOpen({ thread, work: row, readOnly })}>세션 열기</button>`}
        ${canSend && !readOnly && row.approval &&
          html`<button class="primary" disabled=${busy}
            onClick=${() => act('send', needsReview ? { approval: row.approval, approve: true } : { approval: row.approval })}>
            ${!needsReview && ['starting', 'sending'].includes(row.stage) ? '같은 요청 다시 확인'
              : row.approval_recorded ? '승인한 지시 전송' : '승인하고 전송'}
          </button>`}
        ${canPreview && !row.approval && !readOnly &&
          html`<button class="ghost" disabled=${busy} onClick=${() => act('preview')}>새 세션 설정 확인</button>`}
        ${row.provider === 'codex' && row.outcome === 'outcome_unknown' &&
          html`<${ResolveTurnButton} remote=${row.node !== 'local'} disabled=${busy}
            onResolve=${(body) => act('resolve', body)} />`}
      </footer>
      ${preview && canPreview && !readOnly &&
        html`<${StartPreview} preview=${preview} confirmed=${confirmed} setConfirmed=${setConfirmed} busy=${busy}
          onStart=${() => {
            if (confirmed && preview.settings.ok && preview.confirmation)
              void act('send', { approval: preview.confirmation });
          }} />`}
    </section>
    ${questions.length > 0 && html`<section>
    <h3>${OWNED_COPY.approvals}</h3>
    ${questions.map(
      (q) =>
        html`<section key=${q.id}>
          <strong>${q.tool}</strong>
          ${
            q.truncated
              ? html`<p>도구 입력이 길어 이 화면에서 전체 내용을 확인할 수 없습니다.</p>`
              : q.tool === 'AskUserQuestion'
                ? html`<${OwnedQuestion}
                    input=${parseOwnedJson(q.input)}
                    disabled=${readOnly || busy}
                    onAnswer=${(answer) => act('answer', { question: q.id, answer })}
                  />`
                : html`<pre>${q.input}</pre>
                    ${['allow', 'deny'].map(
                      (v) =>
                        html`<button
                          class="ghost"
                          disabled=${busy || readOnly}
                          onClick=${() => act('answer', { question: q.id, behavior: v })}
                        >
                          ${ownedLabel(v)}
                        </button>`
                    )}`
          }
        </section>`
    )}</section>`}
  </article>`;
}

export function ManagerWorkCards({ thread, readOnly, onOpen, version }) {
  const [rows, setRows] = useState([]),
    [error, setError] = useState('');
  useEffect(() => {
    let stopped = false,
      timer;
    async function refresh() {
      try {
        const data = await apiFetch(base(thread));
        if (!stopped) {
          setRows(data.work);
          setError('');
        }
      } catch (err) {
        if (!stopped) setError(describe(err));
      }
      if (!stopped && !readOnly) timer = setTimeout(refresh, 8000);
    }
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [thread, readOnly, version]);
  return html`<div role="group" aria-label="이 대화에서 맡긴 작업">
    ${error && html`<p role="status">${error}</p>`}
    ${rows.map((row) => html`<${WorkCard} key=${row.id} work=${row} thread=${thread} readOnly=${readOnly} onOpen=${onOpen} />`)}
  </div>`;
}

export function ManagerInventory({ context, onOpen, onPrepare }) {
  const [open, setOpen] = useState(false),
    [projects, setProjects] = useState([]),
    [chosen, setChosen] = useState(null);
  const [filter, setFilter] = useState('');
  const [data, setData] = useState(null),
    [error, setError] = useState(''),
    [reload, setReload] = useState(0);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setError('');
    setData(null);
    const endpoint = chosen
      ? '/api/session-hub/work/projects/' +
        encodeURIComponent(chosen.project) +
        '/sessions' +
        (filter ? '?provider=' + filter : '')
      : '/api/session-hub/work/projects';
    apiFetch(endpoint)
      .then((result) => {
        if (live) {
          if (chosen) setData(result);
          else setProjects(result.projects);
        }
      })
      .catch((err) => {
        if (live) setError(describe(err));
      });
    return () => {
      live = false;
    };
  }, [open, chosen, reload, filter]);
  const providers = chosen?.providers || ['claude', 'codex'];
  function select(s) {
    const work = {
      id: s.session,
      provider: s.provider,
      node: chosen.node,
      machine: chosen.machine,
      project: chosen.name,
      directory: chosen.directory,
      session: s.session,
    };
    onOpen({
      ...context,
      work,
      projectId: chosen.project,
      binding: data.binding,
      incarnation: s.incarnation,
    });
  }
  return html`<section class="manager-work-inventory">
    <button
      type="button"
      class="ghost session-hub-group-title"
      aria-expanded=${open}
      onClick=${() => setOpen(!open)}
    >
      관리 세션 ${open ? '▾' : '▸'}
    </button>
    ${
      open &&
      html`<div>
        ${projects.map(
          (p) =>
            html`<button
              key=${p.project}
              class="ghost session-hub-nav"
              type="button"
              aria-pressed=${chosen?.project === p.project}
              onClick=${() => {
                setData(null);
                setFilter('');
                setChosen(chosen?.project === p.project ? null : p);
              }}
            >
              ${p.machine} / ${p.name}${p.cordoned && ' · 중지됨'}<small>${p.directory}</small>
            </button>`
        )}
        ${
          chosen &&
          html`<label>CLI
            <select
              value=${filter}
              onChange=${(e) => {
                setData(null);
                setFilter(e.target.value);
              }}
            >
              <option value="">전체</option>
              ${providers.map((p) => html`<option key=${p} value=${p}>${providerName(p)}</option>`)}
            </select></label>`
        }
        ${chosen && !context.readOnly && onPrepare && providers.filter((p) => !filter || filter === p).map((p) =>
          html`<button key=${p} type="button" class="ghost" disabled=${chosen.cordoned} onClick=${() => onPrepare(chosen, p)}>
            ${providerName(p)}로 새 작업</button>`)}
        ${data?.unavailable?.includes('claude') && html`<p role="status">Claude 세션 호스트 연결을 확인할 수 없습니다.</p>`}
        ${data && !data.sessions.length && html`<p>이 폴더의 관리 세션 기록이 없습니다.</p>`}
        ${data?.sessions.map(
          (s) =>
            html`<button
              class="ghost session-hub-nav"
              type="button"
              key=${s.session}
              onClick=${() => select(s)}
            >
              ${providerName(s.provider)} · ${s.title === 'Codex' ? '세션' : s.title} ·
              ${s.session.slice(0, 8)} ·
              ${s.state === 'alive' ? '이어가기' : s.state === 'busy' ? '작업 중' : '기록 보기'}${s.recent && html`<small>${s.recent}</small>`}
            </button>`
        )}
        ${error && html`<p role="status">${error}</p>`}
        <button class="ghost" type="button" onClick=${() => setReload((v) => v + 1)}>목록 새로고침</button>
      </div>`
    }
  </section>`;
}
function conversationRecords(data, older, fullText) {
  const prompts = (data?.prompts || []).map((prompt) => ({
    key: prompt.id == null ? undefined : 'prompt:' + prompt.id,
    at: prompt.at,
    role: 'user',
    text: parseOwnedJson(prompt.text) || prompt.text,
    state: prompt.state,
    messageUuid: prompt.message_uuid,
  })).sort((a, b) => a.at - b.at);
  const records = [...prompts];
  const events = [...older, ...(data?.events || [])];
  events.sort((a, b) => a.seq == null || b.seq == null ? a.created_at - b.created_at : a.seq - b.seq);
  const messages = events.map((event) => {
    const full = fullText[event.seq];
    const displayed = event.truncated ? (full?.expanded ? full.text : undefined) : event.preview;
    const msg = parseOwnedJson(displayed)?.message;
    return { event, full, msg, started: msg?.type === 'command_lifecycle' && msg.state === 'started' };
  });
  const seenStarts = new Set(messages.filter((message) => message.started).map(({ msg }) => msg.command_uuid));
  const turnStarts = prompts.filter((prompt) =>
    ['provider_observed', 'completed'].includes(prompt.state) && !seenStarts.has(prompt.messageUuid));
  let lastAssistant, promptIndex = 0;
  for (const { event, full, msg, started } of messages) {
    while (promptIndex < turnStarts.length && turnStarts[promptIndex].at <= event.created_at) {
      lastAssistant = undefined;
      promptIndex++;
    }
    const record = {
      key: event.seq == null ? undefined : 'event:' + event.seq,
      at: event.created_at,
      role: event.role || 'assistant',
      ...(event.truncated ? { seq: event.seq, full } : {}),
    };
    if (event.provider === 'codex') {
      records.push({ ...record, text: event.text });
      continue;
    }
    if (event.truncated && !full?.expanded) {
      records.push({ ...record, text: collapsedEventText });
      continue;
    }
    const content = msg?.message?.content;
    if (started || (msg?.type === 'user' && !msg.parent_tool_use_id &&
        (typeof content === 'string' || content?.some?.((block) => block.type === 'text'))))
      lastAssistant = undefined;
    const assistant = msg?.type === 'assistant' && Array.isArray(content)
      ? content.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
      : '';
    if (msg?.type === 'result') {
      const duplicate = msg.result === lastAssistant;
      lastAssistant = undefined;
      if (duplicate) {
        if (event.truncated) records.push({ ...record, text: '앞선 답변과 같은 결과입니다.' });
        continue;
      }
    }
    const text = assistant || (msg?.type === 'result' ? msg.result : '');
    const structured = full?.text !== undefined &&
      (!text || (Array.isArray(content) && content.some((block) => block.type !== 'text')));
    if (event.truncated) records.push({ ...record, text: text || '긴 세션 기록', structured });
    else if (text) records.push({ ...record, text });
    if (assistant) lastAssistant = assistant;
  }
  return records.filter((record) => typeof record.text === 'string' && record.text)
    .sort((a, b) => a.at - b.at);
}

export function ManagerWorkDetail({ selection }) {
  const { thread, work, readOnly, projectId, binding, incarnation } = selection;
  const pendingKey = 'palantir.manager-work.followup:' +
    JSON.stringify([thread, projectId ?? work.project_id, work.session, incarnation ?? work.incarnation_id]);
  const [restored] = useState(() => readPendingFollowup(pendingKey));
  const address = projectId
    ? '/api/session-hub/work/projects/' +
      encodeURIComponent(projectId) +
      '/sessions/' +
      encodeURIComponent(work.session)
    : url(thread, work.id);
  function endpoint(op, before) {
    const query = new URLSearchParams();
    if (projectId) {
      query.set('binding', binding);
      query.set('incarnation', incarnation);
    }
    if (before) query.set('before', before);
    return address + '/' + op + (query.size ? '?' + query : '');
  }
  const [data, setData] = useState(null),
    [error, setError] = useState(() => restored?.failed ? workLabel(restored.outcome) : ''),
    [pollError, setPollError] = useState(''),
    [text, setText] = useState(restored?.instruction || ''),
    [busy, setBusy] = useState(false),
    [checking, setChecking] = useState(!!restored && !restored.failed),
    [reviewRequired, setReviewRequired] = useState(restored?.outcome === 'approval_required');
  const [page, setPage] = useState(undefined),
    [older, setOlder] = useState([]),
    [reload, setReload] = useState(0),
    [fullText, setFullText] = useState({});
  const retry = useRef(restored?.failed && !reviewRequired ? null : restored),
    lock = useRef(false),
    submissionController = useRef(null),
    readEpoch = useRef(0),
    pendingEvents = useRef(new Set()),
    mounted = useRef(true);
  const bytes = new TextEncoder().encode(text).length;
  const overLimit = bytes > instructionLimit;
  const canSend = !readOnly && (data?.can_send || checking);
  const showComposer = !readOnly && (canSend || text.length > 0);
  const canResolve = !page && projectId && data?.resolvable_turn != null;
  useEffect(() => {
    mounted.current = true;
    if (restored && !restored.failed) setSubmissionPending('work:followup:' + restored.request_id, true);
    return () => {
      mounted.current = false;
      submissionController.current?.abort();
    };
  }, []);
  useEffect(() => {
    let closed = false,
      timer;
    const backoff = pollBackoff();
    const version = readEpoch.current;
    async function read() {
      let failure;
      try {
        const result = await apiFetch(endpoint('conversation', page));
        if (!closed && version === readEpoch.current) {
          setData(result);
          setPollError('');
        }
      } catch (err) {
        if (!closed && version === readEpoch.current) {
          failure = err;
          setPollError(describe(err));
        }
      }
      if (!closed && !page && version === readEpoch.current) timer = setTimeout(read, backoff(failure));
    }
    void read();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [address, binding, incarnation, page, reload]);
  function refresh() {
    readEpoch.current++;
    setReload((value) => value + 1);
  }
  function latest() {
    setOlder([]);
    setPage(undefined);
    refresh();
  }
  async function send(e) {
    e.preventDefault();
    if (!canSend || lock.current || !text.trim() || overLimit) return;
    lock.current = true;
    setBusy(true);
    setError('');
    const request = retry.current ?? { instruction: text, request_id: createClientMessageKey() };
    const { instruction, request_id } = request;
    const target = request.target ?? work.followup_target;
    const approve = reviewRequired || request.approve === true ? true : undefined;
    retry.current = { instruction, request_id, target, approve };
    setReviewRequired(false);
    const attempt = { ...retry.current, attempt_token: createClientMessageKey() };
    const submission = 'work:followup:' + request_id;
    const controller = new AbortController();
    submissionController.current = controller;
    setSubmissionPending(submission, true);
    savePendingFollowup(pendingKey, attempt);
    try {
      const { work: receipt } = await post(endpoint('followup'), { instruction, request_id, thread, target, approve }, {
        restartRetrySignal: controller.signal, restartRetry: true
      });
      const settled = ['failed', 'delivered', 'finished'].includes(receipt.stage);
      if (settled) {
        const failedOutcome = receipt.stage === 'failed' && !mounted.current ? (receipt.outcome ?? null) : undefined;
        settlePendingFollowup(pendingKey, attempt, failedOutcome);
      }
      if (!mounted.current) return;
      if (receipt.stage === 'failed') {
        retry.current = null;
        setChecking(false);
        setError(workLabel(receipt.outcome));
        refresh();
      } else if (receipt.stage === 'delivered' || receipt.stage === 'finished') {
        retry.current = null;
        setChecking(false);
        setText('');
        latest();
      } else {
        setChecking(true);
        refresh();
      }
    } catch (err) {
      // A rejection of a retry may have happened before lookup of the original request.
      const code = errorCode(err);
      const approvalRequired = code === 'approval_required';
      const rejected = approvalRequired || code === 'approval_stale' || (!checking && err.status >= 400 && err.status < 500 &&
        typeof err.data?.error === 'string' && !isTransport(err));
      if (rejected) {
        settlePendingFollowup(pendingKey, attempt, approvalRequired || !mounted.current ? code : undefined);
      }
      if (!mounted.current) return;
      if (rejected) {
        if (!approvalRequired) retry.current = null;
        setReviewRequired(approvalRequired);
        setChecking(false);
      } else setChecking(true);
      setError(describe(err));
    } finally {
      submissionController.current = null;
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function resolve(body) {
    if (!canResolve || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await post(endpoint('resolve'), { ...body, seq: data.resolvable_turn });
      if (mounted.current) {
        setData((value) => ({ ...value, resolvable_turn: null }));
        refresh();
      }
    } catch (err) {
      if (mounted.current) {
        setError(describe(err));
        return err.data?.local_confirmation_required === true;
      }
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function openEvent(seq) {
    if (fullText[seq]?.text !== undefined) {
      setFullText((state) => ({ ...state, [seq]: { ...state[seq], expanded: !state[seq].expanded } }));
      return;
    }
    if (pendingEvents.current.has(seq)) return;
    pendingEvents.current.add(seq);
    const save = (value) => {
      if (mounted.current) setFullText((state) => ({ ...state, [seq]: value }));
    };
    save({ loading: true });
    try {
      const result = await apiFetch(endpoint('conversation/events/' + seq));
      save({ text: result.text, expanded: true });
    } catch (err) {
      save({ error: describe(err) });
    } finally {
      pendingEvents.current.delete(seq);
    }
  }
  const records = conversationRecords(data, older, fullText);
  return html`<section class="owned-view manager-work-detail">
    <h2>${work.machine} / ${work.project} · ${providerName(work.provider)}</h2>
    <code>${work.directory}</code>
    <p>${work.session}</p>
    ${work.provider !== 'codex' && work.node === 'local' && html`<a href=${'#owned/' + encodeURIComponent(work.session)}>내 세션에서 열기</a>`}
    ${page && html`<p>실시간 업데이트가 일시 중지되었습니다.</p>
      <button class="ghost" disabled=${busy} onClick=${() => { setData(null); latest(); }}>최신으로</button>`}
    ${data?.before && html`<button
      class="ghost"
      disabled=${busy}
      onClick=${() => {
        readEpoch.current++;
        setOlder([...older, ...data.events]);
        setPage(data.before);
        setData(null);
      }}
    >이전 기록</button>`}
    ${records.map((r) => html`<div key=${r.key} class="owned-message">
      <small>${r.role === 'user' ? '사용자' : providerName(work.provider)}</small>
      ${r.seq != null && html`<button type="button" class="ghost" aria-disabled=${!!r.full?.loading}
        aria-expanded=${!!r.full?.expanded}
        onClick=${() => openEvent(r.seq)}>${r.full?.loading ? OWNED_COPY.loading : r.full?.expanded ? '전문 닫기' : '전문 보기'}</button>`}
      ${r.structured && r.full.expanded
        ? html`<pre class="manager-work-event-text" tabindex="0">${r.full.text}</pre>`
        : html`<p>${r.seq != null && !r.full?.expanded ? collapsedEventText : r.text}</p>`}
      ${r.full?.error && html`<p role="status">${r.full.error}</p>`}
    </div>`)}
    ${data?.resolvable_turn != null && html`<div><p>결과 불명</p>
      ${canResolve && html`<${ResolveTurnButton} key=${data.resolvable_turn} remote=${work.node !== 'local'}
        disabled=${busy} onResolve=${resolve} />`}
    </div>`}
    ${data?.send_reason && html`<p>${workLabel(data.send_reason)}</p>`}
    ${checking && html`<p role="status">${checkingReceipt}</p>`}
    ${(error || pollError) && html`<p role="status">${error || pollError}</p>`}
    ${showComposer && html`<form class="session-hub-input" onSubmit=${send}>
      <textarea
        aria-label="선택한 세션에 보낼 지시"
        aria-describedby="manager-work-instruction-bytes"
        aria-invalid=${overLimit ? 'true' : undefined}
        value=${text}
        disabled=${busy}
        readOnly=${checking}
        onInput=${(e) => {
          if (checking) return;
          if (reviewRequired) retry.current = null;
          setText(e.target.value);
        }}
      />
      <small id="manager-work-instruction-bytes">${bytes} / ${instructionLimit}바이트</small>
      <button class="primary" disabled=${!canSend || busy || !text.trim() || overLimit}>
        ${checking ? '같은 요청 다시 확인' : reviewRequired ? '승인하고 전송' : '세션에 전달'}
      </button>
    </form>`}
  </section>`;
}
