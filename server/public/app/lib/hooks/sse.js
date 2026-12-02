// hooks/sse.js — SSE broker + useSSE hook.
//
// P2-8: module-level broker so multiple hooks can consume the same SSE
// stream without each opening its own EventSource. `useSSE` is still
// the singleton owner of the real connection; when it receives an
// event it calls both (a) the listeners map the caller passed in (the
// legacy per-channel callback contract) AND (b) broker.publish(), which
// fan-outs to any hook that called broker.subscribe() for this channel.
// `useConversation` uses the broker to receive `run:event` frames so it
// can drop its 2s poll down to 10s without losing responsiveness.

import { useState, useEffect, useRef } from '../../../vendor/hooks.module.js';
import { RESTART_RECONNECT_MS } from '../api.js';
import { hasPendingSubmissions, persistPendingSubmissions } from '../clientMessageKey.js';

export const sseBroker = (() => {
  const subs = new Map(); // channel -> Set<callback>
  return {
    subscribe(channel, cb) {
      if (!channel || typeof cb !== 'function') return () => {};
      let set = subs.get(channel);
      if (!set) { set = new Set(); subs.set(channel, set); }
      set.add(cb);
      return () => {
        const s = subs.get(channel);
        if (!s) return;
        s.delete(cb);
        if (s.size === 0) subs.delete(channel);
      };
    },
    publish(channel, data) {
      const s = subs.get(channel);
      if (!s || s.size === 0) return;
      // Iterate over a snapshot so a subscriber that unsubscribes
      // synchronously during dispatch (e.g. unmount side-effect) does
      // not corrupt the set mid-iteration.
      for (const cb of Array.from(s)) {
        try { cb(data); } catch { /* per-subscriber errors are isolated */ }
      }
    },
  };
})();

export function useSSE(listeners, refreshSnapshot) {
  const listenersRef = useRef(listeners);
  listenersRef.current = listeners;
  const refreshRef = useRef(refreshSnapshot);
  refreshRef.current = refreshSnapshot;
  const [connected, setConnected] = useState(false);
  // PR3a / ADD-3: cache the server_session_id across reconnects. On
  // silent EventSource auto-reconnect after a server restart, the new
  // process starts eventId at 0 and replayBuffer is empty — our Last-
  // Event-ID cursor becomes meaningless and any un-replayed transitions
  // are lost forever. Detect the change and do a full reload so the
  // client gets a consistent view.
  const serverSessionRef = useRef(null);

  useEffect(() => {
    let source;
    let reconnectTimer, reloadTimer;
    let reloadScheduled = false;
    let refreshOnOpen = false;
    const channels = [
      'task:created', 'task:updated', 'task:deleted',
      'run:created', 'run:status', 'run:completed', 'run:event',
      'manager:started', 'manager:stopped', 'run:output', 'run:result',
      'node:status',
      'operator:schedule',
      'conversation:message_status',
      'question:pending', 'question:answered',
      // v3 Phase 5: priority-alert channel (run:needs_input). Previously
      // omitted — Phase 5 App() registered a handler but the channel
      // subscription here was never added, so the tab-title pulse path
      // never fired. Regression discovered during Phase 7 live smoke.
      'run:needs_input',
      // v3 Phase 7: dispatch audit live push so Drift badge + drawer
      // refresh without waiting for the 15s reload timer.
      'dispatch_audit:recorded',
      // Memory Hub: candidate inbox + active-set lifecycle. MemoryView consumes
      // these through sseBroker and refreshes the affected view/diagnostics.
      'memory:candidate_created', 'memory:candidate_rejected',
      'memory:promoted', 'memory:evicted', 'memory:decayed',
      'master_memory:candidate_created', 'master_memory:candidate_rejected',
      'master_memory:promoted', 'master_memory:evicted', 'master_memory:decayed',
    ];
    const reloadWhenSettled = () => {
      if (reloadScheduled) return;
      reloadScheduled = true;
      const deadline = Date.now() + 120000;
      const check = () => {
        if (!hasPendingSubmissions()) location.reload();
        else if (Date.now() >= deadline) {
          persistPendingSubmissions();
          location.reload();
        } else reloadTimer = setTimeout(check, 1000);
      };
      check();
    };
    const reconnect = () => {
      source?.close();
      source = null;
      setConnected(false);
      reconnectTimer = setTimeout(connect, RESTART_RECONNECT_MS);
    };
    function connect() {
      let stream;
      try { stream = new EventSource('/api/events'); }
      catch {
        if (refreshOnOpen) reconnect();
        return;
      }
      source = stream;
      stream.onopen = () => {
        if (source !== stream) return;
        setConnected(true);
        if (refreshOnOpen) {
          refreshOnOpen = false;
          refreshRef.current?.();
        }
      };
      channels.forEach(ch => {
        stream.addEventListener(ch, event => {
          if (source !== stream) return;
          try {
            const data = JSON.parse(event.data);
            sseBroker.publish(ch, data);
            listenersRef.current[ch]?.(data);
          } catch { /* ignore parse errors */ }
        });
      });
      // Deployment control frames come from the SSE transport outside the event bus.
      stream.addEventListener('restarting', () => {
        if (source !== stream) return;
        refreshOnOpen = true;
        reconnect();
      });
      // The server's first frame identifies the boot that owns this stream.
      stream.addEventListener('server_session', event => {
        if (source !== stream) return;
        let data;
        try { data = JSON.parse(event.data); } catch { return; }
        const newId = data?.bootId || data?.server_session_id;
        if (!newId) return;
        const previous = serverSessionRef.current;
        serverSessionRef.current = newId;
        if (previous && previous !== newId) reloadWhenSettled();
      });
      stream.onerror = () => {
        if (source !== stream) return;
        setConnected(false);
        // EventSource only reconnects itself while it remains CONNECTING.
        if (refreshOnOpen && stream.readyState === EventSource.CLOSED) reconnect();
      };
    }
    connect();
    return () => {
      source?.close();
      source = null;
      clearTimeout(reconnectTimer);
      clearTimeout(reloadTimer);
      setConnected(false);
    };
  }, []);

  return { connected };
}
