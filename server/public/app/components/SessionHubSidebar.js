import { h } from '../../vendor/preact.module.js';
import { useEffect, useMemo, useRef, useState } from '../../vendor/hooks.module.js';
import htm from '../../vendor/htm.module.js';
import { WORK_BOARD_LABELS as W } from '../lib/copy.js';
import { rankCards, sessionDisplayState, sessionDisplayStatusLabel,
  sessionHasOldTranscript } from '../lib/workBoard.js';
import { SnapshotRefreshControls } from './SnapshotRefreshControls.js';
import { Dropdown } from './Dropdown.js';
import { SnapshotTime, SessionRow, SessionCard, Coverage, useInitialTimelineScroll } from './SessionSnapshotParts.js';
const html = htm.bind(h);
const GROUP_KEY = 'session-hub-grouping';
const PALANTIR_KEY = 'session-hub-palantir';
function readPreference(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}
function writePreference(key, value) {
  try { localStorage.setItem(key, value); } catch { /* Storage may be unavailable. */ }
}
export function sessionGroups(cards, grouping, now = Date.now()) {
  const groups = new Map();
  const foldersByLabel = new Map();
  const groupKeys = ['waiting', 'working', 'working-old-record', 'ended', 'interrupted', 'unknown'];
  if (grouping === 'status') for (const key of groupKeys) groups.set(key, {
    label: key === 'working-old-record' ? '작업 중 · 30분 넘게 새 기록 없음' : W.states[key], cards: [],
  });
  for (const card of cards) {
    const state = sessionDisplayState(card);
    const statusGroup = sessionHasOldTranscript(card, now) ? 'working-old-record'
      : groupKeys.includes(state) ? state : 'unknown';
    const folder = card.repo_label || W.repoUnknown;
    const label = grouping === 'status' ? W.states[statusGroup] : `${card.machine.label} · ${folder}`;
    // A basename is only a display label. Snapshots identify a directory within its machine.
    const key = grouping === 'status' ? statusGroup
      : JSON.stringify([card.machine.id, card.cwd_id || null, card.cwd_id ? null : folder]);
    if (!groups.has(key)) {
      groups.set(key, { label, cards: [] });
      if (grouping === 'repo') foldersByLabel.set(label, (foldersByLabel.get(label) || 0) + 1);
    }
    groups.get(key).cards.push(card);
  }
  for (const group of groups.values()) {
    if (foldersByLabel.get(group.label) > 1) {
      const card = group.cards[0];
      group.label += ` · ${card.machine.id} / ${card.cwd_id || '폴더 미확인'}`;
    }
  }
  return [...groups].filter(([, group]) => group.cards.length).map(([key, group]) => ({ key, ...group,
    cards: group.cards.sort((a, b) => (Date.parse(b.last_record_at) || 0) - (Date.parse(a.last_record_at) || 0)
      || a.key.localeCompare(b.key)),
  }));
}
export function SessionHubSidebar({ data, projects = [], inventory, onAssistant, onConversation, onWork, onOpenSession,
  revisionMismatch = false, activeItem = 'assistant' }) {
  const { load, cards, loading, error, now, reload } = data;
  const [query, setQuery] = useState('');
  const [machine, setMachine] = useState('');
  const [provider, setProvider] = useState('');
  const [grouping, setGrouping] = useState(() =>
    readPreference(GROUP_KEY, 'status') === 'repo' ? 'repo' : 'status');
  const [palantir, setPalantir] = useState(() => readPreference(PALANTIR_KEY, 'closed') !== 'closed');
  const [refreshStatus, setRefreshStatus] = useState(null);
  const devices = [...(refreshStatus?.targets || []).filter(t => t.node_id), ...(refreshStatus?.inactive_devices || [])];
  const selected = devices.find(t => 'fleet/' + t.node_id === machine || (machine && t.machine_id === machine));
  const selectedId = selected?.machine_id || machine;
  const results = useMemo(() => rankCards(cards, query, selectedId, provider), [cards, query, selectedId, provider]);
  const groups = useMemo(() => sessionGroups(results, grouping, now), [results, grouping, now]);
  const machines = [
    ...devices.map(t => ({ value: 'fleet/' + t.node_id, label: t.display_name || t.node_id })),
    ...load.entries.filter(e => e.machine_id && !devices.some(t => t.machine_id === e.machine_id))
      .map(e => ({ value: e.machine_id, label: e.machine_label || e.machine_id })),
  ];
  const counts = new Map();
  for (const item of machines) counts.set(item.label, (counts.get(item.label) || 0) + 1);
  for (const item of machines) {
    if (counts.get(item.label) > 1) item.label += ' · ' + item.value.replace(/^fleet\//, '');
  }
  useEffect(() => {
    if (selected && machine === selected.machine_id) setMachine('fleet/' + selected.node_id);
    else if (refreshStatus && machine.startsWith('fleet/') && !selected) setMachine('');
  }, [refreshStatus, machine, selected]);
  const emptyMessage = selected?.reason === 'local_alias' ? '이 로컬 별칭의 기록은 현재 기기에서 볼 수 있습니다.'
    : selected?.reason === 'execution_disabled' ? '이 기기에서는 기록 수집기를 실행할 수 없습니다.'
    : selected && !selected.machine_id ? (selected.running ? '이 기기의 세션 기록을 수집하고 있습니다.'
      : selected.last_result ? '수집 상태는 스냅샷 상세에서 확인하세요.'
      : '이 기기의 첫 수집 전입니다. 새로 만들기로 기록을 가져올 수 있습니다.')
    : cards.length ? W.noResults : W.empty;
  return html`<aside class="session-hub-sidebar all-sessions-panel" aria-label="세션 목록">
    <header class="session-hub-sidebar-header">
      <input id="hub-query" class="work-search" type="search" value=${query} placeholder="세션 검색"
        aria-label="세션 검색" onInput=${event => setQuery(event.target.value)} />
      <div class="session-hub-filters">
        <div class="board-filter"><${Dropdown} ariaLabel="묶음 선택" value=${grouping}
          options=${[{ value: 'status', label: '상태별' }, { value: 'repo', label: '기기·프로젝트 폴더' }]}
          onChange=${value => { setGrouping(value); writePreference(GROUP_KEY, value); }} /></div>
        <div class="board-filter"><${Dropdown} ariaLabel="머신" value=${machine} onChange=${setMachine}
          options=${[{ value: '', label: '머신' }, ...machines]} /></div>
        <div class="board-filter"><${Dropdown} ariaLabel="도구" value=${provider} onChange=${setProvider}
          options=${[{ value: '', label: '도구' }, { value: 'claude', label: 'Claude' },
            { value: 'codex', label: 'Codex' }]} /></div>
      </div>
      <${SnapshotRefreshControls} load=${load} now=${now} loading=${loading} reload=${reload} onStatus=${setRefreshStatus}
        selectedNode=${selected?.node_id} selectedMachine=${machine} />
      ${!loading && !load.rev && html`<p class="work-label" role="status">스냅샷 확인 불가
        <button class="ghost" onClick=${reload}>다시 시도</button></p>`}
      ${revisionMismatch && html`<p class="work-label" role="status">답변 뒤 갱신됨</p>`}
    </header>
    <div class="session-hub-sidebar-body">
      <button class="ghost session-hub-nav" type="button" aria-current=${activeItem === 'assistant' ? 'page' : null}
        onClick=${onAssistant}>◆ 매니저</button>
      ${inventory}
      <button class="ghost session-hub-group-title" type="button" aria-expanded=${palantir}
        onClick=${() => { setPalantir(!palantir); writePreference(PALANTIR_KEY, palantir ? 'closed' : 'open'); }}>
        실행 관리 ${palantir ? '▾' : '▸'}</button>
      <div hidden=${!palantir}>
        <button class="ghost session-hub-nav" type="button" aria-current=${activeItem === 'top' ? 'page' : null}
          onClick=${() => onConversation('top')}>Top</button>
        ${projects.filter(project => project.pm_enabled).map(project => html`
          <button key=${project.id} class="ghost session-hub-nav" type="button"
            aria-current=${activeItem === `operator:${project.id}` ? 'page' : null}
            onClick=${() => onConversation(`operator:${project.id}`)}>Operator · ${project.name}</button>`)}
      </div>
      <button class="ghost session-hub-nav" type="button" aria-current=${activeItem === 'work' ? 'page' : null}
          onClick=${onWork}>실행 현황</button>
      <h2 class="session-hub-group-title">기존 세션 기록</h2>
      <a class="ghost" href="#resources/nodes">기기 등록·관리</a>
      ${loading && html`<p role="status">${W.loading(load.done, load.total)}</p>`}
      ${error && html`<p role="alert">${W.error}</p>`}
      ${!loading && !error && !results.length && html`<p>${emptyMessage}</p>`}

      ${groups.map(group => html`<section key=${group.key} class="session-hub-group">
        <h2 class="session-hub-group-title">${group.label} <span>${group.cards.length}</span></h2>
        ${group.cards.map(card => html`<${SessionRow} key=${card.key} compact=${true}
          selected=${activeItem === card.key} card=${card}
          query=${query} now=${now} onOpen=${key => onOpenSession(key, load.rev, query)} />`)}
      </section>`)}
      <details class="session-hub-coverage"><summary>수집 범위</summary><p>각 기기의 수집 시점을 기준으로 최근 14일 내 기록을 표시합니다.</p><${Coverage} load=${load} /></details>
    </div>
  </aside>`;
}
export function SessionHubDetail({ data, selection, revisionMismatch, onAsk, onContinue }) {
  const { cards, load, now, loading } = data;
  const selectedCard = cards.find(item => item.key === selection?.key);
  const query = selection?.query || '';
  const card = selectedCard && { ...selectedCard, match: rankCards([selectedCard], query)[0]?.match };
  const header = useRef(null);
  const detail = useRef(null);
  useEffect(() => {
    header.current?.focus({ preventScroll: true });
  }, [selection?.key]);
  useInitialTimelineScroll(detail, selection?.key, selectedCard, loading, load.rev);
  const nativeId = card?.session_id;
  const native = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(nativeId) &&
    ['claude','codex'].includes(card.provider);
  const changed = revisionMismatch || (selection?.rev && load.rev && selection.rev !== load.rev);
  return html`<section ref=${detail} class="all-sessions-panel session-hub-detail" aria-label="세션 상세">
    <header class="session-hub-detail-header" ref=${header} tabindex="-1">
      ${changed && html`<p class="work-label" role="status">답변 뒤 갱신됨 · 현재 스냅샷을 표시합니다.</p>`}
      ${card && html`<div class="work-meta"><span>${card.machine.label} · ${card.provider === 'codex' ? 'Codex' : 'Claude'} · ${card.repo_label||'폴더 미확인'}</span><span>${sessionDisplayStatusLabel(card, now)}</span>
        <span>${card.status.source === 'orca' ? 'Orca'
          : card.status.source === 'transcript' ? '기록' : '근거 없음'}</span>
        <${SnapshotTime} value=${card.status.evidence_at} label="근거" now=${now} />
        ${String(card.status.reason || '').includes('conflict') && html`<span class="work-warning">상태 충돌</span>`}
        ${card.snapshotLoad?.coverage.orca.state !== 'off' && html`<span>${card.orca_link.confirmed
          ? 'Orca 연결됨' : 'Orca 연결 미확정'}</span>`}
        <button class="ghost" type="button" onClick=${() => onAsk(card.key, load.rev)}>매니저에게 묻기</button>
        ${onContinue && !changed && html`<button class="ghost" type="button" onClick=${()=>onContinue(card,load.rev)}>이 기록으로 새 작업</button>`}
        ${native && html`<details><summary>원래 기기에서 열기</summary>
          <p>${card.machine.label}의 원래 프로젝트 폴더에서 실행하세요. 열려 있는 세션과 별도로 작업하려면 대화를 분기할 수 있습니다.</p>
          <p>원래 대화 <code>${card.provider==='codex'?'codex resume':'claude --resume'} ${nativeId}</code></p>
          <p>대화 분기 <code>${card.provider==='codex'?'codex fork':'claude --fork-session --resume'} ${nativeId}</code></p>
        </details>`}
      </div>`}
    </header>
    <div class="work-body">${card ? html`<${SessionCard} key=${card.key} card=${card}
      query=${query} now=${now} timeline=${true} showStatus=${false} />`
      : html`<p>${loading ? '읽는 중' : load.rev ? '현재 스냅샷에 없는 세션' : '세션 확인 불가'}</p>`}</div>
  </section>`;
}
