import { h } from '../../vendor/preact.module.js';
import { useEffect, useRef, useState } from '../../vendor/hooks.module.js';
import htm from '../../vendor/htm.module.js';
import { apiFetch } from '../lib/api.js';
import { createClientMessageKey } from '../lib/clientMessageKey.js';
import { OwnedQuestion } from './owned/OwnedQuestion.js';
import { ownedLabel, parseOwnedJson } from './owned/format.js';

const html = htm.bind(h);
const base = (thread) => '/api/session-hub/work/threads/' + encodeURIComponent(thread);
const url = (thread, id) => base(thread) + '/' + encodeURIComponent(id);
const post = (address, body) => apiFetch(address, { method: 'POST', body: JSON.stringify(body) });
const stageLabel = {
  proposed: '전달 전',
  starting: '시작 접수 확인 중',
  ready: '새 세션 준비됨',
  sending: '전달 확인 중',
  delivered: '접수됨',
  finished: '처리 종료',
  failed: '실패',
};
const errorLabel = {
  project_binding_changed: '프로젝트의 기기 또는 경로가 바뀌었습니다.',
  target_changed: '세션 실행이 바뀌었습니다.',
  settings_confirmation_required: '프로젝트 설정을 다시 확인해 주세요.',
  node_offline: '기기가 오프라인입니다.',
  request_conflict: '이 요청은 다른 지시로 이미 접수됐습니다.',
  node_cordoned: '이 기기는 새 작업을 받지 않습니다.',
  question_changed: '이 질문은 이미 처리됐거나 바뀌었습니다.',
  thread_not_active: '현재 대화에서만 전달할 수 있습니다.',
};
function describe(err) {
  return errorLabel[err.data?.error] || '기기에서 상태를 확인하지 못했습니다. 연결 후 다시 확인하세요.';
}

function WorkCard({ thread, work, readOnly, onOpen }) {
  const [live, setLive] = useState(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [preview, setPreview] = useState(null);
  const pending = useRef(false),
    mounted = useRef(true),
    epoch = useRef(0);
  const address = url(thread, work.id),
    row = live?.work || work;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      epoch.current++;
    };
  }, []);
  useEffect(() => {
    if (!['starting', 'sending', 'delivered'].includes(row.stage) && row.outcome !== 'outcome_unknown')
      return;
    let closed = false,
      timer;
    const refresh = async () => {
      const version = epoch.current;
      try {
        if (!pending.current) {
          const next = await apiFetch(address);
          if (!closed && version === epoch.current) {
            setLive(next);
            setError('');
          }
        }
      } catch (err) {
        if (!closed && version === epoch.current) setError(describe(err));
      }
      if (!closed) timer = setTimeout(refresh, 5000);
    };
    void refresh();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [address, row.stage, row.outcome]);
  async function act(name, body = {}) {
    if (pending.current || readOnly) return;
    pending.current = true;
    epoch.current++;
    setBusy(true);
    setError('');
    try {
      const result = await post(address + '/' + name, body);
      if (!mounted.current) return;
      if (name === 'preview') setPreview(result);
      else if (name === 'answer') setLive(await apiFetch(address));
      else {
        setLive(result);
        setPreview(null);
      }
    } catch (err) {
      if (mounted.current) setError(describe(err));
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  const canSend = ['proposed', 'ready', 'starting', 'sending'].includes(row.stage);
  return html`<article class="session-hub-proposal manager-work-card">
    <strong>${row.machine} / ${row.project}</strong><span> · ${stageLabel[row.stage] || row.stage}</span>
    <div class="manager-work-target">
      <code>${row.directory}</code>${row.session && html`<span> · 세션 ${row.session.slice(0, 8)}</span>`}
    </div>
    <p>${row.instruction}</p>
    ${row.outcome && html`<small>${ownedLabel(row.outcome)}</small>`}
    ${row.summary && html`<p>${row.summary}</p>`} ${error && html`<p role="status">${error}</p>`}
    <footer>
      ${row.session && html`<button class="ghost" onClick=${() => onOpen({ thread, work: row, readOnly })}>세션 열기</button>`}
      ${
        canSend &&
        !readOnly &&
        (row.session
          ? html`<button class="ghost" disabled=${busy} onClick=${() => act('send')}>
              ${row.stage === 'sending' ? '같은 요청 다시 확인' : '이 세션에 전달'}
            </button>`
          : html`<button class="ghost" disabled=${busy} onClick=${() => act('preview')}>
              새 세션 설정 확인
            </button>`)
      }
    </footer>
    ${
      preview &&
      html`<div>
        <pre>${JSON.stringify(preview.settings, null, 2)}</pre>
        ${
          preview.confirmation &&
          html`<button
            class="primary"
            disabled=${busy || readOnly}
            onClick=${() => act('send', { confirmation: preview.confirmation })}
          >
            설정 확인 후 시작
          </button>`
        }
      </div>`
    }
    ${(live?.questions || []).map(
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
                          ${v === 'allow' ? '허용' : '거절'}
                        </button>`
                    )}`
          }
        </section>`
    )}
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
  return html`<div aria-label="이 대화에서 맡긴 작업">
    ${error && html`<p role="status">${error}</p>`}
    ${rows.map((row) => html`<${WorkCard} key=${row.id} work=${row} thread=${thread} readOnly=${readOnly} onOpen=${onOpen} />`)}
  </div>`;
}

