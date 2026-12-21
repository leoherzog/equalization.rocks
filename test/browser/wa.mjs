// Helpers shared by the browser specs (DESIGN I.2): the step filter, and the ways into the app that every spec
// uses. Session Musician is one tab of the page and its markup is cloned on first activation, so "the app is
// ready" means: the kit loaded, Session's features mounted, and every component in its markup is defined.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * Whether a step runs: true when SESSION_STEPS is unset, or when one of its comma-separated substrings occurs
 * in `name`. Every spec's step() starts with it, so parts of a spec can run while other views are unfinished.
 * @param {string} name
 */
export function wantStep(name) {
  const filter = stepFilter();
  const want = filter.length === 0 || filter.some((part) => name.includes(part));
  stepTally.asked += 1;
  if (want) stepTally.ran += 1;
  return want;
}

/** The SESSION_STEPS substrings, or [] when the variable is unset or empty. */
export function stepFilter() {
  return (process.env.SESSION_STEPS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * How many steps asked wantStep() and how many of them ran since the last reset. The runner resets it before each
 * spec and fails a spec whose steps were all filtered out, so a mistyped or forgotten SESSION_STEPS cannot pass a
 * spec that ran only its setup.
 */
export const stepTally = { asked: 0, ran: 0 };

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

// ---- Controls. A wa-* host keeps its real control in an open shadow root: values are read and written as
// properties of the host, and typing goes to the <input> inside (Playwright's CSS selectors pierce open roots).

/** The focusable control inside a wa-* host, as js/ui/wa.js finds it. */
const INNER = 'button, a, input, textarea, [role="slider"]';

/**
 * Set the value of a wa-select / wa-radio-group / wa-slider / wa-number-input / wa-input and fire input + change,
 * as the component does after a user edit (a value set from script fires nothing).
 * @param {import('playwright').Page} page @param {string} selector @param {string|number|null} value
 */
export async function setValue(page, selector, value) {
  await page.evaluate(async ([sel, v]) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error(`setValue: no element matches ${sel}`);
    el.value = v;
    await el.updateComplete;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    await el.updateComplete;
  }, [selector, value]);
}

/**
 * Pick an option through the real listbox: click the select, then the wa-option. Used once per select kind;
 * setValue is the fast path everywhere else.
 * @param {import('playwright').Page} page @param {string} selector @param {string} value
 */
export async function chooseOption(page, selector, value) {
  await page.click(selector);
  await page.click(`${selector} wa-option[value="${value}"]`);
  await page.waitForFunction(([sel, v]) => document.querySelector(sel).value === v && !document.querySelector(sel).open,
    [selector, value], { timeout: 5000 });
}

/**
 * Type into the inner <input> of a wa-input / wa-number-input, replacing what is there.
 * @param {import('playwright').Page} page @param {string} selector @param {string} text
 */
export async function typeInto(page, selector, text) {
  await page.fill(`${selector} input`, text);
}

/**
 * Click a wa-switch / wa-checkbox / wa-radio until `checked === on`; awaits updateComplete.
 * @param {import('playwright').Page} page @param {string} selector @param {boolean} on
 */
export async function setChecked(page, selector, on) {
  for (let i = 0; i < 2 && (await isChecked(page, selector)) !== on; i++) {
    await page.click(selector);
    await page.evaluate((sel) => document.querySelector(sel).updateComplete, selector);
  }
  if ((await isChecked(page, selector)) !== on) throw new Error(`setChecked: ${selector} did not become ${on ? 'checked' : 'unchecked'}`);
}

/** @param {import('playwright').Page} page @param {string} selector */
export async function isChecked(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error(`isChecked: no element matches ${sel}`);
    // A wa-radio's own `checked` follows its group one render late; the group's value is the state.
    const group = el.localName === 'wa-radio' ? el.closest('wa-radio-group') : null;
    return group ? String(group.value) === String(el.value) : el.checked === true;
  }, selector);
}

/** `el.value`: a number for wa-slider, a string or null for the others. @param {import('playwright').Page} page @param {string} selector */
export async function valueOf(page, selector) {
  return page.evaluate((sel) => document.querySelector(sel).value, selector);
}

/** The options of a wa-select as [[value, label], …]. @param {import('playwright').Page} page @param {string} selector */
export async function optionsOf(page, selector) {
  return page.evaluate((sel) => [...document.querySelector(sel).querySelectorAll('wa-option')]
    .map((o) => [o.getAttribute('value') ?? o.value, o.textContent.trim()]), selector);
}

/**
 * An attribute of the inner control of a wa-* host (aria-pressed, aria-current, aria-description,
 * aria-keyshortcuts); null when it is not set.
 * @param {import('playwright').Page} page @param {string} selector @param {string} name
 */
export async function innerAttr(page, selector, name) {
  return page.evaluate(async ([sel, attr, inner]) => {
    const host = document.querySelector(sel);
    if (!host) throw new Error(`innerAttr: no element matches ${sel}`);
    await host.updateComplete;
    return host.shadowRoot?.querySelector(inner)?.getAttribute(attr) ?? null;
  }, [selector, name, INNER]);
}

