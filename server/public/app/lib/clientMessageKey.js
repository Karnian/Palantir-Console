// Shared by manager and assistant requests, including remote HTTP without randomUUID.
export function createClientMessageKey() {
  return globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `msg_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

// Logical submissions can outlive one HTTP attempt while their receipt is unknown.
const pendingSubmissions = new Map();

export function setSubmissionPending(key, pending, beforeReload) {
  if (pending) pendingSubmissions.set(key, beforeReload);
  else pendingSubmissions.delete(key);
}

// Let the standalone API client participate in the browser's reload guard.
globalThis[Symbol.for('palantir.setSubmissionPending')] = setSubmissionPending;

export function hasPendingSubmissions() {
  return pendingSubmissions.size > 0;
}

export function persistPendingSubmissions() {
  for (const beforeReload of pendingSubmissions.values()) beforeReload?.();
}
