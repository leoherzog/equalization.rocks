// gate spec: node tools/run-browser-tests.mjs gate
// What comes before Session Musician (ARCHITECTURE.md §11.3): the gate names the true cause and leaves the other tabs
// alone, every browser that can run Session gets in, a second tab can take Session over, a tab that was stopped writes
// nothing over what the second one saved, and a component or a kit that never comes does not hold the start up. The
// texts for all platforms are in test/unit/gate.test.mjs.

import { openSession, openSong, selectTab, wantStep } from '../wa.mjs';

export const timeout = 180;

const UPDATE = ['Please update your browser', 'Session Musician needs a browser from 2025 or later: Chrome, Edge, Firefox, or Safari 26.2.'];
const LOCKED = ['Session Musician is already open', 'Session Musician is already open in another tab.'];
const OLD = [LOCKED[0], `${LOCKED[1]} Close it there, then reload.`];
const MOVED = ['Session Musician moved to another tab', 'Your place is saved.'];
const SONG = 'c'.repeat(64);

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

export default async ({ page, context, baseURL, startServer, launch, log }) => {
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

  /** Wait until the gate shows inside the Session Musician panel (with this title). */
  const waitGate = (p, title = null) => p.waitForFunction((want) => {
    const gate = document.querySelector('#session-root > #gate');
    const text = document.getElementById('gate-title')?.textContent ?? '';
    return gate && (want ? text === want : text !== '') && !gate.querySelector(':not(:defined)')
      && !document.documentElement.classList.contains('wa-cloak');
  }, title, { timeout: 10000 });
  const gateState = (p) => p.evaluate(() => {
    const gate = document.querySelector('#session-root > #gate');
    const shown = (/** @type {string} */ sel) => [...document.querySelectorAll(sel)].filter((el) => el.checkVisibility());
    return {
      callout: gate?.matches('wa-callout[variant="warning"]') && gate.getBoundingClientRect().height > 20
        && Boolean(gate.closest('#tabs > wa-tab-panel[name="session"]')) && document.getElementById('gate-title').localName === 'h2',
      text: [document.getElementById('gate-title').textContent, document.getElementById('gate-reason').textContent],
      missing: shown('#gate wa-details').length ? [...document.querySelectorAll('#gate-missing li')].map((li) => li.textContent) : [],
      links: shown('#gate-get-browser > wa-button').map((b) => [b.textContent.trim(), b.getAttribute('href')]),
      actions: shown('#gate wa-button[data-action]').map((b) => /** @type {HTMLElement} */ (b).dataset.action),
      otherTabs: shown('#gate-other-tabs a').map((a) => a.getAttribute('href')),
      app: shown('#app, #session-loading, wa-dialog[open]').length > 0,
      header: shown('wa-page > header').length,
    };
  });
  /**
   * Compare the gate of `p`, and use the other two tabs behind it.
   * @param {{ text: string[], missing?: string[], links?: boolean, action?: string, otherTabs?: boolean }} want
   */
  const expectGate = async (name, p, { text, missing = [], links = false, action, otherTabs = true }) => {
    await waitGate(p, text[0]);
    const got = await gateState(p);
    const full = {
      callout: true,
      text,
      missing,
      links: links ? [['Get Chrome', 'https://www.google.com/chrome/'], ['Get Edge', 'https://www.microsoft.com/edge']] : [],
      actions: action ? [action] : [],
      otherTabs: otherTabs ? ['#signal-chain', '#mixer'] : [],
      app: false,
      header: 1,
    };
    for (const [key, value] of Object.entries(full)) {
      check(JSON.stringify(got[key]) === JSON.stringify(value), `${name}: ${key} ${JSON.stringify(got[key])}, expected ${JSON.stringify(value)}`);
    }
    for (const tab of ['signal-chain', 'mixer']) {
      await selectTab(p, tab);
      check(await p.evaluate((n) => document.querySelector(`#tabs > wa-tab-panel[name="${n}"]`).checkVisibility(), tab), `${name}: ${tab} does not show`);
    }
    await selectTab(p, 'session');
  };
  /** A page of `c` that never loads Session's code: `script` runs before its own scripts. */
  const refusedPage = async (name, c, url, script, want) => {
    const p = await c.newPage();
    const paths = [];
    p.on('request', (req) => paths.push(new URL(req.url()).pathname));
    if (script) await p.addInitScript(script);
    await p.goto(url);
    await expectGate(name, p, want);
    check(!paths.includes('/js/app.js') && !paths.includes('/js/features.js'), `${name}: js/app.js was requested`);
    await p.close();
  };
  /** Who holds and who waits for the one-tab lock. */
  const locks = (p) => p.evaluate(async () => {
    const { held, pending } = await navigator.locks.query();
    const count = (/** @type {LockInfo[]} */ list) => list.filter((l) => l.name === 'session-app').length;
    return [count(held), count(pending)];
  });
  const running = (p) => p.waitForFunction(() => window.__session && document.getElementById('app')?.checkVisibility(), null, { timeout: 20000 });
  /** Session with a song of silence that plays, so that a job, a position and playback are there to be handed over. */
  const playSong = async (p) => {
    await openSession(p, baseURL);
    await p.evaluate(async (id) => {
      const [{ songs }, { encodeS16 }, { stemsForModel }, { MODELS }, opfs] = [window.__session.services,
        ...await Promise.all(['storage/pcm-file', 'contracts/stems', 'contracts/models', 'storage/opfs'].map((m) => import(`/js/${m}.js`)))];
      const model = 'htdemucs6s';
      const analysis = await (await fetch('/test/fixtures/analysis-basic.json')).json();
      const frames = 32 * 44100;
      const silence = new Float32Array(frames);
      const paths = songs.paths(id);
      for (const path of [paths.mix, ...stemsForModel(model).map((name) => paths.stem(model, name))]) {
        await opfs.writeFile(path, encodeS16([silence, silence]));
      }
      await opfs.writeJson(paths.analysis, { ...analysis, songId: id });
      await songs.create({
        songId: id, fileName: 'silence.wav', fileSize: 1, fileType: 'audio/wav', frames, title: 'Silence', source: { sampleRate: 44100, channels: 2 },
        separation: {
          status: 'done', modelId: model, modelSha256: MODELS[model].sha256, backend: 'webgpu', segmentsDone: 1, segments: 1, seconds: 1, rtf: 0.01,
          stems: stemsForModel(model).map((name) => ({ name, file: `stems/${model}/${name}.s16` })),
        },
        analysis: { status: 'done', stageB: 'done' },
      }, { replace: true });
      await songs.refreshLibrary();
    }, SONG);
    await openSong(p, SONG);
    await p.evaluate(() => window.__session.services.session.play());
    await p.waitForFunction(() => window.__session.services.session.engine.audibleState().x > 3, null, { timeout: 15000 });
  };

  await step('any browser that can run it gets in', async () => {
    const p = await context.newPage();
    await p.addInitScript(() => {
      Object.defineProperty(NavigatorUAData.prototype, 'brands', { configurable: true, get: () => [{ brand: 'Brave', version: '160' }] });
      Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false });
    });
    await p.goto('/');
    // No window.__session here: the test hook asks for navigator.webdriver.
    await p.waitForFunction(() => document.getElementById('app')?.checkVisibility(), null, { timeout: 20000 });
    check(await p.evaluate(() => !document.getElementById('gate') && crossOriginIsolated), 'a gate shows, or the page is not isolated');
    await p.close();
  });

  await step('missing feature', async () => {
    await refusedPage('old browser', context, '/', () => { delete HTMLButtonElement.prototype.commandForElement; },
      { text: UPDATE, missing: ['A browser version from 2025 or later'], links: true });
    await refusedPage('no AudioWorklet', context, '/', () => { delete window.AudioWorkletNode; },
      { text: UPDATE, missing: ['AudioWorklet'], links: true, otherTabs: false });
    await refusedPage('iPhone', context, '/', () => {
      delete HTMLButtonElement.prototype.commandForElement;
      const { supports } = CSS;
      CSS.supports = (...args) => args[0] === '-webkit-touch-callout' || supports.apply(CSS, args);
      Object.defineProperty(Navigator.prototype, 'userAgent', { get: () => 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) Version/18.7 Mobile/15E148 Safari/604.1' });
    }, { text: UPDATE, missing: ['A browser version from 2025 or later'] });
  });

  await step('private window', () => refusedPage('private', context, '/', () => {
    StorageManager.prototype.getDirectory = () => Promise.reject(new DOMException('spec', 'SecurityError'));
  }, { text: ['Private window', 'Session Musician stores songs on this device, and a private window does not allow that. Open the page in a normal window.'] }));

  await step('no isolation', async () => {
    const srv = await startServer({ coep: 'none' });
    await refusedPage('no isolation', context, srv.url, null,
      { text: ['This page is not isolated', 'This browser or server does not allow shared memory here.'] });
    await srv.stop();
  });

  await step('plain http', async () => {
    // Own console check: Chromium logs an error that it ignores COOP on an untrustworthy origin, which is what this
    // step sets up. Every other error fails it.
    const c = await launch({ args: ['--host-resolver-rules=MAP lan.test 127.0.0.1'], consoleCheck: false });
    const errors = [];
    c.on('console', (m) => { if (m.type() === 'error' || m.type() === 'assert') errors.push(m.text()); });
    c.on('weberror', (e) => errors.push(`uncaught: ${e.error()?.message}`));
    await refusedPage('http', c, `http://lan.test:${new URL(baseURL).port}/`, null, {
      text: ['Open Session Musician from its dev server', 'Session Musician needs a secure origin. Open http://localhost:8642/ on this device.'],
      otherTabs: false,
    });
    const unexpected = errors.filter((t) => !/^The Cross-Origin-Opener-Policy header has been ignored, because the URL's origin was untrustworthy/.test(t));
    check(unexpected.length === 0, `http: console errors ${JSON.stringify(unexpected)}`);
    await c.close();
  });

  await step('a second tab takes over', async () => {
    await playSong(page);
    const second = await context.newPage();
    const t0 = Date.now();
    await second.goto('/');
    await expectGate('second tab', second, { text: LOCKED, action: 'take-over' });
    metrics.lockedGateMs = Date.now() - t0;
    check(await page.evaluate(() => !document.getElementById('gate') && window.__session.services.session.playing), 'the first tab stopped before anyone asked');

    const x = await page.evaluate(() => window.__session.services.session.engine.audibleState().x);
    await second.click('#gate wa-button[data-action="take-over"]');
    await running(second);
    await expectGate('first tab after the take-over', page, { text: MOVED, action: 'take-over' });
    const left = await page.evaluate(async () => {
      const { peekSharedContext } = await import('/js/audio/context.js');
      return { audio: peekSharedContext()?.state, song: window.__session.store.get('song'), alerts: document.querySelectorAll('#alerts > *').length };
    });
    check(left.audio === 'closed' && left.song === null && left.alerts === 0, `the first tab goes on: ${JSON.stringify(left)}`);
    check(page.workers().length === 0, `workers left in the first tab: ${page.workers().map((w) => w.url())}`);
    check(JSON.stringify(await locks(second)) === '[1,0]', `locks after the take-over: ${JSON.stringify(await locks(second))}`);
    check(await second.evaluate(() => sessionStorage.getItem('session.take-over') === null), 'the mark is still there: a reload would take over again');
    // Space must not reach the app behind the gate.
    await page.bringToFront();
    await page.keyboard.press('Space');
    await sleep(200);
    check(await page.evaluate(() => !window.__session.services.session.playing), 'Space plays behind the gate');

    // "Your place is saved."
    await openSession(second, baseURL);
    await openSong(second, SONG);
    const saved = await second.evaluate(() => window.__session.services.session.engine.audibleState().x);
    metrics.position = { left: x, opened: saved };
    check(saved >= x - 0.2 && saved < x + 6, `the second tab opens the song at ${saved} s, left at ${x} s`);

    // And back.
    await page.click('#gate wa-button[data-action="take-over"]');
    await running(page);
    await waitGate(second, MOVED[0]);
    await second.close();
  });

  await step('a tab that was stopped', async () => {
    const saved = (p) => p.evaluate(async (id) => {
      const [{ readJson }, { songPaths }] = await Promise.all(['opfs', 'song-store'].map((m) => import(`/js/storage/${m}.js`)));
      const { user, updatedAt } = await readJson(songPaths(id).manifest);
      return JSON.stringify({ tempoPct: user.tempoPct, muted: user.mix?.drums?.mute, countIn: user.countIn, updatedAt });
    }, SONG);
    for (const secondTab of ['open', 'closed']) {
      const name = `the first tab wakes up, the second is ${secondTab}`;
      await playSong(page);
      const second = await context.newPage();
      await second.goto('/');
      await waitGate(second, LOCKED[0]);
      // The debugger holds every script of the page, as a phone does with a page that it does not show.
      const cdp = await context.newCDPSession(page);
      await cdp.send('Debugger.enable');
      const paused = new Promise((r) => { cdp.once('Debugger.paused', r); });
      await cdp.send('Debugger.pause');
      await paused;
      await second.click('#gate wa-button[data-action="take-over"]');
      await running(second);
      await second.evaluate(async (id) => {
        await window.__session.ready;
        const { session } = window.__session.services;
        await session.open(id);
        session.setTempo(80);
        session.setStem('drums', { mute: true });
        session.setCountIn({ enabled: true, bars: 2 });
        await session.flush();
      }, SONG);
      const want = await saved(second);
      check(want.startsWith('{"tempoPct":80,"muted":true,"countIn":{"enabled":true,"bars":2}'), `${name}: the second one saved ${want}`);
      if (secondTab === 'closed') await second.close();
      await cdp.detach();
      await expectGate(name, page, { text: MOVED, action: 'take-over' });
      await page.waitForFunction(async () => (await import('/js/audio/context.js')).peekSharedContext()?.state === 'closed', null, { timeout: 5000 });
      await sleep(500);
      check(await saved(page) === want, `${name}: it wrote ${await saved(page)} over ${want}`);
      check(page.workers().length === 0, `${name}: workers left in it: ${page.workers().map((w) => w.url())}`);
      if (secondTab === 'open') await second.close();
    }
  });

  await step('a tab that does not answer', async () => {
    // A page that holds the lock and listens to nothing: one from before the take-over, then one that the phone has stopped.
    await page.goto('/styles.css');
    const hold = (/** @type {string} */ name) => page.evaluate((n) => { navigator.locks.request(n, { mode: 'shared' }, () => new Promise(() => {})).catch(() => {}); }, name);
    await hold('session-app');
    const p = await context.newPage();
    await p.goto('/');
    await expectGate('a page from before the take-over', p, { text: OLD, action: 'reload' });
    await hold('session-app.take-over');
    await p.reload();
    await waitGate(p, LOCKED[0]);
    const t0 = Date.now();
    await p.click('#gate wa-button[data-action="take-over"]');
    await running(p);
    metrics.stealMs = Date.now() - t0;
    await p.close();
  });

  await step('a page that is loaded ahead of its visit', async () => {
    await page.goto('/styles.css');
    await page.evaluate(() => { void navigator.locks.request('session-app', () => new Promise((r) => { window.letGo = r; })); });
    const p = await context.newPage();
    await p.addInitScript(() => {
      window.ahead = true;
      Object.defineProperty(Document.prototype, 'prerendering', { configurable: true, get: () => window.ahead });
    });
    await p.goto('/');
    await sleep(3000);
    check(await p.evaluate(() => !document.getElementById('gate') && !document.getElementById('app')), 'the gate or the app shows before the visit');
    await page.evaluate(() => window.letGo());
    await p.evaluate(() => {
      window.ahead = false;
      document.dispatchEvent(new Event('prerenderingchange'));
    });
    await running(p);
    await p.close();
  });

  // Blocked files log errors on purpose, so these steps have their own browser.
  await step('blocked components and kit', async () => {
    await page.goto('about:blank');
    const c = await launch({ consoleCheck: false, contextOptions: { baseURL } });
    const start = async () => {
      const p = await c.newPage();
      const t0 = Date.now();
      await p.goto('/');
      await p.waitForFunction(() => document.getElementById('app') && !document.getElementById('app').hidden, null, { timeout: 20000 });
      const ms = Date.now() - t0;
      const seen = await p.evaluate(() => ({
        slider: Boolean(customElements.get('wa-slider')),
        waited: performance.getEntriesByName('session-mount')[0]?.duration ?? null,
        kitFailed: document.getElementById('kit-failed').checkVisibility(),
      }));
      await p.close();
      return { ms, ...seen };
    };
    metrics.start = await start();
    await c.route(/\/components\/slider\/slider\.js/, (route) => route.abort());
    metrics.startWithoutSlider = await start();
    check(!metrics.startWithoutSlider.slider && metrics.startWithoutSlider.ms <= 3000, `one blocked component: ${JSON.stringify(metrics.startWithoutSlider)}`);
    await c.route('https://kit.webawesome.com/**', (route) => route.abort());
    metrics.startWithoutKit = await start();
    check(metrics.startWithoutKit.waited === null && metrics.startWithoutKit.kitFailed, `no kit: ${JSON.stringify(metrics.startWithoutKit)}`);
    await c.close();
  });

  return { ok: failures.length === 0, failures, metrics };
};
