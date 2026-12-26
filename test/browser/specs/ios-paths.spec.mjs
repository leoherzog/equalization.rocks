// ios-paths spec: Chromium that looks like Safari on an iPhone (test/browser/fakes.js) goes through Songs, Play, pause and
// leaving the tab, with a finger and a seeded song. Then the fakes themselves, which other specs build on.
//
//   node tools/run-browser-tests.mjs ios-paths

import { BRAND_UNTIL_GATE } from '../flow.js';
import { openSession, selectTab, wantStep } from '../wa.mjs';

export const device = 'phone';
export const fakes = 'ios';
export const timeout = 180;

export default async ({ page, baseURL, launch, log }) => {
  const failures = [];
  const metrics = {};
  const check = (cond, msg) => { if (!cond) failures.push(msg); };
  const same = (got, want, what) => check(JSON.stringify(got) === JSON.stringify(want), `${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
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
  /** Where the song is: [state, position]. */
  const at = (p = page) => p.evaluate(() => {
    const s = window.__session.services.session;
    return [window.__session.store.get('transport').state, s.position()?.x ?? null];
  });
  const playing = (on) => page.waitForFunction((v) => window.__session.services.session.playing === v, on, { timeout: 10000 });

  await openSession(page, baseURL);
  const songId = await page.evaluate(async () => {
    const { seedSong } = await import('/test/browser/seed.js');
    return seedSong(window.__session, { title: 'Pocket Song' });
  });

  await step('start', async () => {
    const r = await page.evaluate(() => ({
      gate: Boolean(document.getElementById('gate')),
      broken: Object.entries(window.__session.features).filter(([, s]) => s !== 'loaded').map(([n]) => n),
      width: innerWidth,
      coarse: matchMedia('(pointer: coarse)').matches,
      touch: navigator.maxTouchPoints > 0,
      apis: ['requestMIDIAccess', 'bluetooth', 'hid', 'usb', 'vibrate'].filter((n) => n in navigator),
      sink: 'setSinkId' in AudioContext.prototype,
      ios: CSS.supports('-webkit-touch-callout', 'none') && typeof GestureEvent === 'function' && navigator.audioSession.type === 'auto',
    }));
    same(r, { gate: false, broken: [], width: 390, coarse: true, touch: true, apis: [], sink: false, ios: true }, 'the page');
  });

  await step('songs', async () => {
    const row = `#library-rows tr[data-song-id="${songId}"]`;
    check((await page.textContent(row)).includes('Pocket Song'), 'the seeded song is not in the list');
    await page.tap(`${row} wa-button[data-action="open"]`);
    await page.waitForFunction((id) => window.__session.services.session.loaded && window.__session.store.get('song')?.songId === id
      && !document.getElementById('play').hidden, songId, { timeout: 20000 });
    same(await page.evaluate(() => Object.keys(window.__session.store.get('imports'))), [], 'jobs that opening the song started');
  });

  await step('play and pause', async () => {
    const [, from] = await at();
    await page.tap('#play-pause');
    await playing(true);
    await page.waitForFunction((x) => window.__session.services.session.position().x > x + 1, from, { timeout: 10000 });
    await page.tap('#play-pause');
    await playing(false);
    const [state, x] = await at();
    check(state === 'paused' && x > from + 1, `after the pause: ${state} at ${x}`);
    await page.waitForTimeout(500);
    same(await at(), [state, x], 'half a second after the pause');
  });

  await step('leave the tab', async () => {
    await page.tap('#play-pause');
    await playing(true);
    await selectTab(page, 'signal-chain');
    await playing(false);
    const left = await at();
    // 2 s after leaving Session suspends its audio context.
    await page.waitForFunction(async () => (await import('/js/audio/context.js')).peekSharedContext().state === 'suspended', null, { timeout: 5000 });
    await selectTab(page, 'session');
    same(await at(), left, 'back on the tab');
    await page.tap('#play-pause');
    await playing(true);
    await page.tap('#play-pause');
    await playing(false);
  });

  // Also after the workers of the app have started.
  same(await page.evaluate(() => window.__fakes.missed), [], '__fakes.missed');

  await step('fakes: workers and files', async () => {
    const r = await page.evaluate(async () => {
      const code = `const name = async (fn) => { try { await fn(); return 'none'; } catch (e) { return e.name; } };
        const early = [];
        addEventListener('message', async (e) => {
          early.push(e.data);
          if (e.data !== 'go') return;
          const root = await navigator.storage.getDirectory();
          const file = await root.getFileHandle('fakes.bin', { create: true });
          const first = await file.createSyncAccessHandle({ mode: 'read-only' });
          const busy = [];
          for (const fn of [() => file.createSyncAccessHandle({ mode: 'read-only' }), () => file.createWritable(), () => root.removeEntry('fakes.bin')]) busy.push(await name(fn));
          first.close();
          const free = [await name(async () => (await file.createSyncAccessHandle()).close()), await name(() => root.removeEntry('fakes.bin'))];
          postMessage({ early, busy, free, apis: ['hid', 'usb', 'userAgentData', 'deviceMemory'].filter((n) => n in navigator && navigator[n]?.platform !== 'iOS') });
        });`;
      const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })), { type: 'module' });
      worker.postMessage('first');
      worker.postMessage('go');
      return new Promise((resolve, reject) => {
        worker.onmessage = (e) => resolve(e.data);
        worker.onerror = (e) => reject(new Error(e.message));
      });
    });
    same(r, { early: ['first', 'go'], busy: ['InvalidStateError', 'InvalidStateError', 'NoModificationAllowedError'], free: ['none', 'none'], apis: [] }, 'in a worker');
  });

  await step('fakes: interruptions, background, locks', async () => {
    await page.goto(new URL('robots.txt', baseURL).href);
    const r = await page.evaluate(async () => {
      const F = window.__fakes;
      const out = {};
      const pause = () => new Promise((done) => setTimeout(done, 200));
      const name = async (fn) => { try { await fn(); return 'none'; } catch (e) { return e.name; } };

      const ac = new AudioContext();
      const idle = new AudioContext(); // the page suspends this one itself
      await ac.resume();
      await idle.resume();
      await idle.suspend();
      await pause();
      const events = [[], []];
      [ac, idle].forEach((c, i) => { c.onstatechange = () => events[i].push(c.state); });
      await F.setAudioState('interrupted');
      const made = new AudioContext(); // during the call
      await pause();
      const states = () => [ac, idle, made].map((c) => c.state);
      const settled = [];
      const calls = [ac.resume().then(() => settled.push('ac')), made.resume().then(() => settled.push('made')), idle.suspend().then(() => settled.push('idle'))];
      const t = ac.currentTime;
      await pause();
      out.interrupted = [...states(), ac.currentTime === t, ...settled];
      await F.settleResume();
      await Promise.all(calls);
      await pause();
      out.settled = [...states(), ac.currentTime > t, ...settled];
      // A call that nobody touched the page in: first without, then with a start by the system.
      await F.setAudioState('interrupted');
      await pause();
      await F.settleResume();
      out.over = states();
      await F.setAudioState('running');
      await pause();
      out.again = states();
      await F.setAudioState('suspended');
      await pause();
      out.stopped = states();
      await F.setAudioState('running');
      await pause();
      await F.setAudioState('interrupted');
      await pause();
      await F.setAudioState('running');
      await pause();
      out.events = events;

      let changes = 0;
      document.addEventListener('visibilitychange', () => { changes++; });
      const lock = await navigator.wakeLock.request('screen');
      F.hide();
      await pause();
      out.hidden = [document.hidden, document.visibilityState, lock.released, await name(() => navigator.wakeLock.request('screen'))];
      F.show();
      F.refuseWakeLock();
      out.shown = [document.visibilityState, changes, await name(() => navigator.wakeLock.request('screen')), await name(() => navigator.wakeLock.request('screen'))];

      navigator.audioSession.type = 'playback';
      out.microphone = await name(() => navigator.mediaDevices.getUserMedia({ audio: true }));
      let lost = null;
      void navigator.locks.request('session-app', () => new Promise(() => {})).catch((e) => { lost = e.name; });
      await pause();
      F.loseLock();
      await pause();
      out.lost = [lost, (await navigator.locks.query()).held.map((l) => l.name)];
      F.failDirectory();
      out.directory = await name(() => navigator.storage.getDirectory());
      return out;
    });
    same(r, {
      interrupted: ['interrupted', 'interrupted', 'interrupted', true],
      settled: ['running', 'suspended', 'running', true, 'ac', 'made', 'idle'],
      over: ['suspended', 'suspended', 'suspended'],
      again: ['running', 'suspended', 'running'],
      stopped: ['suspended', 'suspended', 'suspended'],
      events: [
        ['interrupted', 'suspended', 'running', 'interrupted', 'suspended', 'running', 'suspended', 'running', 'interrupted', 'running'],
        ['interrupted', 'suspended', 'interrupted', 'suspended', 'interrupted', 'suspended'],
      ],
      hidden: [true, 'hidden', true, 'NotAllowedError'], shown: ['visible', 2, 'NotAllowedError', 'none'],
      microphone: 'InvalidStateError', lost: ['AbortError', ['session-app']], directory: 'UnknownError',
    }, 'the events of a phone');
  });

  await step('fakes: a private window and a taken lock from the start', async () => {
    const context = await launch();
    await context.addInitScript(() => {
      window.__fakes.failDirectory();
      window.__fakes.loseLock();
    });
    const p = await context.newPage();
    await p.goto(new URL('robots.txt', baseURL).href);
    const r = await p.evaluate(async () => [
      await navigator.storage.getDirectory().then(() => 'none', (e) => e.name),
      await navigator.locks.request('session-app', { ifAvailable: true }, (lock) => (lock ? 'free' : 'taken')),
    ]);
    same(r, ['UnknownError', 'taken'], 'when the page starts');
    await context.close();
  });

  await step('fakes: the browsers of Android', async () => {
    const chrome = { missed: [], apis: ['requestMIDIAccess', 'bluetooth', 'hid', 'usb', 'vibrate', 'gpu', 'userAgentData'], scheduler: true, platform: 'Android' };
    const want = {
      android: { ...chrome, memory: 8 },
      'android-small': { ...chrome, memory: 2 },
      'firefox-android': { missed: [], apis: BRAND_UNTIL_GATE ? ['userAgentData'] : [], scheduler: true, platform: BRAND_UNTIL_GATE ? 'Android' : null, memory: null },
    };
    for (const [profile, expected] of Object.entries(want)) {
      const context = await launch({ fakes: profile });
      const p = await context.newPage();
      await p.goto(new URL('robots.txt', baseURL).href);
      const r = await p.evaluate((apis) => ({
        missed: window.__fakes.missed,
        apis: apis.filter((n) => n in navigator),
        scheduler: 'scheduler' in window,
        platform: /Android/.test(navigator.userAgent) ? navigator.userAgentData?.platform ?? null : 'not Android',
        memory: navigator.deviceMemory ?? null,
      }), chrome.apis);
      same(r, expected, profile);
      await context.close();
    }
  });

  return { ok: failures.length === 0, failures, metrics };
};
