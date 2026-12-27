// Host shell spec: node tools/run-browser-tests.mjs host
// The three tabs, the tab and hash owner (tabs.js), the lazy start of Session Musician, and what Session does at
// page level: keys only on its own tab, its own errors only, the host theme, and leaving the tab.
// No models; the leave step seeds one song from the test files straight into storage.
//
// Step names are fixed: SESSION_STEPS selects steps by substring, and the first two ("mixer restores",
// "signal-chain restores") are run on their own while Session's views are being converted. No other step name
// may contain either string, and nothing outside a step() body may open `/` or a `#session…` URL: that would
// start Session even when the filter selects only the host-tab steps.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { dialogHidden, dialogShown, enabled, innerAttr, openSession, selectTab, selectView, setValue, wantStep } from '../wa.mjs';

export const timeout = 300;

const SITE = 'Equalization Rocks!';
const STATIC_TITLE = `${SITE} · Session Musician, Signal Chain and Mixer`;
const scratch = process.env.S ?? null;
const SHOTS = scratch ? path.join(scratch, 'shots') : null;

/** Silence as a 16-bit mono 8 kHz WAV. */
const silentWav = (seconds) => {
  const bytes = 16000 * seconds;
  const wav = Buffer.alloc(44 + bytes);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + bytes, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(bytes, 40);
  return wav;
};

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
    addShown: document.querySelector('#add-dropdown > wa-button').checkVisibility(),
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

  /** The header, the tab strip and the page in light and in dark (for review; nothing is asserted). */
  const themeShots = async (name) => {
    if (!SHOTS) return;
    const dark0 = await page.evaluate(() => document.documentElement.classList.contains('wa-dark'));
    for (const dark of [false, true]) {
      await page.evaluate((d) => document.documentElement.classList.toggle('wa-dark', d), dark);
      // Two frames for the canvases, then time for the kit's colour transitions to finish.
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await page.waitForTimeout(600);
      const scheme = dark ? 'dark' : 'light';
      await shot(`${name}-header-${scheme}`, { x: 0, y: 0, width: 1280, height: 200 });
      await shot(`${name}-${scheme}`);
    }
    await page.evaluate((d) => document.documentElement.classList.toggle('wa-dark', d), dark0);
  };

  /** The accessible description Chrome computes for the first node with this role and name (null when none). */
  const axDescription = async (role, name) => {
    const cdp = await page.context().newCDPSession(page);
    try {
      const { nodes } = await cdp.send('Accessibility.getFullAXTree');
      const n = nodes.find((x) => x.role?.value === role && x.name?.value === name);
      return n ? (n.description?.value ?? null) : undefined;
    } finally {
      await cdp.detach();
    }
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
    check(!s.addShown, 'the Add button shows on the Mixer tab');
    check(s.session === 'undefined', 'window.__session exists: Session started on the Mixer tab');
    check(!s.locks.includes('session-app'), `the session-app lock is held: ${s.locks}`);
    check(s.loading === 'Starting Session Musician…', `the Session panel changed: ${s.loading}`);
    check(sessionRequests().length === 0, `Session code was requested: ${sessionRequests().slice(0, 5)}`);

    // No route hash names an element, so the browser does not scroll to a fragment and push the header and the
    // tab strip off a short screen.
    await page.setViewportSize({ width: 390, height: 320 });
    for (const hash of ['#mixer', '#signal-chain']) {
      await open(`/${hash}`);
      await page.waitForFunction((h) => document.getElementById('tabs').active === h.slice(1), hash);
      await page.waitForTimeout(500);
      const at = await page.evaluate((h) => ({
        scrollY: Math.round(scrollY), page: document.documentElement.scrollHeight, named: Boolean(document.getElementById(h.slice(1))),
      }), hash);
      metrics[`scroll${hash}`] = at;
      check(at.scrollY === 0 && !at.named, `${hash} names an element or scrolled the page: ${JSON.stringify(at)}`);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  await step('signal-chain restores', async () => {
    await open('/#signal-chain');
    await page.waitForFunction(() => document.getElementById('tabs').active === 'signal-chain');
    const s = await state();
    check(s.tab === 'signal-chain' && JSON.stringify(s.panels) === '["signal-chain"]', `tab ${s.tab}, visible panels ${s.panels}`);
    check(s.hash === '#signal-chain', `hash ${s.hash}`);
    check(s.title === `Signal Chain · ${SITE}`, `title ${s.title}`);
    check(s.addShown, 'the Add button is hidden on the Signal Chain tab');
    check(s.session === 'undefined' && !s.locks.includes('session-app'), 'Session started on the Signal Chain tab');
    check(sessionRequests().length === 0, `Session code was requested: ${sessionRequests().slice(0, 5)}`);
    // The tab strip still works both ways, and the Add button follows it.
    await selectTab(page, 'mixer');
    check(!(await state()).addShown, 'the Add button stays after leaving Signal Chain');
    await selectTab(page, 'signal-chain');
    check((await state()).addShown, 'the Add button does not come back on Signal Chain');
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
    await open('/');
    const first = await state();
    check(first.tab === 'session' && JSON.stringify(first.panels) === '["session"]', `tab ${first.tab}, visible panels ${first.panels}`);
    check(!first.addShown, 'the Add button shows on the default tab');
    await page.waitForFunction(() => document.getElementById('app') && !document.getElementById('app').hidden);
    await ready();
    metrics.preloadDefined = await page.evaluate(() => Object.fromEntries(
      document.getElementById('app').dataset.waPreload.split(' ').map((tag) => [tag, Boolean(customElements.get(tag))])));
    // mountSession() goes on 2 s after the last component that came; on a slow kit fetch one may still be loading.
    metrics.undefinedAtReady = await page.evaluate(() => [...new Set([...document.querySelectorAll('#app :not(:defined), #session-overlays :not(:defined)')].map((e) => e.localName))]);
    await page.waitForFunction(() => !document.querySelector('#app :not(:defined), #session-overlays :not(:defined)'), null, { timeout: 15000 }).catch(() => {});
    const s = await state();
    check(s.hash === '', `the empty hash was rewritten: ${s.hash}`);
    check(s.title === STATIC_TITLE, `title ${s.title}`);
    check(s.session === 'object' && s.locks.includes('session-app'), `Session did not start: ${s.session}, locks ${s.locks}`);
    check(JSON.stringify(s.shown) === '["library"]' && s.view === 'library', `views shown ${s.shown}, nested tab ${s.view}`);
    check(s.focus === 'body', `focus moved on load: ${s.focus}`);
    check(!s.addShown, 'the Add button shows once Session runs');
    const dom = await page.evaluate(() => ({
      appIn: document.getElementById('app').parentElement.id,
      dialogsIn: document.getElementById('session-dialogs').parentElement.id,
      dialogs: [...document.querySelectorAll('#session-overlays wa-dialog')].map((d) => d.id),
      announcer: document.getElementById('announcer').parentElement.id,
      undefinedTags: [...new Set([...document.querySelectorAll('#app :not(:defined), #session-overlays :not(:defined)')].map((e) => e.localName))],
      features: Object.entries(window.__session.features).filter(([, v]) => v !== 'loaded'),
      alerts: document.getElementById('alerts').childElementCount,
      starting: Boolean(document.getElementById('session-loading')),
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
    check(!dom.starting, 'the starting line is still there');
    check(dom.mainPadding === '0px', `main padding ${dom.mainPadding}`);
    check(dom.nestedWidth > 1000, `the nested panel is ${dom.nestedWidth}px wide: it is in the 600px column`);
    metrics.header = { brand: dom.brand, height: dom.header, h1Margin: dom.h1Margin };
    await page.waitForTimeout(1000); // icons
    await shot('f2-header-after', { x: 0, y: 0, width: 1280, height: 140 });
    await shot('f2-session-library');
    await themeShots('z2-songs');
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
    check(c.hash === '#signal-chain' && c.title === `Signal Chain · ${SITE}` && c.addShown, `signal chain: ${JSON.stringify(c)}`);
    await selectTab(page, 'session');
    await page.waitForFunction(() => document.activeElement?.id === 'library-title', null, { timeout: 5000 }).catch(() => {});
    const b = await state();
    check(b.hash === '#session', `hash ${b.hash}`);
    check(b.title === `Songs · Session Musician · ${SITE}`, `title ${b.title}`);
    check(JSON.stringify(b.shown) === '["library"]' && !b.addShown, `back on Session: ${JSON.stringify(b)}`);
    check(b.focus === 'library-title', `focus after choosing Session Musician: ${b.focus}`);
    check(b.history === before.history, `history grew: ${before.history} → ${b.history}`);
  });

  await step('a view hash and back', async () => {
    await open('/#session/play');
    await ready();
    const s = await state();
    check(s.hash === '#session/play', `#session/play became ${s.hash}`);
    check(s.tab === 'session' && JSON.stringify(s.shown) === '["play"]' && s.view === 'play', `after #session/play: ${JSON.stringify(s)}`);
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
    await dialogShown(page, 'settings').catch(() => {});
    check(await page.evaluate(() => document.getElementById('settings').open), 'Settings did not open');
    await shot('f2-session-settings');
    await page.keyboard.press('Escape');
    await dialogHidden(page, 'settings').catch(() => {});
    check(await page.evaluate(() => !document.getElementById('settings').open), 'Settings did not close');
  });

  /** Record Session's commands and cues in the page (window.__cmds, window.__cues). */
  const recordBus = () => page.evaluate(() => {
    window.__cmds = [];
    window.__cues = [];
    window.__session.bus.addEventListener('command', (e) => window.__cmds.push(e.detail.command));
    window.__session.bus.addEventListener('cue', (e) => window.__cues.push(`${e.detail.cue}:${e.detail.phase}`));
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, arg, timeoutMs, what) => {
    const t0 = Date.now();
    for (;;) {
      const v = await page.evaluate(fn, arg);
      if (v) return v;
      if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
      await sleep(100);
    }
  };

  await step('space after the tab click', async () => {
    // Session already running: leave for Signal Chain, where Space belongs to the page and its player.
    await open('/');
    await ready();
    await recordBus();
    await selectTab(page, 'signal-chain');
    await page.evaluate(() => {
      document.activeElement?.blur();
      window.__spaceDown = [];
      // Registered after Session's own listener, so it sees whether Session prevented the key.
      addEventListener('keydown', (e) => { if (e.code === 'Space') window.__spaceDown.push(e.defaultPrevented); });
    });
    await page.keyboard.press('Space');
    await sleep(200);
    const body = await page.evaluate(() => ({ cmds: window.__cmds, prevented: window.__spaceDown, focus: document.activeElement?.localName }));
    check(body.cmds.length === 0, `Space on Signal Chain emitted ${JSON.stringify(body.cmds)}`);
    check(body.prevented.length === 1 && body.prevented[0] === false, `Space on Signal Chain was prevented: ${JSON.stringify(body)}`);
    // The Signal Chain source player keeps its own Space.
    const loaded = await page.evaluate(async () => {
      const p = document.querySelector('.source-player');
      p.hidden = false;
      p.src = '/_testsongs/basic/mix.wav';
      await new Promise((resolve) => {
        p.addEventListener('canplay', resolve, { once: true });
        setTimeout(resolve, 5000);
      });
      p.focus();
      return { ready: p.readyState, focused: document.activeElement === p, paused: p.paused };
    });
    await page.keyboard.press('Space');
    await page.waitForFunction(() => !document.querySelector('.source-player').paused, null, { timeout: 3000 }).catch(() => {});
    const player = await page.evaluate(() => {
      const p = document.querySelector('.source-player');
      const r = { paused: p.paused, cmds: window.__cmds, prevented: window.__spaceDown };
      p.pause();
      p.removeAttribute('src');
      p.load();
      p.hidden = true;
      return r;
    });
    metrics.player = { ...loaded, ...player };
    check(loaded.focused && player.paused === false, `Space on the Signal Chain player did not play it: ${JSON.stringify(metrics.player)}`);
    check(player.cmds.length === 0, `Space on the player emitted ${JSON.stringify(player.cmds)}`);
    // Back on Session Musician by a click: the heading takes focus and Space plays.
    await selectTab(page, 'session');
    await page.waitForFunction(() => document.activeElement?.id === 'library-title', null, { timeout: 5000 }).catch(() => {});
    check((await state()).focus === 'library-title', `focus after the tab click: ${(await state()).focus}`);
    await page.keyboard.press('Space');
    await page.waitForFunction(() => window.__cmds.includes('play-pause'), null, { timeout: 3000 }).catch(() => {});
    check(await page.evaluate(() => window.__cmds.includes('play-pause')), `Space after clicking the tab emitted ${JSON.stringify(await page.evaluate(() => window.__cmds))}`);

    // First activation by a click: the page opens on the Mixer and Session starts when its tab is chosen (L row 15).
    await open('/#mixer');
    await page.waitForSelector('#mx-empty');
    check((await state()).session === 'undefined', 'Session started on the Mixer tab');
    await selectTab(page, 'session');
    await ready();
    await page.waitForFunction(() => document.activeElement?.id === 'library-title', null, { timeout: 5000 }).catch(() => {});
    const first = await state();
    check(first.focus === 'library-title', `focus after the first activation: ${first.focus}`);
    await recordBus();
    await page.keyboard.press('Space');
    await page.waitForFunction(() => window.__cmds.includes('play-pause'), null, { timeout: 3000 }).catch(() => {});
    check(await page.evaluate(() => window.__cmds.includes('play-pause')), `Space after the first activation emitted ${JSON.stringify(await page.evaluate(() => window.__cmds))}`);
  });

  await step('effect cards and source file', async () => {
    await open('/#signal-chain');
    const input = page.locator('.source-file-input input[type=file]');
    const source = () => page.evaluate(() => {
      const p = document.querySelector('.source-player');
      return { hidden: p.hidden, ready: p.readyState, callout: document.querySelector('#chain wa-callout')?.textContent.trim() ?? null };
    });
    await input.setInputFiles({ name: 'bad.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('not audio') });
    await page.waitForSelector('#chain wa-callout', { timeout: 5000 }).catch(() => {});
    const bad = await source();
    check(bad.hidden && /cannot play/.test(bad.callout ?? ''), `an unreadable file showed ${JSON.stringify(bad)}`);

    // Picking a second file also proves the picker is still there.
    check(await page.locator('.source-file-input').isVisible(), 'the file picker disappeared after a pick');
    await input.setInputFiles({ name: 'good.wav', mimeType: 'audio/wav', buffer: silentWav(1) });
    await page.waitForFunction(() => document.querySelector('.source-player').readyState > 0, null, { timeout: 5000 }).catch(() => {});
    const good = await source();
    check(!good.hidden && good.ready > 0 && good.callout === null, `a second file showed ${JSON.stringify(good)}`);

    for (const name of ['Equalization', 'Compressor']) {
      await page.locator('#add-dropdown wa-button').click();
      await page.locator('#add-dropdown wa-dropdown-item', { hasText: name }).click();
      await page.getByRole('group', { name, exact: true }).waitFor({ timeout: 5000 });
    }
    await page.waitForFunction(() => document.querySelector('#effects-container').lastElementChild.getBoundingClientRect().bottom <= innerHeight + 1, null, { timeout: 5000 })
      .catch(() => check(false, 'a new effect card did not scroll into view'));

    // render() rebuilds the cards, so each action must hand focus to a control that still exists.
    const press = async (name, label) => {
      await page.getByRole('button', { name, exact: true }).focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction((want) => {
        const el = document.activeElement;
        return (el?.querySelector('wa-icon')?.label || el?.textContent.trim()) === want;
      }, label, { timeout: 3000 })
        .catch(() => check(false, `focus did not move to "${label}" after "${name}"`));
    };
    // The volume thumb starts at the end of its track; on a phone nothing may cover it.
    await page.setViewportSize({ width: 390, height: 844 });
    check(await page.evaluate(async () => {
      scrollTo(0, document.documentElement.scrollHeight);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const slider = [...document.querySelectorAll('#chain wa-slider')].at(-1);
      const thumb = slider.shadowRoot.querySelector('[part~="thumb"]').getBoundingClientRect();
      return document.elementFromPoint(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2) === slider;
    }), 'something covers the Output volume thumb on a phone');
    // The moved card must not end up under the sticky header.
    await press('Move Compressor up', 'Move Compressor down');
    const hit = await page.evaluate(() => {
      const b = document.activeElement, r = b.getBoundingClientRect();
      return { hit: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('wa-button') === b, top: r.top, scrollY };
    });
    check(hit.hit, `the header covers the focused button after a move: ${JSON.stringify(hit)}`);
    await press('Move Compressor down', 'Move Compressor up');
    await page.setViewportSize({ width: 1280, height: 800 });

    await press('Reset Equalization', 'Reset Equalization');
    await press('Move Equalization down', 'Move Equalization up');
    await press('Remove Compressor', 'Remove Equalization');
    await press('Remove Equalization', 'Add effect');
  });

  /** The stem splitter needs shared memory on every device, so a browser that refuses it splits no song. */
  const refuseSplits = () => page.evaluate(() => {
    const { Memory } = WebAssembly;
    WebAssembly.Memory = function (descriptor) {
      if (descriptor.shared) throw new TypeError('no shared memory');
      return new Memory(descriptor);
    };
  });

  await step('mixer picks', async () => {
    await open('/#mixer');
    await page.evaluate(() => {
      window.__said = [];
      const el = document.getElementById('announcer');
      new MutationObserver(() => window.__said.push(el.textContent)).observe(el, { childList: true });
    });
    await refuseSplits();
    /** Picks a file the way the keyboard does, with the focus in the picker. */
    const pick = async (id, name, buffer) => {
      const input = page.locator(`${id} input[type=file]`);
      await input.focus();
      await input.setInputFiles({ name, mimeType: 'audio/wav', buffer });
    };
    const mixer = () => page.evaluate(() => ({
      said: window.__said.splice(0),
      focus: document.activeElement?.id,
      tip: document.getElementById('mx-reload-tip').open,
      strips: document.querySelectorAll('#mx-strips .strip').length,
      notices: [...document.querySelectorAll('#mx-root wa-callout')].map((c) => c.textContent.trim()),
      offer: Boolean(document.getElementById('mx-offer-split')),
    }));
    for (const name of ['Load a session: Drop files here or click to browse', 'Split a song into stems: Drop a file here or click to browse']) {
      check(await page.getByRole('button', { name, exact: true }).count() === 1, `no file picker is named "${name}"`);
    }

    // A song that this browser cannot split is refused before the session opens, or before the open one closes.
    await page.setViewportSize({ width: 390, height: 660 });
    await pick('#mx-split', 'song.wav', silentWav(1));
    await page.waitForSelector('#mx-empty wa-callout', { timeout: 5000 }).catch(() => {});
    await page.waitForFunction(() => {
      const r = document.querySelector('#mx-empty wa-callout').getBoundingClientRect();
      return r.height > 0 && r.top >= 0 && r.bottom <= innerHeight + 1;
    }, null, { timeout: 3000 }).catch(async () => check(false, `a refused split left its message off screen on a phone: ${JSON.stringify(await page.evaluate(() => {
      const r = document.querySelector('#mx-empty wa-callout').getBoundingClientRect();
      return [r.top, r.bottom, scrollY, innerHeight];
    }))}`));
    await page.setViewportSize({ width: 1280, height: 800 });
    const early = await mixer();
    check(await page.locator('#mx-empty').isVisible() && /blocks a WebAssembly feature/.test(early.notices.join()), `a refused split showed ${JSON.stringify(early)}`);
    await pick('#mx-load', 'a.wav', silentWav(1));
    await page.waitForFunction(() => !document.getElementById('mx-start').disabled, null, { timeout: 20000 });
    const loaded = await mixer();
    check(JSON.stringify(loaded.said) === '["Loading the session","The session is ready."]', `a load announced ${JSON.stringify(loaded.said)}`);
    check(loaded.focus === 'mx-reload' && !loaded.tip, `after a load the focus is on ${loaded.focus}, tooltip open: ${loaded.tip}`);
    check(loaded.offer, 'one loose song got no offer to split it');
    await pick('#mx-resplit', 'song.wav', silentWav(1));
    await page.waitForSelector('#mx-notices wa-callout[variant="danger"]', { timeout: 5000 }).catch(() => {});
    const refused = await mixer();
    check(refused.strips === 1 && /blocks a WebAssembly feature/.test(refused.notices.join()), `a refused split left ${JSON.stringify(refused)}`);

    await pick('#mx-reload', 'bad.mp3', Buffer.from('not audio'));
    await page.waitForSelector('#mx-strips wa-callout', { timeout: 10000 }).catch(() => {});
    const bad = await mixer();
    check(/cannot play/.test(bad.notices.join()) && !bad.offer, `an unreadable song showed ${JSON.stringify(bad)}`);

    await page.evaluate(() => { AudioWorklet.prototype.addModule = () => Promise.reject(new Error('test')); });
    await pick('#mx-reload', 'a.wav', silentWav(1));
    await page.waitForSelector('#mx-notices wa-callout[variant="danger"]', { timeout: 10000 }).catch(() => {});
    check(await page.evaluate(() => document.getElementById('mx-unpack').hidden), 'the status line kept moving after the audio engine failed');
  });

  await step('mixer drops', async () => {
    await open('/#mixer');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mixer-drops-'));
    try {
      fs.mkdirSync(path.join(dir, 'folder'));
      for (const name of ['a.wav', 'folder/c.wav', 'folder/d.wav']) fs.writeFileSync(path.join(dir, name), silentWav(1));
      fs.writeFileSync(path.join(dir, 'notes.txt'), 'not audio');
      const cdp = await page.context().newCDPSession(page);
      const drop = async (id, names) => {
        await page.locator(id).scrollIntoViewIfNeeded();
        const { x, y, width, height } = await page.locator(id).boundingBox();
        const data = { items: [], files: names.map((name) => path.join(dir, name)), dragOperationsMask: 1 };
        for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x: x + width / 2, y: y + height / 2, data });
      };
      const notices = () => page.evaluate(() => [...document.querySelectorAll('#mx-root wa-callout')].filter((c) => c.checkVisibility()).map((c) => c.textContent.trim()));
      await refuseSplits();
      await drop('#mx-split', ['a.wav', 'notes.txt']);
      await page.waitForSelector('#mx-empty wa-callout', { timeout: 5000 }).catch(() => {});
      const refused = await notices();
      check(refused.length === 1 && /blocks a WebAssembly feature/.test(refused[0]), `a song and a text file on Split showed ${JSON.stringify(refused)}`);
      // The refused file of that drop is no business of the next one.
      await drop('#mx-load', ['folder']);
      await page.waitForFunction(() => document.querySelectorAll('#mx-strips .strip').length === 2 && !document.getElementById('mx-start').disabled, null, { timeout: 20000 });
      const folder = await notices();
      check(folder.length === 0, `a folder of tracks showed ${JSON.stringify(folder)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await step('leaving a host tab stops its audio', async () => {
    await open('/#signal-chain');
    await page.locator('.source-file-input input[type=file]').setInputFiles({ name: 'long.wav', mimeType: 'audio/wav', buffer: silentWav(60) });
    await page.waitForFunction(() => document.querySelector('.source-player').readyState > 0, null, { timeout: 5000 });
    await page.evaluate(() => document.querySelector('.source-player').play());
    await selectTab(page, 'mixer');
    check(await page.evaluate(() => document.querySelector('.source-player').paused), 'the Signal Chain player kept playing');

    await page.locator('#mx-load input[type=file]').setInputFiles(['a', 'b'].map((n) => ({ name: `${n}.wav`, mimeType: 'audio/wav', buffer: silentWav(60) })));
    await page.waitForFunction(() => !document.getElementById('mx-start').disabled, null, { timeout: 20000 });
    await page.click('#mx-start');
    await page.waitForFunction(() => !document.getElementById('mx-stop').disabled, null, { timeout: 5000 });
    await selectTab(page, 'signal-chain');
    check(await page.evaluate(() => document.getElementById('mx-stop').disabled), 'the Mixer kept playing');
  });

  await step('host errors stay out of the alerts', async () => {
    await open('/');
    await ready();
    const r = await page.evaluate(async () => {
      const count = () => document.querySelectorAll('#alerts wa-callout[role="alert"]').length;
      const before = count();
      // Handled here so the browser does not report them as uncaught (the runner fails a spec on those);
      // cancelling the event does not stop Session's own listener from seeing it.
      const mark = 'host-side test error';
      const cancel = (e) => {
        const msg = e.message ?? e.reason?.message ?? '';
        if (String(msg).includes(mark)) e.preventDefault();
      };
      addEventListener('error', cancel, { capture: true });
      addEventListener('unhandledrejection', cancel, { capture: true });
      setTimeout(() => { throw new Error(`${mark} (timeout)`); }, 0);
      Promise.reject(new Error(`${mark} (rejection)`));
      await new Promise((res) => setTimeout(res, 500));
      const afterHost = count();
      // A file under Session's own js/ still becomes an alert: the listener is alive.
      dispatchEvent(new ErrorEvent('error', { message: 'session-side test error', filename: new URL('/js/fake.js', location.href).href }));
      await new Promise((res) => setTimeout(res, 100));
      return { before, afterHost, afterSession: count(), active: document.getElementById('tabs').active };
    });
    metrics.errors = r;
    check(r.active === 'session', `not on the Session tab: ${r.active}`);
    check(r.afterHost === r.before, `a host-side error made an alert: ${JSON.stringify(r)}`);
    check(r.afterSession === r.before + 1, `a Session error made no alert: ${JSON.stringify(r)}`);

    // On another tab the alert sits in a hidden panel, so a non-fatal error (a background import that fails) is
    // announced through the body-level announcer as well; on the Session tab it is not.
    await selectTab(page, 'mixer');
    const away = await page.evaluate(async () => {
      const { EV, emit } = await import('/js/contracts/events.js');
      const message = 'Could not import test.mp3 (test error).';
      emit(window.__session.bus, EV.ERROR, { message, fatal: false });
      await new Promise((res) => setTimeout(res, 200));
      return { message, announced: document.getElementById('announcer').textContent, alert: [...document.querySelectorAll('#alerts wa-callout')].some((c) => c.dataset.message === message) };
    });
    metrics.errors.away = away;
    check(away.announced === away.message && away.alert, `a non-fatal error on another tab: ${JSON.stringify(away)}`);
    await selectTab(page, 'session');
  });

  await step('theme before first paint', async () => {
    const look = () => page.evaluate(() => ({
      dark: document.documentElement.classList.contains('wa-dark'),
      scheme: document.querySelector('meta[name="color-scheme"]').content,
      bar: document.querySelector('meta[name="theme-color"]').content,
    }));
    const checked = () => page.evaluate(() => [...document.querySelectorAll('#theme-dropdown > wa-dropdown-item')].filter((i) => i.checked).map((i) => i.value));
    await page.emulateMedia({ colorScheme: 'light' });
    await open('/#mixer');
    await page.evaluate(() => localStorage.setItem('colorScheme', 'dark'));
    // Without the entry module only the head script can have set the theme.
    await page.route('**/app.js', (r) => r.fulfill({ contentType: 'text/javascript', body: '' }));
    await page.reload();
    const early = await look();
    check(early.dark && early.scheme === 'dark' && early.bar === '#111217', `before app.js the stored dark theme gives ${JSON.stringify(early)}`);
    await page.unroute('**/app.js');
    await open('/#mixer');
    check(JSON.stringify(await checked()) === '["dark"]', `the theme menu marks ${await checked()}`);

    // Picking the current theme again keeps it checked, and Auto follows the system.
    for (const [value, want] of [['dark', '#111217'], ['light', '#ffffff'], ['auto', '#ffffff']]) {
      await page.click('#theme-dropdown > wa-button[slot="trigger"]');
      await page.click(`#theme-dropdown > wa-dropdown-item[value="${value}"]`);
      await page.waitForFunction(() => document.getElementById('theme-dropdown').open === false, null, { timeout: 5000 });
      check(JSON.stringify(await checked()) === `["${value}"]`, `after picking ${value} the menu marks ${await checked()}`);
      const now = await look();
      check(now.bar === want && now.dark === (value === 'dark'), `after picking ${value}: ${JSON.stringify(now)}`);
    }
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.classList.contains('wa-dark'), null, { timeout: 5000 })
      .catch(() => check(false, 'Auto does not follow the system'));
    check((await look()).bar === '#111217', 'the theme color does not follow the system');
    await page.emulateMedia({ colorScheme: null });
    await page.evaluate(() => localStorage.removeItem('colorScheme'));
  });

  await step('theme menu and cue keys', async () => {
    await open('/');
    await ready();
    // With no song open, cue keys are claimed on the Footswitch view only.
    await page.keyboard.press('PageDown');
    await until(() => window.scrollY > 0 || document.documentElement.scrollHeight <= innerHeight, null, 3000, 'PageDown to scroll Songs with no song open');
    await selectView(page, 'footswitch');
    await recordBus();
    const start = await page.evaluate(async () => {
      const { onThemeChange } = await import('/js/ui/token-color.js');
      window.__themeCalls = 0;
      onThemeChange(() => { window.__themeCalls++; });
      return {
        dark: document.documentElement.classList.contains('wa-dark'),
        stored: localStorage.getItem('colorScheme'),
        bound: window.__session.services.footswitch.manager.isBound('keyboard', 'key:PageDown', 'keyboard'),
      };
    });
    check(start.bound, 'PageDown is not bound to a cue (default bindings expected)');
    const dropdownOpen = () => page.evaluate(() => document.getElementById('theme-dropdown').open === true);
    await page.click('#theme-dropdown > wa-button[slot="trigger"]');
    await page.waitForFunction(() => document.getElementById('theme-dropdown').open === true, null, { timeout: 5000 });
    await page.keyboard.press('PageDown');
    await sleep(300);
    const whileOpen = await page.evaluate(() => ({ cues: window.__cues.slice(), focus: document.activeElement?.localName }));
    check(whileOpen.cues.length === 0, `a cue key in the open theme menu fired ${JSON.stringify(whileOpen)}`);
    const pick = start.dark ? 'light' : 'dark';
    if (await dropdownOpen()) await page.click(`#theme-dropdown > wa-dropdown-item[value="${pick}"]`);
    await page.waitForFunction(() => document.getElementById('theme-dropdown').open === false, null, { timeout: 5000 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const after = await page.evaluate(() => ({
      dark: document.documentElement.classList.contains('wa-dark'),
      calls: window.__themeCalls,
      focusInTrigger: document.activeElement === document.querySelector('#theme-dropdown > wa-button[slot="trigger"]'),
      focus: document.activeElement?.localName,
    }));
    metrics.theme = { start, whileOpen, after };
    check(after.dark === !start.dark, `the theme menu did not toggle wa-dark: ${JSON.stringify(after)}`);
    check(after.calls === 1, `onThemeChange calls after one pick: ${after.calls}`);
    check(after.focusInTrigger, `focus after the pick: ${after.focus}`);
    await page.keyboard.press('PageDown');
    await sleep(300);
    const cues = await page.evaluate(() => window.__cues);
    check(JSON.stringify(cues) === '["next:tap"]', `the cue key on the closed menu's trigger fired ${JSON.stringify(cues)}`);
    // Put the host's theme back as it was.
    await page.evaluate((s0) => {
      if (s0.stored === null) localStorage.removeItem('colorScheme');
      else localStorage.setItem('colorScheme', s0.stored);
      document.documentElement.classList.toggle('wa-dark', s0.dark);
    }, start);
  });

  /** Open Session on `view` with `basic` seeded and loaded, a test instrument as input, a calibration for it and
   *  Follow mode available (no import, no model). Used by both leave steps, so each can run on its own. */
  const seedAndCalibrate = async (view) => {
    await openSession(page, baseURL, view);
    // Seed `basic` with its truth stems straight into storage (as bench.spec and follow.spec do): no import, no model.
    const seeded = await page.evaluate(async () => {
      const S = window.__session;
      const { decodeWav } = await import('/js/dsp/wav.js');
      const { encodeS16 } = await import('/js/storage/pcm-file.js');
      const { writeFile, writeJson } = await import('/js/storage/opfs.js');
      const { MODELS } = await import('/js/contracts/models.js');
      const truth = await (await fetch('/_testsongs/basic/truth.json')).json();
      const analysis = await (await fetch('/_testsongs/basic/truth-analysis.json')).json();
      const load = async (u) => decodeWav(await (await fetch(u)).arrayBuffer());
      const songs = S.services.songs;
      const id = truth.songId;
      const del = await songs.delete(id);
      if (del.ok === false) throw new Error(`delete basic: ${JSON.stringify(del)}`);
      const p = songs.paths(id);
      const MODEL = 'htdemucs6s';
      const mixBytes = await (await fetch('/_testsongs/basic/mix.wav')).arrayBuffer();
      const mix = decodeWav(mixBytes);
      const frames = mix.channels[0].length;
      await writeFile(p.mix, encodeS16(mix.channels));
      const map = { drums: 'drums', bass: 'bass', other: 'keys', vocals: 'vocals', guitar: 'guitar' };
      const stems = [];
      for (const name of ['drums', 'bass', 'other', 'vocals', 'guitar', 'piano']) {
        const ch = map[name] ? (await load(`/_testsongs/basic/stems/${map[name]}.wav`)).channels : [new Float32Array(frames), new Float32Array(frames)];
        await writeFile(p.stem(MODEL, name), encodeS16(ch));
        stems.push({ name, file: `stems/${MODEL}/${name}.s16` });
      }
      await writeJson(p.analysis, analysis);
      await songs.create({
        songId: id, fileName: 'basic.wav', fileSize: mixBytes.byteLength, fileType: 'audio/wav', frames, title: 'basic',
        source: { sampleRate: 44100, channels: 2 },
        separation: { status: 'done', modelId: MODEL, modelSha256: MODELS[MODEL].sha256, backend: 'webgpu', stems, segmentsDone: 1, segments: 1, seconds: 1, rtf: 0.01 },
        analysis: { status: 'done', stageB: 'pending' },
      });
      await songs.refreshLibrary?.();
      // Stage B builds the follower reference that Follow mode needs.
      await S.services.importer.repair(id);
      const m = await songs.get(id);
      return { id, followerRefs: m.followerRefs.length, stageB: m.analysis.stageB };
    });
    check(seeded.stageB === 'done' && seeded.followerRefs === 1, `seed: ${JSON.stringify(seeded)}`);
    await page.evaluate((id) => window.__session.services.session.open(id), seeded.id);
    await until(() => {
      const s = window.__session.services.session;
      return s.loaded && !s.busy && window.__session.store.get('song')?.songId;
    }, null, 60000, 'the song to load');

    // A test instrument (the live take of `basic`) as the input, and a calibration for it.
    await page.evaluate(async () => {
      const S = window.__session;
      const ac = await S.getAudioContext();
      if (ac.state !== 'running') await ac.resume();
      const { decodeWav } = await import('/js/dsp/wav.js');
      const w = decodeWav(await (await fetch('/_testsongs/basic/live-guitar-drift.wav')).arrayBuffer());
      const buf = new AudioBuffer({ length: w.channels[0].length, sampleRate: w.sampleRate, numberOfChannels: w.channels.length });
      w.channels.forEach((c, i) => buf.getChannelData(i).set(c));
      window.__liveBuf = buf;
      window.__liveIn = new GainNode(ac, { gain: 1 });
      window.__liveIn.connect(new AnalyserNode(ac));
      localStorage.removeItem('session.latency.v1');
      S.services.calibration.refresh();
      S.services.input.setTestSource(window.__liveIn);
      S.settings.set('headphones', false);
    });
    await until(() => Boolean(window.__session.store.get('input')?.label), null, 10000, 'the test input');
    if (view === 'play') {
      // Without a calibration Follow mode is unavailable: the switch is described by the warning's text.
      await until(() => !document.getElementById('follow-warning').hidden, null, 10000, 'the Follow mode warning');
      const warning = await page.evaluate(() => document.getElementById('follow-warning-text').textContent);
      const desc = await axDescription('switch', 'Follow my tempo and position');
      metrics.followDescription = desc;
      check(Boolean(warning) && desc === warning, `the Follow mode switch's description: ${JSON.stringify({ desc, warning })}`);
    }
    await page.evaluate(async () => {
      const S = window.__session;
      const ac = await S.getAudioContext();
      const { makeCalibration, saveCalibration } = await import('/js/audio/calibrate.js');
      const c = makeCalibration({
        method: 'cable', rttFrames: 0, sampleRate: ac.sampleRate, runs: 5, psr: 50, renderQuantumSize: ac.renderQuantumSize ?? 128,
        baseLatency: ac.baseLatency, outputLatency: ac.outputLatency, engineOffsetMs: 0, loopChannel: 1, headphones: false,
        inputLabel: S.store.get('input').label, sinkId: '',
      });
      saveCalibration(c);
      return S.services.calibration.refresh();
    });
    await until(() => window.__session.store.get('follow')?.available === true, null, 10000, 'Follow mode to become available');

    return seeded;
  };

  await step('leaving pauses and suspends', async () => {
    await seedAndCalibrate('play');
    const enabled = await page.evaluate(() => window.__session.services.follow.enable());
    check(enabled === true && await page.evaluate(() => window.__session.services.follow.enabled), `Follow mode did not switch on: ${enabled}`);
    // Play (through the session service, not the view), feed the live take, and start a footswitch learn.
    await page.evaluate(async () => {
      const S = window.__session;
      const eng = S.services.session.engine;
      const src = new AudioBufferSourceNode(eng.context, { buffer: window.__liveBuf });
      src.connect(window.__liveIn);
      window.__src = src;
      eng.addEventListener('run-start', (e) => src.start(e.detail.tStart), { once: true });
      await S.services.session.play({ countIn: false });
      window.__learn = S.services.footswitch.learn('again').then(() => 'bound', (e) => e.name);
    });
    await until(() => window.__session.services.session.playing && window.__session.store.get('transport').x > 1.5, null, 15000, 'playback past 1.5 s');
    await recordBus();
    await themeShots('z2-play');
    // The forced mute box says why it is locked and what muting the part takes away: its accessible description
    // is the inner input's aria-description (an empty aria-describedby would win over it in Chrome).
    const mute = await axDescription('checkbox', 'Mute Guitar');
    const muteDesc = await innerAttr(page, '#mix-mute-guitar', 'aria-description');
    metrics.muteDescription = mute;
    check(Boolean(muteDesc) && muteDesc.startsWith('Muted while following without headphones ') && mute === muteDesc,
      `the forced mute box's description: ${JSON.stringify({ ax: mute, attr: muteDesc })}`);
    const before = await page.evaluate(() => ({
      x: window.__session.store.get('transport').x,
      learning: window.__session.services.footswitch.learnState?.cue ?? null,
      ctx: window.__session.services.session.engine.context.state,
    }));
    check(before.learning === 'again' && before.ctx === 'running', `before leaving: ${JSON.stringify(before)}`);

    await selectTab(page, 'mixer');
    const t0 = Date.now();
    await until(() => !window.__session.services.session.playing && !window.__session.services.follow.enabled, null, 5000, 'pause and Follow off');
    await sleep(300);
    const left = await page.evaluate(async () => {
      const S = window.__session;
      const x1 = S.store.get('transport').x;
      await new Promise((r) => setTimeout(r, 500));
      return {
        x1, x2: S.store.get('transport').x, state: S.store.get('transport').state, playing: S.services.session.playing,
        follow: S.services.follow.enabled, learn: await window.__learn, learnState: S.services.footswitch.learnState,
        ctx: S.services.session.engine.context.state,
      };
    });
    metrics.leave = { before, left };
    check(!left.playing && left.state !== 'stopped', `leaving did not pause: ${JSON.stringify(left)}`);
    check(left.x1 > 1 && left.x1 === left.x2 && Math.abs(left.x1 - before.x) < 2, `the position was not kept: ${JSON.stringify({ before: before.x, ...left })}`);
    check(left.follow === false, 'Follow mode is still on after leaving');
    check(left.learn === 'AbortError' && left.learnState === null, `the learn was not cancelled: ${left.learn} ${JSON.stringify(left.learnState)}`);
    check(left.ctx === 'running', `the context was suspended at once: ${left.ctx}`);
    // A cue arriving through the manager, as a pedal's does, is dropped on another tab.
    const inject = () => page.evaluate(() => {
      const m = window.__session.services.footswitch.manager;
      const t = performance.now();
      m.ingest({ source: 'keyboard', deviceKey: 'keyboard', deviceName: 'Pedal', control: 'key:PageDown', value: 1, pressed: true, time: t });
      m.ingest({ source: 'keyboard', deviceKey: 'keyboard', deviceName: 'Pedal', control: 'key:PageDown', value: 0, pressed: false, time: t + 60 });
    });
    await inject();
    await sleep(300);
    check((await page.evaluate(() => window.__cues)).length === 0, `a cue on the Mixer tab reached Session: ${JSON.stringify(await page.evaluate(() => window.__cues))}`);
    // Two seconds after leaving the context is suspended.
    await sleep(Math.max(0, 2600 - (Date.now() - t0)));
    const later = await page.evaluate(() => window.__session.services.session.engine.context.state);
    check(later === 'suspended', `the context 2.6 s after leaving: ${later}`);

    // Returning resumes the context; nothing plays by itself; cues reach Session again.
    await selectTab(page, 'session');
    await until(() => window.__session.services.session.engine.context.state === 'running', null, 3000, 'the context to resume').catch(() => {});
    const back = await page.evaluate(() => ({
      ctx: window.__session.services.session.engine.context.state, playing: window.__session.services.session.playing,
      x: window.__session.store.get('transport').x,
    }));
    metrics.leave.back = back;
    check(back.ctx === 'running', `the context after returning: ${back.ctx}`);
    check(!back.playing && back.x === left.x2, `returning changed the transport: ${JSON.stringify(back)}`);
    await sleep(500);
    await inject();
    await until(() => window.__cues.length > 0, null, 3000, 'a cue after returning').catch(() => {});
    check(JSON.stringify(await page.evaluate(() => window.__cues)) === '["next:tap"]', `the cue after returning: ${JSON.stringify(await page.evaluate(() => window.__cues))}`);
    // After the suspend and resume, Play starts from script (no click) and the Bluetooth output
    // check still answers once a second of audio has been output.
    const replay = await page.evaluate(async () => {
      const S = window.__session;
      try { window.__src.stop(); } catch { /* not started */ }
      await S.services.session.play({ countIn: false });
      await new Promise((r) => setTimeout(r, 1500));
      const { outputLooksBluetooth } = await import('/js/audio/context.js');
      const ctx = S.services.session.engine.context;
      return { playing: S.services.session.playing, ctx: ctx.state, bluetooth: outputLooksBluetooth(ctx) };
    });
    metrics.leave.replay = replay;
    check(replay.playing && replay.ctx === 'running', `Play after returning: ${JSON.stringify(replay)}`);
    check(typeof replay.bluetooth === 'boolean', `outputLooksBluetooth after returning: ${replay.bluetooth}`);
    await page.evaluate(() => window.__session.services.session.stop());
  });

  await step('leaving cancels a calibration and a take', async () => {
    // Runs on its own too: seed again unless the leave step above left the song open with its test input.
    const ready12 = await page.evaluate(() => Boolean(window.__session?.store.get('song')?.songId && window.__session.store.get('input')?.test));
    if (!ready12) await seedAndCalibrate('bench');
    else {
      await selectTab(page, 'session');
      await selectView(page, 'bench');
    }
    await page.waitForFunction(() => !document.getElementById('bench').hidden, null, { timeout: 10000 });
    await recordBus();

    // A running latency measurement: Measure, then another tab. The card ends with "Calibration cancelled." in its
    // status line, stores nothing, and raises no alert.
    const storedBefore = await page.evaluate(() => localStorage.getItem('session.latency.v1'));
    const alertsBefore = await page.evaluate(() => document.querySelectorAll('#alerts > wa-callout').length);
    await page.waitForFunction(() => {
      const b = document.getElementById('measure-latency');
      return b && !b.disabled && !b.loading;
    }, null, { timeout: 10000 });
    await page.click('#measure-latency');
    await until(() => window.__session.services.calibration.busy === 'measure', null, 5000, 'the measurement to start');
    await selectTab(page, 'mixer');
    await until(() => !window.__session.services.calibration.busy, null, 10000, 'the measurement to stop');
    const cal = await page.evaluate(() => ({
      status: document.getElementById('calibration-status').textContent,
      stored: localStorage.getItem('session.latency.v1'),
      alerts: document.querySelectorAll('#alerts > wa-callout').length,
      again: window.__session.services.calibration.cancel(),
      measure: { disabled: document.getElementById('measure-latency').disabled, loading: document.getElementById('measure-latency').loading },
    }));
    metrics.leaveCalibration = { status: cal.status, alerts: cal.alerts, measure: cal.measure };
    check(/^Calibration cancelled\./.test(cal.status), `calibration status after leaving: ${JSON.stringify(cal.status)}`);
    check(cal.stored === storedBefore, 'a cancelled measurement stored a calibration');
    check(cal.alerts === alertsBefore, `a cancelled measurement raised an alert (${alertsBefore} -> ${cal.alerts})`);
    check(cal.again === false && !cal.measure.loading, `the measurement is still running: ${JSON.stringify(cal)}`);

    // A take that is recording: Record take, then another tab. The take is discarded (no files, no Results row) and
    // "Take cancelled." is announced.
    await selectTab(page, 'session');
    await page.waitForFunction(() => !document.getElementById('bench').hidden, null, { timeout: 10000 });
    const songId = await page.evaluate(() => window.__session.store.get('song').songId);
    await page.waitForFunction((id) => document.querySelector(`#take-song wa-option[value="${id}"]`), songId, { timeout: 10000 });
    await setValue(page, '#take-song', songId);
    await setValue(page, '#take-mode', 'fixed');
    await setValue(page, '#take-rate', '1');
    const takesBefore = await page.evaluate(async () => (await window.__session.services.takes.list()).map((t) => t.takeId));
    await enabled(page, '#take-record');
    await page.click('#take-record');
    await until(() => window.__session.services.takes.status.recording, null, 30000, 'the take to record');
    await sleep(1000);
    const takeId = await page.evaluate(() => window.__session.services.takes.status.takeId);
    await selectTab(page, 'mixer');
    await until(() => {
      const t = window.__session.services.takes.status;
      return !t.recording && !t.busy;
    }, null, 10000, 'the take to stop');
    await until(() => document.getElementById('announcer').textContent === 'Take cancelled.', null, 3000, 'the take cancel announcement').catch(() => {});
    const take = await page.evaluate(async (id) => {
      const S = window.__session;
      const { list } = await import('/js/storage/opfs.js');
      return {
        announced: document.getElementById('announcer').textContent,
        playing: S.services.session.playing,
        dirs: (await list(['takes'])).map((e) => e.name).filter((n) => n === id),
        listed: (await S.services.takes.list()).map((t) => t.takeId),
        row: Boolean(document.querySelector(`#results-rows tr[data-take="${id}"]`)),
      };
    }, takeId);
    metrics.leaveTake = { takeId, announced: take.announced, playing: take.playing };
    check(Boolean(takeId), 'no take id while recording');
    check(take.announced === 'Take cancelled.', `announced after leaving during a take: ${JSON.stringify(take.announced)}`);
    check(!take.playing, 'Session still plays after leaving during a take');
    check(take.dirs.length === 0 && !take.row, `the cancelled take ${takeId} left files or a Results row: ${JSON.stringify(take)}`);
    check(JSON.stringify(take.listed) === JSON.stringify(takesBefore), `takes before ${JSON.stringify(takesBefore)}, after ${JSON.stringify(take.listed)}`);
    // Back on the tab the take form is usable again and nothing restarted.
    await selectTab(page, 'session');
    await until(() => {
      const b = document.getElementById('take-record');
      return b.textContent === 'Record take' && !b.disabled && !b.loading && !document.getElementById('take-song').disabled;
    }, null, 10000, 'the take form to unlock');
    check(!(await page.evaluate(() => window.__session.services.session.playing)), 'returning restarted playback');

    // A take that is still starting: the input chain opens slowly, and the user leaves meanwhile. The start is
    // aborted: nothing plays behind the Mixer tab, the chain it opened is closed, and no take is kept.
    await page.evaluate(() => {
      const input = window.__session.services.input;
      const open = input.openChain.bind(input);
      window.__chain = { opened: 0, closed: 0 };
      input.__openChain = open;
      input.openChain = async (ac) => {
        await new Promise((r) => setTimeout(r, 1500));
        const chain = await open(ac);
        window.__chain.opened += 1;
        const close = chain.close.bind(chain);
        chain.close = () => { window.__chain.closed += 1; return close(); };
        return chain;
      };
    });
    await enabled(page, '#take-record');
    await page.click('#take-record');
    await until(() => window.__session.services.takes.status.busy, null, 5000, 'the take to start');
    await selectTab(page, 'mixer');
    await until(() => !window.__session.services.takes.status.busy, null, 10000, 'the starting take to end');
    await sleep(1500);
    const starting = await page.evaluate(async () => {
      const S = window.__session;
      const input = S.services.input;
      input.openChain = input.__openChain;
      delete input.__openChain;
      return {
        status: S.services.takes.status, playing: S.services.session.playing, chain: window.__chain,
        listed: (await S.services.takes.list()).map((t) => t.takeId),
        readout: document.getElementById('take-readout')?.textContent ?? null,
      };
    });
    metrics.leaveStartingTake = starting;
    check(!starting.status.recording && !starting.playing, `a take starting while leaving went on: ${JSON.stringify(starting)}`);
    check(starting.chain.opened === starting.chain.closed, `the starting take left its input chain open: ${JSON.stringify(starting.chain)}`);
    check(JSON.stringify(starting.listed) === JSON.stringify(takesBefore), `a cancelled start kept a take: ${JSON.stringify(starting.listed)}`);
    await selectTab(page, 'session');
    await until(() => {
      const b = document.getElementById('take-record');
      return b.textContent === 'Record take' && !b.disabled && !b.loading;
    }, null, 10000, 'the take form to unlock after a cancelled start');
  });

  return { ok: failures.length === 0, failures, metrics };
};
