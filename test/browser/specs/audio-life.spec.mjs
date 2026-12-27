// audio-life spec (ARCHITECTURE.md §15.6): a call, another app, a sleeping context, a restart of the audio and a closed page,
// on Chromium that looks like Safari on an iPhone (test/browser/fakes.js), with a seeded song.
//
//   node tools/run-browser-tests.mjs audio-life

import { openSession, selectTab, wantStep } from '../wa.mjs';

export const device = 'phone';
export const fakes = 'ios';
export const timeout = 240;

const BLOCKED = 'The device is still using the audio. End the call or the other sound, then press Play.';
/** The seeded song: a bar of 2 s. */
const BAR_S = 2;

export default async ({ page, baseURL, log }) => {
  const failures = [];
  const metrics = {};
  const check = (cond, msg) => { if (!cond) failures.push(msg); };
  const same = (got, want, what) => check(JSON.stringify(got) === JSON.stringify(want), `${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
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

  /** Follow the page: when it paused, and what it told. */
  const watch = () => page.evaluate(async () => {
    const S = window.__session;
    window.__life = [];
    S.bus.addEventListener('audio-life', (e) => window.__life.push(e.detail));
    window.__starts = 0;
    S.bus.addEventListener('transport', (e) => {
      if (e.detail.state === 'paused') window.__pausedAt = performance.now();
      if (e.detail.state === 'playing' || e.detail.state === 'count-in') window.__starts += 1;
    });
    window.__context = (await import('/js/audio/context.js')).peekSharedContext;
  });
  const now = () => page.evaluate(() => {
    const { session } = window.__session.services;
    return {
      transport: window.__session.store.get('transport').state, x: session.position()?.x ?? null, starts: window.__starts,
      context: window.__context()?.state ?? null, life: window.__session.store.get('audioLife').state, status: session.status,
    };
  });
  const system = async (state) => {
    await page.evaluate((s) => window.__fakes.setAudioState(s), state);
    await sleep(200);
  };
  const playing = (on) => page.waitForFunction((v) => window.__session.services.session.playing === v, on, { timeout: 10000 });
  const contextIs = (state) => page.waitForFunction((s) => window.__context().state === s, state, { timeout: 6000 });
  const pressPlay = async () => {
    await page.tap('#play-pause');
    await playing(true);
  };
  /** Let the band get further than `x`. */
  const reach = (x) => page.waitForFunction((v) => window.__session.services.session.position().x > v, x, { timeout: 15000 });
  const record = (key) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? 'null'), key);

  await openSession(page, baseURL);
  const songId = await page.evaluate(async () => {
    const { seedSong } = await import('/test/browser/seed.js');
    return seedSong(window.__session, { title: 'Pocket Song' });
  });
  const openSong = async () => {
    await page.tap(`#library-rows tr[data-song-id="${songId}"] wa-button[data-action="open"]`);
    await page.waitForFunction(() => window.__session.services.session.loaded && !document.getElementById('play').hidden, null, { timeout: 20000 });
    await watch();
  };
  await openSong();

  await step('a call', async () => {
    await pressPlay();
    await reach(3);
    const t0 = await page.evaluate(() => { const t = performance.now(); void window.__fakes.setAudioState('interrupted'); return t; });
    await playing(false);
    const pausedMs = await page.evaluate((t) => window.__pausedAt - t, t0);
    metrics.pausedAfterCallMs = { value: pausedMs, unit: 'ms' };
    check(pausedMs < 500, `paused ${pausedMs} ms after the call`);
    const during = await now();
    same([during.transport, during.life], ['paused', 'interrupted'], 'during the call');
    const { starts } = during;

    const pressed = Date.now();
    await page.tap('#play-pause');
    await page.waitForFunction((t) => document.getElementById('play-status').textContent === t, BLOCKED, { timeout: 6000 });
    const waited = Date.now() - pressed;
    metrics.blockedAfterMs = { value: waited, unit: 'ms' };
    check(waited > 2500 && waited < 4500, `the sentence came after ${waited} ms`);
    same([(await now()).transport, (await now()).life], ['paused', 'blocked'], 'Play during the call');
    const live = () => page.evaluate(() => document.getElementById('play-status').getAttribute('aria-live'));
    same([await page.textContent('#announcer'), await live()], [BLOCKED, 'off'], 'the sentence is announced once');

    await page.evaluate(() => window.__fakes.settleResume());
    await contextIs('running');
    await sleep(1000);
    const after = await now();
    same([after.transport, after.life, after.status, after.starts], ['paused', 'running', '', starts], 'the call is over');
    same(await live(), 'polite', 'the status line afterwards');
    check(Math.abs(after.x - during.x) < 0.01, `the place moved from ${during.x} to ${after.x}`);
    await pressPlay();
    await reach(during.x + 0.5);
    await page.tap('#play-pause');
    await playing(false);
    same(await page.evaluate(() => window.__life.map((d) => d.state)), ['interrupted', 'blocked', 'running'], 'what the views were told');
  });

  await step('another app takes the audio', async () => {
    await pressPlay();
    await sleep(500);
    await system('suspended');
    const { starts, transport, life, context } = await now();
    same([transport, life, context], ['paused', 'interrupted', 'suspended'], 'after the stop');
    // A touch on a fader: the context runs again, and the band does not.
    await page.tap('#tempo');
    await contextIs('running');
    await sleep(500);
    const after = await now();
    same([after.transport, after.life, after.starts], ['paused', 'running', starts], 'after a touch on a fader');
  });

  await step('the Play button of the system', async () => {
    await pressPlay();
    await sleep(500);
    await system('suspended');
    const { x, starts } = await now();
    await sleep(1200); // so long after the last touch the page did not ask for it
    await system('running');
    await playing(true);
    const r = await now();
    same([r.transport, r.starts], ['playing', starts + 1], 'the band plays without a count-in');
    check(r.x >= x - 0.05 && r.x < x + 1, `it goes on at ${r.x}, stopped at ${x}`);
    await page.tap('#play-pause');
    await playing(false);
  });

  await step('to the Mixer and back', async () => {
    await pressPlay();
    await selectTab(page, 'mixer');
    await playing(false);
    await contextIs('suspended');
    await page.touchscreen.tap(195, 400);
    await sleep(500);
    same((await now()).context, 'suspended', 'a touch in the Mixer');
    const { starts } = await now();
    await selectTab(page, 'session');
    await contextIs('running');
    await sleep(300);
    same([(await now()).transport, (await now()).starts], ['paused', starts], 'back on the tab');
  });

  await step('sleep after a pause', async () => {
    await page.evaluate(async () => {
      const { getDevice, setDevice } = await import('/shared/device.js');
      const d = getDevice();
      setDevice({ ...d, limits: { ...d.limits, suspendAfterMs: 1000 } }); // instead of 45 s
    });
    await pressPlay();
    await sleep(1500);
    same((await now()).context, 'running', 'while the band plays');
    await page.tap('#play-pause');
    await contextIs('suspended');
    same((await now()).life, 'running', 'the app’s own suspend');
    const follow = (on) => page.evaluate((v) => window.__session.services.follow.setTestEnabled(v), on);
    await follow(true); // it listens while the song is paused too
    await contextIs('running');
    same((await now()).transport, 'paused', 'Follow mode, switched on');
    await follow(false);
    await contextIs('suspended');
    await pressPlay();
    await page.tap('#play-pause');
    await playing(false);
  });

  await step('restart the audio', async () => {
    await pressPlay();
    await sleep(500);
    const r = await page.evaluate(async () => {
      const { session } = window.__session.services;
      const [ac, { pcm }] = [window.__context(), session.engine.song];
      const ok = await session.restartAudio();
      return {
        ok, closed: ac.state, other: window.__context() !== ac, rate: window.__context().sampleRate, stems: session.engine.song.pcm === pcm,
        last: window.__life.at(-1), playing: session.playing, x: session.position().x, bytes: session.heldBytes(),
      };
    });
    metrics.heldMiB = { value: Math.round(r.bytes / 2 ** 20), unit: 'MiB' };
    const { x, bytes, ...rest } = r;
    same(rest, { ok: true, closed: 'closed', other: true, rate: 44100, stems: true, last: { state: 'running', restarted: true }, playing: false }, 'after the restart');
    check(bytes === 6 * 2 * 32 * 44100 * 2, `heldBytes() ${bytes}`);
    await pressPlay();
    await reach(x + 0.5);
    await page.tap('#play-pause');
    await playing(false);
  });

  await step('a reload while the band plays', async () => {
    await pressPlay();
    await reach((await now()).x + 3);
    const x = await page.evaluate(() => window.__session.services.session.position().x);
    await page.reload();
    await page.waitForFunction(() => window.__session?.services?.session?.loaded, null, { timeout: 30000 });
    await watch();
    await sleep(500);
    const r = await now();
    metrics.reloadMovedS = { value: r.x - x, unit: 's' };
    check(r.transport !== 'playing' && r.starts === 0, `the band plays after the reload: ${JSON.stringify(r)}`);
    check(Math.abs(r.x - x) < BAR_S, `the song is at ${r.x}, left at ${x}`);
    same(await page.evaluate(() => [location.hash, document.getElementById('play').hidden, document.querySelectorAll('#alerts > *').length]),
      ['#session/play', false, 0], 'the page');
    same([await record('session.opening.v1'), await page.evaluate(() => window.__session.services.restore.pending())], [null, null], 'nothing is left to offer');
    await pressPlay();
    await reach(r.x + 0.5);
  });

  /** Start the page at `path`. The band plays until then, so the place is the one of the last five seconds. */
  const start = async (path) => {
    await page.goto('about:blank');
    await page.goto(new URL(path, baseURL).href);
    await page.waitForFunction(() => window.__session?.ready, null, { timeout: 30000 });
    await page.evaluate(() => window.__session.ready);
    await watch();
    await sleep(500);
    return page.evaluate(() => {
      const { session, restore } = window.__session.services;
      return { song: session.songId, context: window.__context() !== null, pending: restore.pending() };
    });
  };

  await step('other starts', async () => {
    const { x } = await now();
    for (const path of ['/', '/#session', '/#session/library']) {
      const { song, context, pending } = await start(path);
      same([song, context, pending?.songId, pending?.title], [null, false, songId, 'Pocket Song'], `a start with ${path}`);
      check(Math.abs(pending.x - x) < 5, `${path}: offered at ${pending.x}, left at ${x}`);
    }
    same(await page.evaluate(async () => [await window.__session.services.restore.open(), location.hash]), [true, '#session/play'],
      'the song that is offered in Songs opens in Play');
  });

  await step('a load that ended the page', async () => {
    await page.evaluate((id) => localStorage.setItem('session.opening.v1', JSON.stringify({ songId: id, at: Date.now() })), songId);
    const { song, pending } = await start('/#session/play');
    same([song, pending?.songId], [null, songId], 'with a leftover mark');
    await selectTab(page, 'mixer');
    await selectTab(page, 'session');
    same(await page.evaluate(() => window.__session.services.restore.open()), true, 'restore.open()');
    const r = await now();
    check(Math.abs(r.x - pending.x) < 0.01, `opened at ${r.x}, offered at ${pending.x}`);
    same([await record('session.opening.v1'), await page.evaluate(() => [location.hash, window.__session.services.restore.pending()])],
      [null, ['#session/play', null]], 'after it');
  });

  await step('another page takes Session over', async () => {
    await pressPlay();
    await reach((await now()).x + 1);
    const r = await page.evaluate(async () => {
      const { session } = window.__session.services;
      const { x } = session.position();
      new BroadcastChannel('session-app').postMessage({ type: 'take-over', at: Date.now() });
      const t0 = performance.now();
      while ((session.songId || session.heldBytes()) && performance.now() - t0 < 3000) await new Promise((done) => { setTimeout(done, 10); });
      return { x, ms: performance.now() - t0, song: session.songId, bytes: session.heldBytes(), saved: JSON.parse(localStorage.getItem('session.open.v1')).x };
    });
    metrics.takeOverMs = { value: r.ms, unit: 'ms' };
    same([r.song, r.bytes], [null, 0], 'the song is let go');
    check(Math.abs(r.saved - r.x) < 0.3, `the place ${r.saved} was saved, left at ${r.x}`);
  });

  return { ok: failures.length === 0, failures, metrics };
};
