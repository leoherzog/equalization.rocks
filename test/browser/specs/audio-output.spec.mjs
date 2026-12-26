// audio-output spec (ARCHITECTURE.md §15.6): another output chosen in Settings on a computer. Chrome stops the running context
// for the switch and starts it again; neither may pause the band or start it. With the real AudioContext.setSinkId() and
// the fake devices of the test browser.
//
//   node tools/run-browser-tests.mjs audio-output

import { openSession, openSong, wantStep } from '../wa.mjs';

export default async ({ page, baseURL, log }) => {
  const failures = [];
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

  await openSession(page, baseURL);
  const songId = await page.evaluate(async () => {
    const { seedSong } = await import('/test/browser/seed.js');
    return seedSong(window.__session, { title: 'Output Song' });
  });
  await openSong(page, songId);
  await page.evaluate(async () => {
    window.__ac = (await import('/js/audio/context.js')).peekSharedContext();
    window.__outputs = (await navigator.mediaDevices.enumerateDevices())
      .filter((d) => d.kind === 'audiooutput' && !['', 'default'].includes(d.deviceId)).map((d) => d.deviceId);
    window.__told = [];
    window.__states = [];
    const { bus } = window.__session;
    bus.addEventListener('transport', (e) => window.__told.push(e.detail.state));
    bus.addEventListener('audio-life', (e) => window.__told.push(e.detail.state));
    window.__ac.addEventListener('statechange', () => window.__states.push(window.__ac.state));
  });

  /** Choose an output; what the bus told until half a second after the context runs on it, and how far the band got. */
  const switchTo = (id) => page.evaluate(async (sinkId) => {
    const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
    const { session } = window.__session.services;
    window.__told.length = 0;
    window.__states.length = 0;
    const { x } = session.position();
    window.__session.settings.set('sinkId', sinkId);
    const t0 = performance.now();
    while ((window.__ac.sinkId !== sinkId || window.__ac.state !== 'running') && performance.now() - t0 < 8000) await sleep(10);
    await sleep(500);
    return { sink: window.__ac.sinkId, context: window.__ac.state, states: [...window.__states], playing: session.playing, told: [...window.__told], moved: session.position().x - x };
  }, id);

  await step('while the band plays', async () => {
    const output = await page.evaluate(() => window.__outputs[0]);
    check(output, 'the test browser has no second output');
    await page.click('#play-pause');
    await page.waitForFunction(() => window.__session.services.session.position().x > 1, null, { timeout: 10000 });
    const { moved, states, ...rest } = await switchTo(output);
    log(`the context went ${states.join(', ') || 'nowhere'}`);
    same(rest, { sink: output, context: 'running', playing: true, told: [] }, 'after the switch');
    check(moved > 0.3, `the band moved ${moved} s`);
  });

  await step('while the song is paused, to a slow device', async () => {
    await page.evaluate(() => window.__session.services.session.pause());
    await page.waitForTimeout(1200); // longer than a touch counts for what the context does next
    await page.evaluate(() => {
      const set = window.__ac.setSinkId.bind(window.__ac);
      window.__ac.setSinkId = async (id) => {
        await new Promise((resolve) => { setTimeout(resolve, 1200); });
        return set(id);
      };
    });
    const output = await page.evaluate(() => (window.__ac.sinkId ? '' : window.__outputs[0]));
    const { moved, states, ...rest } = await switchTo(output);
    log(`the context went ${states.join(', ') || 'nowhere'}`);
    same(rest, { sink: output, context: 'running', playing: false, told: [] }, 'after the switch');
    same(moved, 0, 'the place');
  });

  // The next spec has the same profile.
  await page.evaluate(async (id) => {
    window.__session.settings.set('sinkId', '');
    await window.__session.services.songs.delete(id);
  }, songId);
  return { ok: failures.length === 0, failures };
};
