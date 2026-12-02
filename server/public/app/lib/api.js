// Thin JSON API client used by every page-level data hook in app.js.
//
// Auth model (post PR1 / NEW-S1):
//   - If the server has PALANTIR_TOKEN configured, browsers authenticate via
//     an HttpOnly `palantir_token` cookie set by POST /api/auth/login. Once
//     the cookie is present, fetch() and EventSource() both carry it
//     automatically (same-origin) — the only way SSE can work under auth,
//     because EventSource cannot send custom headers.
//   - The token is obtained via the standalone /login.html page. We do NOT
//     accept a `?token=` query parameter here: Codex PR1 review flagged
//     that as a blocker because the very first document request still
//     carries the token in the URL, which leaks into reverse proxy access
//     logs and (without Referrer-Policy) potentially into Referer headers
//     to third-party font hosts. login.html uses a POST form so the token
//     never appears in any URL.
//   - CLI / tests / any non-browser consumer can still use the classic
//     `Authorization: Bearer <tok>` header — the server middleware accepts
//     either path.
//
import { setSubmissionPending } from './clientMessageKey.js';

export const RESTARTING_MESSAGE = '배포 중입니다. 잠시 뒤 같은 요청으로 다시 시도합니다';
export const RESTART_RECONNECT_MS = 1000;
const restartingNotices = new Set();
const restartingListeners = new Set();

export function isRestarting(error) {
  return error?.status === 503 && error.data?.error === 'restarting';
}

export function subscribeRestarting(listener) {
  restartingListeners.add(listener);
  listener(restartingNotices.size > 0);
  return () => restartingListeners.delete(listener);
}

function showRestarting() {
  const notice = Symbol();
  restartingNotices.add(notice);
  for (const listener of restartingListeners) listener(true);
  return () => {
    restartingNotices.delete(notice);
    for (const listener of restartingListeners) listener(restartingNotices.size > 0);
  };
}

