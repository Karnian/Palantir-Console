// Shared by manager and assistant requests, including remote HTTP without randomUUID.
export function createClientMessageKey() {
  return globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `msg_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

// Logical submissions can outlive one HTTP attempt while their receipt is unknown.
const pendingSubmissions = new Set();

export function setSubmissionPending(key, pending) {
  if (pending) pendingSubmissions.add(key);
  else pendingSubmissions.delete(key);
}

export function hasPendingSubmissions() {
  return pendingSubmissions.size > 0;
}
