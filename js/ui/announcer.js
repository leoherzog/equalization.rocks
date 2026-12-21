// The page's one polite live region (ARCHITECTURE.md §2.4, [UI §6.3]).
// `#announcer` is an <output> (implicit role=status) in #session-overlays at body level, so it is heard on every
// tab. Write short sentences on state changes ("Stems ready", "Next: Chorus 2 at bar 33"), never on every tick.

const DEDUPE_MS = 1000;

/**
 * Create the announce function for an output element.
 * The same message within 1 s is dropped; a repeat after that is cleared first and re-written on the
 * next task, so screen readers announce it again.
 * @param {{ textContent: string|null }} outputEl usually `document.getElementById('announcer')`
 * @param {{ now?: () => number, defer?: (fn: () => void) => void }} [opts] clock and deferral (tests)
 * @returns {(msg: string) => void}
 */
export function createAnnouncer(outputEl, {
  now = () => globalThis.performance?.now() ?? Date.now(),
  defer = (fn) => setTimeout(fn, 50),
} = {}) {
  let last = '';
  let lastAt = -Infinity;
  let pending = 0;
  return function announce(msg) {
    const text = String(msg ?? '').trim();
    if (!text || !outputEl) return;
    const t = now();
    if (text === last && t - lastAt < DEDUPE_MS) return;
    last = text;
    lastAt = t;
    const token = ++pending;
    if (outputEl.textContent === text) {
      outputEl.textContent = '';
      defer(() => {
        if (token === pending) outputEl.textContent = text;
      });
    } else {
      outputEl.textContent = text;
    }
  };
}
