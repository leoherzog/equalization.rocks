// An evening on the music stand, on Chromium that looks like Safari on an iPhone: 30 rounds of Play, Next, a call, another
// app and a change of view: node tools/run-browser-tests.mjs touch-soak
//
// The page holds as much after the last round as after the sixth, by the browser's own count: one AudioContext, the same
// audio nodes, memory (the shared memory of the song included), event listeners, DOM nodes, workers and locks.
// No models: a song is seeded.

import { openSession, openSong, selectTab, selectView } from '../wa.mjs';
import { tap } from '../touch.mjs';

export const device = 'phone';
export const fakes = 'ios';
export const timeout = 600;

const ROUNDS = 30;
/** What is there after this many rounds is there to stay. */
const WARM = 6;
const VIEWS = ['library', 'footswitch', 'bench', 'signal-chain', 'mixer'];
/** Less than one of the six stems of the song, which are 5.4 MB each. */
const MORE_MB = 5;

export default async ({ page, context, baseURL, log }) => {
  const failures = [];
  const metrics = {};
  const check = (cond, msg) => { if (!cond) failures.push(msg); };

  const cdp = await context.newCDPSession(page);
  const live = { contexts: new Set(), nodes: new Map() };
  cdp.on('WebAudio.contextCreated', (e) => live.contexts.add(e.context.contextId));
  cdp.on('WebAudio.contextWillBeDestroyed', (e) => live.contexts.delete(e.contextId));
  cdp.on('WebAudio.audioNodeCreated', (e) => live.nodes.set(e.node.nodeId, e.node.nodeType));
  cdp.on('WebAudio.audioNodeWillBeDestroyed', (e) => live.nodes.delete(e.nodeId));
  await cdp.send('WebAudio.enable');
  await cdp.send('Performance.enable');

  await openSession(page, baseURL);
  const songId = await page.evaluate(async () => {
    const { seedSong } = await import('/test/browser/seed.js');
    window.__session.settings.set('countIn', false);
    return seedSong(window.__session, { title: 'All Evening' });
  });
  await openSong(page, songId);

  const state = (want) => page.waitForFunction((s) => window.__session.services.session.position().state === s, want, { timeout: 10000 });
  const pending = (want) => page.waitForFunction((w) => !!window.__session.store.get('cues').pending?.length === w, want, { timeout: 10000 });
  /** What the page holds once the garbage is gone. */
  const held = async () => {
    for (let i = 0; i < 2; i++) await cdp.send('HeapProfiler.collectGarbage');
    await page.waitForTimeout(500);
    const { metrics: all } = await cdp.send('Performance.getMetrics');
    const of = (name) => all.find((m) => m.name === name).value;
    const kinds = {};
    for (const type of live.nodes.values()) kinds[type] = (kinds[type] ?? 0) + 1;
    return {
      contexts: live.contexts.size,
      nodes: live.nodes.size,
      kinds,
      MB: await page.evaluate(async () => (await performance.measureUserAgentSpecificMemory()).bytes / 2 ** 20),
      listeners: of('JSEventListeners'),
      dom: of('Nodes'),
      workers: page.workers().length,
      locks: await page.evaluate(async () => (await navigator.locks.query()).held.length),
    };
  };

  let warm = null;
  for (let round = 1; round <= ROUNDS; round++) {
    const t0 = Date.now();
    try {
      await tap(page, '#cue-play');
      await state('playing');
      await tap(page, '#cue-buttons [data-cue="next"]');
      await pending(true);
      await page.evaluate(() => window.__fakes.setAudioState('interrupted'));
      await state('paused');
      await page.evaluate(() => window.__fakes.settleResume());
      await tap(page, '#cue-play');
      await state('playing');
      await tap(page, '#cue-buttons [data-cue="next"]');
      await pending(false);
      await page.evaluate(() => window.__fakes.hide());
      await page.waitForTimeout(100);
      await page.evaluate(() => window.__fakes.show());
      const view = VIEWS[round % VIEWS.length];
      const tab = ['signal-chain', 'mixer'].includes(view);
      await (tab ? selectTab : selectView)(page, view);
      await page.waitForTimeout(200);
      await (tab ? selectTab(page, 'session') : selectView(page, 'play'));
      await state(tab ? 'paused' : 'playing'); // another tab is another tool, another view is not
      await page.evaluate(() => window.__session.services.session.stop());
      await state('stopped');
      if (round === WARM) warm = await held();
    } catch (e) {
      failures.push(`round ${round}: ${e?.stack ?? e}`);
      return { ok: false, failures, metrics };
    }
    log(`round ${round}: ${Date.now() - t0} ms`);
  }
  const end = await held();
  Object.assign(metrics, { warm, end });
  check(end.contexts === 1, `${end.contexts} AudioContexts`);
  check(end.nodes <= warm.nodes, `audio nodes: ${JSON.stringify(warm.kinds)}, then ${JSON.stringify(end.kinds)}`);
  check(end.MB - warm.MB < MORE_MB, `memory: ${warm.MB} MB, then ${end.MB} MB`);
  for (const what of ['listeners', 'dom']) check(end[what] - warm[what] < ROUNDS - WARM, `one or more a round, ${what}: ${warm[what]}, then ${end[what]}`);
  for (const what of ['workers', 'locks']) check(end[what] <= warm[what], `${what}: ${warm[what]}, then ${end[what]}`);
  return { ok: failures.length === 0, failures, metrics };
};
