// Helpers shared by the browser specs (DESIGN I.2): the step filter, and the ways into the app that every spec
// uses. Session Musician is one tab of the page and its markup is cloned on first activation, so "the app is
// ready" means: the kit loaded, Session's features mounted, and every component in its markup is defined.

/**
 * Whether a step runs: true when SESSION_STEPS is unset, or when one of its comma-separated substrings occurs
 * in `name`. Every spec's step() starts with it, so parts of a spec can run while other views are unfinished.
 * @param {string} name
 */
export function wantStep(name) {
  const filter = (process.env.SESSION_STEPS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return filter.length === 0 || filter.some((part) => name.includes(part));
}

/** Wait for the kit: without it nothing on the page works, and every later wait would time out with no reason. */
async function kitLoaded(page) {
  try {
    await page.waitForFunction(() => customElements.get('wa-tab-group') && customElements.get('wa-tab'), null, { timeout: 30000 });
  } catch {
    throw new Error('Web Awesome did not load (the kit hosts must be reachable for the browser tests)');
  }
}

/**
 * Open the app on a Session view and wait until Session and its components are ready.
 * @param {import('playwright').Page} page
 * @param {string} baseURL
 * @param {string} [view] library | play | footswitch | bench
 * @param {{ query?: string }} [opts] e.g. { query: '?models=local' }
 */
export async function openSession(page, baseURL, view = 'library', { query = '' } = {}) {
  // From a blank page: a goto that differs only in the hash would not load the document again.
  await page.goto('about:blank');
  await page.goto(new URL(`${query}#session/${view}`, baseURL).href);
  await kitLoaded(page);
  await page.waitForFunction(() => window.__session?.ready, null, { timeout: 30000 });
  await page.evaluate(() => window.__session.ready);
  await page.waitForFunction(() => !document.querySelector('#app :not(:defined), #session-overlays :not(:defined)'), null, { timeout: 30000 });
}

/**
 * Select a host tab by clicking it and wait for the route.
 * @param {import('playwright').Page} page
 * @param {string} name session | signal-chain | mixer
 */
export async function selectTab(page, name) {
  // While the kit's wa-cloak is on <html> the page can still shift, and a click may land beside the tab.
  await page.waitForFunction(() => !document.documentElement.classList.contains('wa-cloak'), null, { timeout: 10000 });
  await page.click(`#tabs > wa-tab[panel="${name}"]`);
  await page.waitForFunction((n) => {
    const hash = location.hash;
    return document.getElementById('tabs').active === n && (hash === `#${n}` || hash.startsWith(`#${n}/`));
  }, name, { timeout: 10000 });
}

/**
 * Select a Session view by clicking its nested tab and wait until the section is shown and its heading has focus.
 * @param {import('playwright').Page} page
 * @param {string} view library | play | footswitch | bench
 */
export async function selectView(page, view) {
  await page.click(`#session-views > wa-tab[panel="${view}"]`);
  await page.waitForFunction((v) => !document.getElementById(v).hidden && document.activeElement?.id === `${v}-title`, view, { timeout: 10000 });
}
