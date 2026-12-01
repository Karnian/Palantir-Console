import { useEffect } from '../../vendor/hooks.module.js';
import { h, Fragment } from '../../vendor/preact.module.js';
import htm from '../../vendor/htm.module.js';
import { useSnapshotRefresh } from '../lib/hooks/useSnapshotRefresh.js';
import { SnapshotTime } from './SessionSnapshotParts.js';
const html = htm.bind(h);

export function SnapshotRefreshControls({ load, now, loading, reload, onStatus, selectedNode, selectedMachine, compact = true }) {
  const refresh = useSnapshotRefresh({ onComplete: reload });
  useEffect(() => { onStatus?.(refresh.status); }, [onStatus, refresh.status]);
  const times = load.entries.filter(entry => entry.machine_id).map(entry =>
    load.snapshots.find(item => item.machine.id === entry.machine_id)?.generated_at || entry.generated_at);
  const oldest = times.filter(value => Number.isFinite(Date.parse(value)))
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const scoped = !!(selectedNode || selectedMachine);
  const selectedTarget = scoped && refresh.status?.targets.find(t =>
    selectedNode ? t.node_id === selectedNode : t.machine_id === selectedMachine);
  const selectedError = selectedTarget?.invalid || selectedTarget?.last_result?.code;
  const fallback = selectedTarget?.node_id && selectedTarget.machine_id &&
    (selectedError === 'invalid_node_prefix' || selectedError === 'invalid_connection') &&
    refresh.status.targets.find(t => !t.node_id && !t.invalid && t.machine_id === selectedTarget.machine_id);
  const target = fallback || selectedTarget;
  const inactive = scoped && refresh.status?.inactive_devices?.some(device =>
    (selectedNode && device.node_id === selectedNode) ||
    (selectedMachine && (device.machine_id === selectedMachine || 'fleet/' + device.node_id === selectedMachine)));
  const refreshAll = scoped && refresh.status && !target && !inactive;
  const actionLabel = inactive ? '이 기기는 수집 대상이 아님' : refreshAll ? '전체 스냅샷 새로 만들기' : '새로 만들기';
  const title = inactive || refreshAll ? actionLabel
    : target ? (target.display_name || target.name) + ' 스냅샷 새로 만들기' : '스냅샷 새로 만들기';
  const disabled = inactive || refresh.busy || refresh.status?.enabled === false || (scoped && !refresh.status);
  const label = refresh.busy ? '수집 중…' : actionLabel;
  const icon = refresh.busy ? '⋯' : '⟳';
  return html`<${Fragment}>
      <div class="session-hub-snapshot-line">
        <span>스냅샷 <${SnapshotTime} value=${oldest} now=${now} relativeOnly=${true} /></span>
        <button class=${compact ? 'ghost session-hub-icon' : 'ghost'} type="button" aria-label=${actionLabel}
          title=${title}
          disabled=${disabled}
          onClick=${disabled ? undefined : () => refresh.refresh(target ? [target.name] : undefined)}>${compact ? icon : label}</button>
        <details class="session-hub-snapshot-details">
          <summary aria-label="스냅샷 상세">상세</summary>
          <div class="session-hub-snapshot-info">
            ${load.entries.filter(entry => entry.machine_id).map(entry => html`<p key=${entry.machine_id}>
              <${SnapshotTime} value=${load.snapshots.find(item => item.machine.id === entry.machine_id)?.generated_at
                || entry.generated_at} now=${now} label=${entry.machine_label} snapshot=${true} /></p>`)}
            ${refresh.status?.targets.map(target => html`<p role="status" key=${target.name}>
              ${target.display_name || target.name} · ${target.running ? '수집 중' : target.last_result?.code === 'ok' ? '수집 완료'
                : target.last_result?.code === 'machine_conflict' ? '다른 수집 대상과 기기 ID 중복'
                : target.last_result?.code === 'machine_unlinked' ? "기존 스냅샷이 이 기기에 연결되지 않음 — 기기 화면에서 '기존 스냅샷 연결'"
                : target.last_result?.code === 'machine_mismatch' ? '등록한 기기 ID가 바뀜'
                : target.invalid === 'invalid_connection' || target.last_result?.code === 'invalid_connection' ? 'SSH 연결 설정 확인'
                : target.invalid === 'invalid_node_prefix' || target.last_result?.code === 'invalid_node_prefix' ? 'Node 경로 접두사 설정 확인'
                : target.last_result ? '수집 실패' : '수집 전'}</p>`)}
            <button class="ghost" type="button" disabled=${loading} onClick=${reload}>스냅샷 새로고침</button>
          </div>
        </details>
      </div>
      ${refresh.error && html`<p role="alert">수집 상태를 읽지 못했습니다.</p>`}
    </${Fragment}>`;
}