export function ManagerInventory({ context, onOpen }) {
  const [open, setOpen] = useState(false),
    [projects, setProjects] = useState([]),
    [chosen, setChosen] = useState(null);
  const [data, setData] = useState(null),
    [error, setError] = useState(''),
    [reload, setReload] = useState(0);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setError('');
    setData(null);
    const endpoint = chosen
      ? '/api/session-hub/work/projects/' + encodeURIComponent(chosen.project) + '/sessions'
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
  }, [open, chosen, reload]);
  function select(s) {
    const work = {
      id: s.session,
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
                setChosen(chosen?.project === p.project ? null : p);
              }}
            >
              ${p.machine} / ${p.name}<small>${p.directory}</small>
            </button>`
        )}
        ${data && !data.sessions.length && html`<p>이 폴더에 열린 관리 세션이 없습니다.</p>`}
        ${data?.sessions.map(
          (s) =>
            html`<button
              class="ghost session-hub-nav"
              type="button"
              key=${s.session}
              disabled=${s.state !== 'alive'}
              onClick=${() => select(s)}
            >
              ${s.title} · ${s.session.slice(0, 8)}${s.recent && html`<small>${s.recent}</small>`}
            </button>`
        )}
        ${error && html`<p role="status">${error}</p>`}
        <button class="ghost" type="button" onClick=${() => setReload((v) => v + 1)}>목록 새로고침</button>
      </div>`
    }
  </section>`;
}
function recordText(event) {
  if (event.truncated) return '긴 세션 기록 · 일부 생략';
  const msg = parseOwnedJson(event.preview)?.message;
  if (msg?.type === 'result') return msg.result;
  if (msg?.type === 'assistant')
    return msg.message?.content
      ?.filter((x) => x.type === 'text')
      .map((x) => x.text)
      .join('\n');
  return null;
}
export function ManagerWorkDetail({ selection }) {
  const { thread, work, readOnly, projectId, binding, incarnation } = selection;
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
    [error, setError] = useState(''),
    [text, setText] = useState(''),
    [busy, setBusy] = useState(false);
  const [page, setPage] = useState(undefined),
    [older, setOlder] = useState([]);
  const retry = useRef(null),
    lock = useRef(false),
    mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let closed = false,
      timer;
    async function read() {
      try {
        const result = await apiFetch(endpoint('conversation', page));
        if (!closed) {
          setData(result);
          setError('');
        }
      } catch (err) {
        if (!closed) setError(describe(err));
      }
      if (!closed && !page) timer = setTimeout(read, 5000);
    }
    void read();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [address, page]);
  async function send(e) {
    e.preventDefault();
    if (readOnly || !data?.can_send || lock.current || !text.trim()) return;
    lock.current = true;
    setBusy(true);
    if (retry.current?.instruction !== text)
      retry.current = { instruction: text, request_id: createClientMessageKey() };
    try {
      await post(endpoint('followup'), { ...retry.current, thread });
      if (!mounted.current) return;
      retry.current = null;
      setText('');
      setOlder([]);
      setPage(undefined);
      setData(await apiFetch(endpoint('conversation')));
      setError('');
    } catch (err) {
      if (mounted.current) setError(describe(err));
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  const records = [
    ...(data?.prompts || []).map((d) => ({ at: d.at, text: parseOwnedJson(d.text) || d.text })),
    ...[...older, ...(data?.events || [])].map((e) => ({ at: e.created_at, text: recordText(e) })),
  ]
    .filter((x) => typeof x.text === 'string' && x.text)
    .sort((a, b) => a.at - b.at);
  return html`<section class="owned-view manager-work-detail">
    <h2>${work.machine} / ${work.project}</h2>
    <code>${work.directory}</code>
    <p>${work.session}</p>
    ${work.node === 'local' && html`<a href=${'#owned/' + encodeURIComponent(work.session)}>내 세션에서 열기</a>`}
    ${
      data?.before &&
      html`<button
        class="ghost"
        onClick=${() => {
          setOlder([...older, ...data.events]);
          setPage(data.before);
          setData(null);
        }}
      >
        이전 기록
      </button>`
    }
    ${records.map((r) => html`<p class="owned-message">${r.text}</p>`)}
    ${error && html`<p role="status">${error}</p>`}
    ${
      !readOnly &&
      data?.can_send &&
      html`<form class="session-hub-input" onSubmit=${send}>
        <textarea
          aria-label="선택한 세션에 보낼 지시"
          value=${text}
          disabled=${busy}
          onInput=${(e) => setText(e.target.value)}
        />
        <button class="primary" disabled=${busy || !text.trim()}>세션에 전달</button>
      </form>`
    }
  </section>`;
}