// ---- Dialogs. Opening and closing are animated: "shown" is after wa-after-show, "hidden" after wa-after-hide.

/** Wait until a wa-dialog is open and its opening animation is over. @param {import('playwright').Page} page @param {string} id */
export async function dialogShown(page, id) {
  await page.waitForFunction((i) => {
    const d = document.getElementById(i);
    const inner = d?.shadowRoot?.querySelector('dialog');
    return Boolean(d?.open && inner?.open && !inner.classList.contains('show'));
  }, id, { timeout: 5000 });
}

/**
 * Wait until a wa-dialog has closed; returns its choice ('' when it was dismissed without one).
 * @param {import('playwright').Page} page @param {string} id @returns {Promise<string>}
 */
export async function dialogHidden(page, id) {
  await page.waitForFunction((i) => {
    const d = document.getElementById(i);
    const inner = d?.shadowRoot?.querySelector('dialog');
    return Boolean(d && !d.open && !(inner?.open));
  }, id, { timeout: 5000 });
  return page.evaluate((i) => document.getElementById(i).dataset.choice ?? '', id);
}

/**
 * Click a dialog footer button by data-choice and wait until the dialog is hidden; returns the choice.
 * @param {import('playwright').Page} page @param {string} dialogId @param {string} choice
 */
export async function choose(page, dialogId, choice) {
  await page.click(`#${dialogId} wa-button[data-choice="${choice}"]`);
  return dialogHidden(page, dialogId);
}

/**
 * Open or close a wa-details by clicking its summary.
 * @param {import('playwright').Page} page @param {string} selector @param {boolean} open
 */
export async function toggleDetails(page, selector, open) {
  if ((await page.evaluate((sel) => document.querySelector(sel).open, selector)) !== open) {
    await page.click(`${selector} [part~="header"]`);
  }
  await page.waitForFunction(([sel, o]) => document.querySelector(sel).open === o, [selector, open], { timeout: 5000 });
}

/** Wait until a wa-button is enabled (`disabled` is a property, not an attribute). @param {import('playwright').Page} page @param {string} selector */
export async function enabled(page, selector) {
  await page.waitForFunction((sel) => {
    const el = document.querySelector(sel);
    return el && el.disabled !== true && el.loading !== true;
  }, selector, { timeout: 10000 });
}

// ---- Songs. Every spec that needs a song imports and opens it the way a user does, through these two.

/** The library row's Play button of a song. @param {string} songId */
const openButton = (songId) => `#library-rows tr[data-song-id="${songId}"] wa-button[data-action="open"]`;

/**
 * Import a test song through #song-file and wait until it is ready to play: the import job has ended with
 * import-done and the library row's Play button is enabled. A song already in the library ends at once.
 * @param {import('playwright').Page} page
 * @param {string} filePath the audio file on disk
 * @param {{ timeout?: number }} [opts] how long the import may take (default 10 min)
 * @returns {Promise<string>} the song id (the SHA-256 of the file)
 */
export async function importSong(page, filePath, { timeout = 600000 } = {}) {
  const songId = createHash('sha256').update(readFileSync(filePath)).digest('hex');
  // Listen before the file is chosen: a re-import ends within milliseconds.
  await page.evaluate((id) => {
    window.__importSong ??= {};
    window.__importSong[id] = null;
    const bus = window.__session.bus;
    const end = (e) => {
      const d = e.detail ?? {};
      // A failure before the file was hashed has no song id yet; it can only be this import.
      if (d.songId !== id && !(e.type === 'import-failed' && !d.songId && !d.cancelled)) return;
      window.__importSong[id] = { type: e.type, error: d.error ?? null, cancelled: Boolean(d.cancelled) };
      bus.removeEventListener('import-done', end);
      bus.removeEventListener('import-failed', end);
    };
    bus.addEventListener('import-done', end);
    bus.addEventListener('import-failed', end);
  }, songId);
  await page.setInputFiles('#song-file', filePath);
  const result = await page.waitForFunction((id) => window.__importSong[id], songId, { timeout, polling: 200 })
    .then((h) => h.jsonValue());
  if (result.type !== 'import-done') throw new Error(`import of ${filePath} failed: ${JSON.stringify(result)}`);
  // The row becomes playable once the job has released the song.
  await page.waitForSelector(openButton(songId), { state: 'attached', timeout: 60000 });
  await page.waitForFunction((sel) => document.querySelector(sel)?.disabled === false, openButton(songId), { timeout: 60000 });
  return songId;
}

/**
 * Open a song from the library table (its row's Play button) and wait until it is loaded and the Play view shows.
 * @param {import('playwright').Page} page
 * @param {string} songId
 * @param {{ timeout?: number }} [opts] how long loading may take (default 60 s; a full-length real song needs more)
 */
export async function openSong(page, songId, { timeout = 60000 } = {}) {
  if (!(await page.evaluate(() => location.hash === '#session/library'))) await selectView(page, 'library');
  await enabled(page, openButton(songId));
  await page.click(openButton(songId));
  await page.waitForFunction((id) => {
    const s = window.__session.services.session;
    return s.loaded && window.__session.store.get('song')?.songId === id && !document.getElementById('play').hidden;
  }, songId, { timeout, polling: 50 });
}
