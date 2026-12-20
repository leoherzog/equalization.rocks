// Host shell spec: node tools/run-browser-tests.mjs host
// The three tabs, the tab and hash owner (tabs.js) and the lazy start of Session Musician (DESIGN C.1 to C.3,
// I.4). No models and no songs.
//
// Step names are fixed: SESSION_STEPS selects steps by substring, and the first two ("mixer restores",
// "signal-chain restores") are run on their own while Session's views are being converted. No other step name
// may contain either string, and nothing outside a step() body may open `/` or a `#session…` URL: that would
// start Session even when the filter selects only the host-tab steps.

import fs from 'node:fs';
import path from 'node:path';

import { openSession, selectTab, selectView, wantStep } from '../wa.mjs';

export const timeout = 180;

const SITE = 'Equalization Rocks!';
const STATIC_TITLE = `${SITE} · Effects Chain and Multitrack Mixer`;
const scratch = process.env.S ?? null;
const SHOTS = scratch ? path.join(scratch, 'shots') : null;

export default async ({ page, baseURL, log }) => {
  const failures = [];
  const metrics = {};
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
    return Boolean(cond);
  };
  const step = async (name, fn) => {
    if (!wantStep(name)) return;
    const t0 = Date.now();
    try {
      await fn();
    } catch (e) {
      failures.push(`${name}: ${e?.stack ?? e}`);
    }
    log(`${name}: ${Date.now() - t0} ms`);
  };

  /** Every request of the page, to tell whether Session's code was fetched. */
  const requested = [];
  page.on('request', (r) => requested.push(new URL(r.url()).pathname));
  const sessionRequests = () => requested.filter((p) => p.startsWith('/js/') || p.startsWith('/workers/') || p.startsWith('/worklets/'));

  /** Load a URL as a new document (a goto that differs only in the hash would not reload). */
  const open = async (url) => {
    await page.goto('about:blank');
    requested.length = 0;
    await page.goto(url);
    await page.waitForFunction(() => customElements.get('wa-tab-group') && document.getElementById('tabs').active, null, { timeout: 30000 });
  };
  const ready = async () => {
    await page.waitForFunction(() => window.__session?.ready, null, { timeout: 30000 });
    await page.evaluate(() => window.__session.ready);
  };
  const state = () => page.evaluate(async () => ({
    hash: location.hash,
    title: document.title,
    tab: document.getElementById('tabs').active,
    panels: [...document.querySelectorAll('#tabs > wa-tab-panel')].filter((p) => p.checkVisibility()).map((p) => p.name),
    fabHidden: document.querySelector('.fab').hidden,
    fabShown: document.querySelector('.fab').checkVisibility(),
    session: typeof window.__session,
    locks: (await navigator.locks.query()).held.map((l) => l.name),
    shown: ['library', 'play', 'footswitch', 'bench'].filter((id) => document.getElementById(id) && !document.getElementById(id).hidden),
    view: document.getElementById('session-views')?.active ?? null,
    focus: (document.activeElement?.localName ?? '').startsWith('wa-') ? document.activeElement.localName : document.activeElement?.id || document.activeElement?.localName || null,
    history: history.length,
    loading: document.getElementById('session-loading')?.textContent ?? null,
  }));
  const shot = async (name, clip) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`), ...(clip ? { clip } : { fullPage: true }) }).catch(() => {});
  };

  await page.setViewportSize({ width: 1280, height: 800 });

  await step('mixer restores', async () => {
    await open('/#mixer');
    await page.waitForFunction(() => document.getElementById('tabs').active === 'mixer');
    await page.waitForSelector('#mx-empty');
    await page.waitForTimeout(500); // long enough for a wrongly started Session to show itself
    const s = await state();
    check(s.tab === 'mixer' && JSON.stringify(s.panels) === '["mixer"]', `tab ${s.tab}, visible panels ${s.panels}`);
    check(s.hash === '#mixer', `hash ${s.hash}`);
    check(s.title === `Mixer · ${SITE}`, `title ${s.title}`);
    check(s.fabHidden && !s.fabShown, 'the Add button shows on the Mixer tab');
    check(s.session === 'undefined', 'window.__session exists: Session started on the Mixer tab');
    check(!s.locks.includes('session-app'), `the session-app lock is held: ${s.locks}`);
    check(s.loading === 'Starting Session Musician…', `the Session panel changed: ${s.loading}`);
    check(sessionRequests().length === 0, `Session code was requested: ${sessionRequests().slice(0, 5)}`);
  });

  await step('signal-chain restores', async () => {
    await open('/#signal-chain');
    await page.waitForFunction(() => document.getElementById('tabs').active === 'signal-chain');
    await page.waitForFunction(() => !document.querySelector('.fab').hidden, null, { timeout: 5000 }).catch(() => {});
    const s = await state();
    check(s.tab === 'signal-chain' && JSON.stringify(s.panels) === '["signal-chain"]', `tab ${s.tab}, visible panels ${s.panels}`);
    check(s.hash === '#signal-chain', `hash ${s.hash}`);
    check(s.title === `Signal Chain · ${SITE}`, `title ${s.title}`);
    check(!s.fabHidden && s.fabShown, 'the Add button is hidden on the Signal Chain tab');
    check(s.session === 'undefined' && !s.locks.includes('session-app'), 'Session started on the Signal Chain tab');
    check(sessionRequests().length === 0, `Session code was requested: ${sessionRequests().slice(0, 5)}`);
    // The tab strip still works both ways, and the Add button follows it.
    await selectTab(page, 'mixer');
    check((await state()).fabHidden, 'the Add button stays after leaving Signal Chain');
    await selectTab(page, 'signal-chain');
    check(!(await state()).fabHidden, 'the Add button does not come back on Signal Chain');
    check((await state()).session === 'undefined', 'Session started without its tab being chosen');
  });

  await step('skip link', async () => {
    await open('/#signal-chain');
    await page.waitForFunction(() => document.getElementById('tabs').active === 'signal-chain');
    const before = await state();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => location.hash === '#main-content', null, { timeout: 5000 });
    await page.waitForTimeout(200);
    const s = await state();
    check(s.hash === '#main-content', `hash ${s.hash}`);
    check(s.tab === 'signal-chain' && JSON.stringify(s.panels) === '["signal-chain"]', `the skip link changed the tab: ${s.tab}`);
    check(s.title === before.title, `the skip link changed the title: ${s.title}`);
    check(s.session === 'undefined', 'the skip link started Session');
    check(await page.evaluate(() => document.querySelectorAll('#main-content').length === 1 && document.getElementById('main-content').localName === 'main'),
      'main-content is not the one <main>');
    // The hash names no state, so a reload opens the default tab and leaves the hash alone.
    await page.reload();
    await page.waitForFunction(() => customElements.get('wa-tab-group') && document.getElementById('tabs').active, null, { timeout: 30000 });
    const r = await state();
    check(r.tab === 'session', `after a reload on #main-content the tab is ${r.tab}`);
    check(r.hash === '#main-content', `the reload rewrote the hash: ${r.hash}`);
    check(r.title === STATIC_TITLE, `title ${r.title}`);
    await ready();
    check((await state()).hash === '#main-content', 'Session rewrote the foreign hash');
  });

  await step('default tab', async () => {
    await page.goto('about:blank');
    // What the first paint has: read before any module runs.
    await page.addInitScript(() => {
      document.addEventListener('DOMContentLoaded', () => {
        window.__fabAtParse = document.querySelector('.fab')?.hasAttribute('hidden');
      });
    });
    await open('/');
    const first = await state();
    check(await page.evaluate(() => window.__fabAtParse === true), 'the Add button is not hidden in the markup');
    check(first.tab === 'session' && JSON.stringify(first.panels) === '["session"]', `tab ${first.tab}, visible panels ${first.panels}`);
    check(first.fabHidden && !first.fabShown, 'the Add button shows on the default tab');
    await page.waitForFunction(() => document.getElementById('app') && !document.getElementById('app').hidden);
    await ready();
    metrics.preloadDefined = await page.evaluate(() => Object.fromEntries(
      document.getElementById('app').dataset.waPreload.split(' ').map((tag) => [tag, Boolean(customElements.get(tag))])));
    const s = await state();
    check(s.hash === '', `the empty hash was rewritten: ${s.hash}`);
    check(s.title === STATIC_TITLE, `title ${s.title}`);
    check(s.session === 'object' && s.locks.includes('session-app'), `Session did not start: ${s.session}, locks ${s.locks}`);
    check(JSON.stringify(s.shown) === '["library"]' && s.view === 'library', `views shown ${s.shown}, nested tab ${s.view}`);
    check(s.focus === 'body', `focus moved on load: ${s.focus}`);
    check(s.fabHidden, 'the Add button shows once Session runs');
    const dom = await page.evaluate(() => ({
      appIn: document.getElementById('app').parentElement.id,
      dialogsIn: document.getElementById('session-dialogs').parentElement.id,
      dialogs: [...document.querySelectorAll('#session-overlays dialog')].map((d) => d.id),
      announcer: document.getElementById('announcer').parentElement.id,
      undefinedTags: [...new Set([...document.querySelectorAll('#app :not(:defined), #session-overlays :not(:defined)')].map((e) => e.localName))],
      features: Object.entries(window.__session.features).filter(([, v]) => v !== 'loaded'),
      alerts: document.getElementById('alerts').childElementCount,
      placeholders: document.querySelectorAll('#app [data-placeholder]').length,
      mainPadding: getComputedStyle(document.getElementById('main-content')).padding,
      nestedWidth: document.querySelector('#session-views > wa-tab-panel[name="library"]').getBoundingClientRect().width,
      brand: (() => { const r = document.querySelector('header h1').getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })(),
      header: document.querySelector('header').getBoundingClientRect().height,
      h1Margin: getComputedStyle(document.querySelector('header h1')).margin,
    }));
    check(dom.appIn === 'session-root' && dom.dialogsIn === 'session-overlays' && dom.announcer === 'session-overlays', `placement ${JSON.stringify(dom)}`);
    check(JSON.stringify(dom.dialogs) === '["settings","confirm-dialog","error-dialog"]', `dialogs ${dom.dialogs}`);
    check(dom.undefinedTags.length === 0, `undefined components: ${dom.undefinedTags}`);
    check(dom.features.length === 0, `features not loaded: ${JSON.stringify(dom.features)}`);
    check(dom.alerts === 0, `${dom.alerts} alert(s) after start`);
    check(dom.placeholders === 0, `${dom.placeholders} view placeholder(s) left`);
    check(dom.mainPadding === '0px', `main padding ${dom.mainPadding}`);
    check(dom.nestedWidth > 1000, `the nested panel is ${dom.nestedWidth}px wide: it inherited the 600px column`);
    metrics.header = { brand: dom.brand, height: dom.header, h1Margin: dom.h1Margin };
    await page.waitForTimeout(1000); // icons
    await shot('f2-header-after', { x: 0, y: 0, width: 1280, height: 140 });
    await shot('f2-session-library');
  });

  await step('tab pick', async () => {
    await open('/');
    await ready();
    const before = await state();
    await selectTab(page, 'mixer');
    const s = await state();
    check(s.hash === '#mixer', `hash ${s.hash}`);
    check(s.title === `Mixer · ${SITE}`, `title ${s.title}`);
    check(s.history === before.history, `a tab pick added a history entry: ${before.history} → ${s.history}`);
    check(JSON.stringify(s.shown) === '[]', `Session views still un-hidden on the Mixer tab: ${s.shown}`);
    check(s.focus === 'wa-tab', `focus after choosing a host tab: ${s.focus}`);
    await selectTab(page, 'signal-chain');
    const c = await state();
    check(c.hash === '#signal-chain' && c.title === `Signal Chain · ${SITE}` && !c.fabHidden, `signal chain: ${JSON.stringify(c)}`);
    await selectTab(page, 'session');
    await page.waitForFunction(() => document.activeElement?.id === 'library-title', null, { timeout: 5000 }).catch(() => {});
    const b = await state();
    check(b.hash === '#session', `hash ${b.hash}`);
    check(b.title === `Songs · Session Musician · ${SITE}`, `title ${b.title}`);
    check(JSON.stringify(b.shown) === '["library"]' && b.fabHidden, `back on Session: ${JSON.stringify(b)}`);
    check(b.focus === 'library-title', `focus after choosing Session Musician: ${b.focus}`);
    check(b.history === before.history, `history grew: ${before.history} → ${b.history}`);
  });

  await step('legacy hash and back', async () => {
    await open('/#play');
    await ready();
    const s = await state();
    check(s.hash === '#session/play', `legacy #play became ${s.hash}`);
    check(s.tab === 'session' && JSON.stringify(s.shown) === '["play"]' && s.view === 'play', `after #play: ${JSON.stringify(s)}`);
    check(s.title === `Play · Session Musician · ${SITE}`, `title ${s.title}`);
    check(s.focus === 'body', `focus moved on load: ${s.focus}`);

    // From the landing URL, a fragment navigation adds an entry; Back returns to the default view with the
    // hash empty again and the static title.
    await open('/');
    await ready();
    await page.evaluate(() => { location.hash = '#session/bench'; });
    await page.waitForFunction(() => !document.getElementById('bench').hidden && document.activeElement?.id === 'bench-title', null, { timeout: 5000 });
    const b = await state();
    check(b.title === `Test bench · Session Musician · ${SITE}` && b.view === 'bench', `after #session/bench: ${JSON.stringify(b)}`);
    await page.evaluate(() => history.back());
    await page.waitForFunction(() => !document.getElementById('library').hidden, null, { timeout: 5000 });
    const d = await state();
    check(d.hash === '', `after Back the hash is ${d.hash}`);
    check(JSON.stringify(d.shown) === '["library"]' && d.view === 'library', `after Back: ${JSON.stringify(d)}`);
    check(d.title === STATIC_TITLE, `after Back the title is ${d.title}`);
  });

  await step('reload and views', async () => {
    await openSession(page, baseURL, 'bench');
    await page.reload();
    await page.waitForFunction(() => customElements.get('wa-tab-group') && document.getElementById('tabs').active, null, { timeout: 30000 });
    await ready();
    const s = await state();
    check(s.hash === '#session/bench' && JSON.stringify(s.shown) === '["bench"]' && s.view === 'bench', `after a reload: ${JSON.stringify(s)}`);
    check(s.title === `Test bench · Session Musician · ${SITE}`, `title ${s.title}`);
    check(s.focus === 'body', `focus moved on load: ${s.focus}`);

    // The four views through the nested tabs: section, hash, title and focus follow, with no history entry.
    await page.evaluate(() => {
      window.__cmds = [];
      window.__session.bus.addEventListener('command', (e) => window.__cmds.push(e.detail.command));
    });
    const titles = { library: 'Songs', play: 'Play', footswitch: 'Footswitch', bench: 'Test bench' };
    for (const view of ['library', 'play', 'footswitch', 'bench', 'play']) {
      await selectView(page, view);
      const v = await state();
      check(v.hash === `#session/${view}`, `${view}: hash ${v.hash}`);
      check(JSON.stringify(v.shown) === JSON.stringify([view]) && v.view === view, `${view}: shown ${v.shown}, nested tab ${v.view}`);
      check(v.title === `${titles[view]} · Session Musician · ${SITE}`, `${view}: title ${v.title}`);
      check(v.history === s.history, `${view}: history ${s.history} → ${v.history}`);
      check(v.tab === 'session', `${view}: host tab ${v.tab}`);
    }
    // Focus is on the heading, not on the tab, so Space reaches Session's shortcuts.
    await page.keyboard.press('Space');
    await page.waitForFunction(() => window.__cmds.includes('play-pause'), null, { timeout: 3000 }).catch(() => {});
    const cmds = await page.evaluate(() => window.__cmds);
    check(cmds.includes('play-pause'), `Space right after choosing a view emitted ${JSON.stringify(cmds)}`);
    await shot('f2-session-play');
    // Settings opens from the panel although its dialog lives outside the tabs.
    await page.click('#open-settings');
    check(await page.evaluate(() => document.getElementById('settings').open), 'Settings did not open');
    await shot('f2-session-settings');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('settings').open, null, { timeout: 3000 }).catch(() => {});
    check(await page.evaluate(() => !document.getElementById('settings').open), 'Settings did not close');
  });

  return { ok: failures.length === 0, failures, metrics };
};
