// Session Musician is one tab of the host page. This module answers "is our tab the selected one" from the
// host's tab and hash owner (tabs.js), so no Session module reads `#tabs` or the URL itself.
// No DOM access at import time.

import { activeTab, onRoute } from '../../tabs.js';

/** Whether Session Musician's host tab is the selected one. */
export function sessionActive() {
  return activeTab() === 'session';
}

/**
 * fn(active) whenever the host tab named 'session' becomes or stops being the route. It is not called on
 * joining: read sessionActive() for the state at that moment. Returns unsubscribe.
 * @param {(active: boolean) => void} fn
 */
export function onSessionTab(fn) {
  /** @type {boolean|null} */
  let was = null;
  return onRoute((r) => {
    const now = r.tab === 'session';
    const changed = was !== null && now !== was;
    was = now;
    if (changed) fn(now);
  });
}
