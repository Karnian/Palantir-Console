// Markdown rendering with the self-hosted marked and DOMPurify scripts.

// Single source of truth for marked's render flags. Exported so legacy paths
// (or future call sites) can use the same shape without duplicating it.
export const MARKDOWN_OPTIONS = { breaks: true, gfm: true };

// Raw markup from a model may be displayed next to trusted application controls.
const MARKDOWN_SANITIZER_OPTIONS = {
  USE_PROFILES: { html: true },
  FORBID_ATTR: ['style', 'class', 'popover', 'popovertarget', 'popovertargetaction'],
  FORBID_TAGS: ['style', 'dialog'],
};

// Idempotent: safe to call any number of times. main.js calls this once at
// boot so the global `marked` setting matches MARKDOWN_OPTIONS — that lets
// other call sites in app.js (legacy session renderers) call `marked.parse`
// without re-passing the options every time.
export function configureMarked() {
  if (window.marked && typeof window.marked.setOptions === 'function') {
    window.marked.setOptions(MARKDOWN_OPTIONS);
  }
}

export function renderMarkdown(text) {
  if (!text) return '';
  if (window.marked && window.DOMPurify) {
    const html = window.marked.parse(text, MARKDOWN_OPTIONS);
    return window.DOMPurify.sanitize(html, MARKDOWN_SANITIZER_OPTIONS);
  }
  // Fallback: escape HTML and convert newlines
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br>');
}