function waitForRetry(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

function redirectToLogin() {
  // Preserve where the user was trying to go so we can deep-link them back.
  const here = location.pathname + location.search + location.hash;
  const next = encodeURIComponent(here);
  location.replace(`/login.html?next=${next}`);
}

export async function apiFetch(url, opts = {}) {
  // Only callers with a stable, server-enforced request key opt in. The
  // serialized body and all other fetch options are reused for each attempt.
  const { restartRetry, trackSubmission = true, ...fetchOptions } = opts;
  const method = (opts.method || 'GET').toUpperCase();
  const submission = trackSubmission && !['GET', 'HEAD', 'OPTIONS'].includes(method) ? Symbol() : null;
  if (submission) setSubmissionPending(submission, true);
  const retryController = restartRetry ? new AbortController() : null;
  const parentSignal = opts.signal;
  const abort = () => retryController.abort(parentSignal?.reason);
  const budget = restartRetry?.budget ?? { waited: 0, delay: 1000 };
  let hideNotice;
  if (retryController) {
    if (parentSignal?.aborted) abort();
    else parentSignal?.addEventListener('abort', abort, { once: true });
    window.addEventListener('hashchange', abort);
    window.addEventListener('pagehide', abort);
    fetchOptions.signal = retryController.signal;
  }
  const signal = fetchOptions.signal;
  try {
    const waitRemaining = (budget.retryAt ?? 0) - Date.now();
    if (waitRemaining > 0 && retryController) {
      signal.throwIfAborted();
      hideNotice = showRestarting();
      await waitForRetry(waitRemaining, signal);
    }
    if (restartRetry?.canRetry?.() === false) throw new DOMException('Superseded request', 'AbortError');
    for (;;) {
      signal?.throwIfAborted();
      try {
        return await fetchJson(url, fetchOptions);
      } catch (error) {
        // Once a keyed chain encounters drain, keep its budget through a
        // transport interruption during the handoff as well.
        const interruptedHandoff = restartRetry && budget.waited > 0 && error instanceof TypeError;
        if (signal?.aborted || (!isRestarting(error) && !interruptedHandoff)
            || restartRetry?.canRetry?.() === false) throw error;
        hideNotice ??= showRestarting();
        if (!restartRetry || budget.waited >= 60000) {
          setTimeout(hideNotice, 5000);
          hideNotice = null;
          throw error;
        }
        const delay = Math.min(budget.delay, 60000 - budget.waited);
        budget.retryAt = Date.now() + delay;
        budget.waited += delay;
        budget.delay = Math.min(budget.delay * 2, 8000);
        await waitForRetry(delay, signal);
        if (restartRetry.canRetry?.() === false) throw error;
      }
    }
  } finally {
    hideNotice?.();
    if (retryController) {
      parentSignal?.removeEventListener('abort', abort);
      window.removeEventListener('hashchange', abort);
      window.removeEventListener('pagehide', abort);
    }
    if (submission) setSubmissionPending(submission, false);
  }
}

async function fetchJson(url, opts) {
  // `allowAppForbidden` — opt in to distinguishing an APPLICATION 403 from an
  // auth 403 (task_85d43f96). /api/fs answers 403 for "that path is outside
  // the node's exposed_roots" and "permission denied on the node", which the
  // directory picker has to render in place; bouncing the operator to the
  // login page for a mistyped path would be nonsense. The discriminator is
  // the machine-readable `reason` field: the auth middleware rejects before
  // any route runs, so an auth 403 can never carry one. Stripped here so it
  // never reaches fetch().
  // `headers` must be pulled out of the rest object too. It used to stay in
  // `fetchOpts`, and because that spread comes AFTER `headers:` below, a caller
  // that passed any custom header replaced the merged object wholesale and lost
  // `Content-Type: application/json`. express.json() then skipped the body, so
  // the route saw `{}` — POST /api/conversations/:id/message answered 400
  // "text or images is required" for every message sent from the Manager chat
  // (its Idempotency-Key was the only custom header in the app).
  // Normalize through Headers rather than object spread: HeaderInit is also
  // allowed to be a Headers instance or an array of tuples, and header names
  // are case-insensitive — a caller passing `content-type` must REPLACE the
  // default, not end up combined with it as `application/json, text/plain`.
  // Spec §6: observe activation requires exactly HTTP 200.
  const { allowAppForbidden = false, expectedStatus, headers: callerHeaders, ...fetchOpts } = opts;
  const headers = new Headers(callerHeaders || undefined);
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const res = await fetch(url, { credentials: 'same-origin', ...fetchOpts, headers });
  // Auth failures → bounce to login. We normally check the status BEFORE
  // trying to parse JSON, because middleware may respond with { error } HTML
  // in some proxy setups; the opt-in path above has to peek at the body first.
  let data;
  let parsed = false;
  if (res.status === 401 || res.status === 403) {
    if (allowAppForbidden) {
      try { data = await res.json(); parsed = true; }
      catch (error) {
        if (error.name === 'AbortError' || fetchOpts.signal?.aborted) throw error;
        // Unparseable bodies still follow the auth failure path.
      }
    }
    const appDenial = res.status === 403
      && parsed
      && data
      && typeof data.reason === 'string'
      && data.reason.trim().length > 0;
    // Skip the redirect for the auth endpoints themselves (login/logout)
    // so login.html can handle its own error display.
    if (!appDenial && !url.startsWith('/api/auth/')) {
      redirectToLogin();
      // Still throw so the caller's catch runs and the page stops trying
      // to render stale data before the navigation actually happens.
      throw new Error('Not authenticated');
    }
  }
  if (!parsed) {
    try { data = await res.json(); }
    catch {
      const err = new Error(`Request failed: ${res.status}`);
      err.status = res.status;
      throw err;
    }
  }
  if (!res.ok || (expectedStatus !== undefined && res.status !== expectedStatus)) {
    // Preserve status + parsed body so callers can map specific failures to
    // friendly messages (e.g. ProjectsView 409/400/502 warm errors,
    // repoPreflightMessage reason codes). Message stays backward-compatible.
    const err = new Error(data?.error || `Request failed: ${res.status}`);
    err.status = res.status;
    err.data = data;
    if (data && data.reason !== undefined) err.reason = data.reason;
    throw err;
  }
  return data;
}
