// touch-import spec (ARCHITECTURE.md §5.1, §15.3): Songs on a phone. Chromium that looks like Safari on an iPhone
// (test/browser/fakes.js) asks before the download, imports in one worker, stops for a hidden page, for playing and for the
// Mixer, and goes on after the page was closed or killed. A stand-in for the import worker writes real files, a segment
// every SEGMENT_MS; the last step runs the real models.
//
//   node tools/run-browser-tests.mjs touch-import

import path from 'node:path';
import { encodeWav } from '../../../js/dsp/wav.js';
import { noSidewaysScroll } from '../touch.mjs';
import { openSession, selectView, wantStep } from '../wa.mjs';

export const device = 'phone';
export const fakes = 'ios';
export const timeout = 900;

const SEGMENTS = 8;
const SEGMENT_MS = 250;
const SONG_S = 32;
const SONGS = process.env.SESSION_TESTSONGS || path.join(process.env.S || path.dirname(process.env.SESSION_PW), 'testsongs');
const SEEDED = 'A Song With a Rather Long Title for a Small Phone';

/** The import worker of the tests: what the real one writes, without a model. It says on a channel what it ran. */
const standIn = (base) => `
import { serveRpc } from '${base}js/util/rpc.js';
import * as opfs from '${base}js/storage/opfs.js';
const ran = new BroadcastChannel('touch-import');
const basic = await (await fetch('${base}test/fixtures/analysis-basic.json')).json();
const sleep = (ms) => new Promise((go) => { setTimeout(go, ms); });
const held = { sep: false, an: false };
const turn = async (who, signal) => {
  while (held[who] && !signal.aborted) await sleep(10);
  signal.throwIfAborted();
};
let loaded = false;
const analysis = (songId, stageB, modelId) => ({ ...basic, songId, stageB, inputs: { ...basic.inputs, stemsModelId: modelId },
  ...(stageB === 'pending' && { chords: null, key: null, jump: null, intensity: null }) });
serveRpc(self, {
  'sep/fetch': async ({ rung }) => { ran.postMessage({ fetch: rung }); return {}; },
  'sep/init': async () => { loaded = true; return {}; },
  'sep/release': async () => { loaded = false; return {}; },
  'sep/throttle': async ({ paused }) => { held.sep = paused; return {}; },
  'an/throttle': async ({ paused }) => { held.an = paused; return {}; },
  'an/init': async () => ({}),
  'sep/separate': async ({ modelId, mixPath, paths, frames }, { signal, emit }) => {
    if (!loaded) throw new Error('no model');
    if (await opfs.fileSize(mixPath) !== frames * 4) throw new Error('no mix');
    const files = await Promise.all(Object.values(paths.stems).map((p) => opfs.openSync(p, { create: true })));
    try {
      for (const f of files) f.truncate(frames * 4);
      for (let k = (await opfs.readJson(paths.progress))?.done ?? 0; k < ${SEGMENTS}; k++) {
        signal.throwIfAborted();
        ran.postMessage({ begun: k });
        await sleep(${SEGMENT_MS});
        for (const f of files) f.flush();
        await opfs.writeJson(paths.progress, { done: k + 1 });
        ran.postMessage({ segment: k });
        emit('sep/progress', { phase: 'separate', segment: k + 1, segments: ${SEGMENTS} });
        if (k + 1 === ${SEGMENTS}) break;
        if (held.sep) emit('sep/progress', { phase: 'paused', segment: k + 1, segments: ${SEGMENTS} });
        await turn('sep', signal);
      }
    } finally {
      for (const f of files) f.close();
    }
    return { modelId, backend: 'wasm', segments: ${SEGMENTS}, rtf: 1, seconds: 1 };
  },
  'an/stage-a': async ({ songId, dir, mixPath, frames }, { signal }) => {
    if (await opfs.fileSize(mixPath) !== frames * 4) throw new Error('no mix');
    for (const run of [0, 1]) {
      await turn('an', signal);
      ran.postMessage({ run });
      await sleep(${SEGMENT_MS});
    }
    await opfs.writeJson([...dir, 'analysis.json'], analysis(songId, 'pending', null));
    return { tempo: basic.tempo, sections: basic.sections };
  },
  'an/stage-b': async ({ songId, dir, modelId }, { signal }) => {
    await turn('an', signal);
    await opfs.writeJson([...dir, 'analysis.json'], analysis(songId, 'done', modelId));
    return { followerRef: null };
  },
});`;

/** In the page and in its workers: the largest file that a createWritable() wrote, and how often a mix was decoded. */
function spies() {
  if (!globalThis.FileSystemFileHandle) return; // about:blank
  const seen = globalThis.__spies = { largest: 0, decodes: 0 };
  const channel = new BroadcastChannel('touch-import-spies');
  if (typeof document === 'object') channel.onmessage = (e) => { seen.largest = Math.max(seen.largest, e.data); };
  const real = FileSystemFileHandle.prototype.createWritable;
  FileSystemFileHandle.prototype.createWritable = async function (...args) {
    const stream = await real.apply(this, args);
    const write = stream.write.bind(stream);
    let bytes = 0;
    stream.write = (data) => {
      const part = data?.data ?? data;
      bytes += part?.size ?? part?.byteLength ?? part?.length ?? 0;
      seen.largest = Math.max(seen.largest, bytes);
      channel.postMessage(bytes);
      return write(data);
    };
    return stream;
  };
  const Offline = globalThis.OfflineAudioContext;
  if (!Offline) return;
  const { decodeAudioData } = Offline.prototype;
  Offline.prototype.decodeAudioData = function (...args) {
    seen.decodes += 1;
    return decodeAudioData.apply(this, args);
  };
}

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
  /** A page of the site without the app. */
  const BLANK = `${baseURL}test/browser/seed.js`;
  const requests = [];
  page.on('request', (r) => { if (r.url().includes('/_models/')) requests.push(r.url()); });

  /** A song of SONG_S seconds; each `hz` is another file. */
  const wav = (name, hz) => {
    const y = Float32Array.from({ length: SONG_S * 44100 }, (_, i) => 0.3 * Math.sin((2 * Math.PI * hz * i) / 44100));
    return { name, mimeType: 'audio/wav', buffer: Buffer.from(encodeWav([y, y], 44100, { format: 'pcm16' })) };
  };
  /** Open Songs with the stand-in, or null for the real worker; what it runs is in `window.__ran`, the workers in `window.__workers`. */
  const open = async (p = page, importWorker = standIn(baseURL)) => {
    await openSession(p, baseURL);
    await p.evaluate(async ([source, spy]) => {
      const { setWorkerFactory } = await import('/js/util/worker-pool.js');
      window.__ran = [];
      new BroadcastChannel('touch-import').onmessage = (e) => { window.__ran.push({ ...e.data, t: performance.now() }); };
      window.__workers = { made: {}, alive: [], most: 0 };
      const heavy = new Set(['import', 'separation', 'analysis']);
      setWorkerFactory((name, url) => {
        const w = window.__workers;
        const code = name === 'import' && source ? source : `(${spy})(); await import('${url}');`;
        const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })), { type: 'module', name });
        w.made[name] = (w.made[name] ?? 0) + 1;
        if (!heavy.has(name)) return worker;
        w.alive.push(name);
        w.most = Math.max(w.most, w.alive.length);
        const end = worker.terminate.bind(worker);
        worker.terminate = () => {
          w.alive.splice(w.alive.indexOf(name), 1);
          end();
        };
        return worker;
      });
    }, [importWorker, String(spies)]);
  };
  const job = (p = page) => p.evaluate(() => Object.values(window.__session.store.get('imports'))[0] ?? null);
  const label = (text, p = page) => p.waitForFunction((t) => [...document.querySelectorAll('#import-jobs [data-field="state"]')].some((x) => x.textContent === t), text, { timeout: 20000 });
  const segments = (p = page) => p.evaluate(() => window.__ran.filter((r) => 'segment' in r).map((r) => r.segment));
  const segment = (k, p = page) => p.waitForFunction((n) => window.__ran.some((r) => r.segment === n), k, { timeout: 30000 });
  const idle = async (p = page) => {
    await p.evaluate(() => window.__session.services.importer.whenIdle());
    return p.evaluate(() => window.__session.store.get('library').map((r) => [r.title, r.status]));
  };
  const pick = (file, p = page) => p.setInputFiles('#song-file', file);
  const row = (title) => `#library-rows tr:has(th span:text-is("${title}"))`;
  const waiting = (p = page) => p.evaluate(() => [...document.querySelectorAll('#library-continue li')].map((li) => ({
    text: li.querySelector('[data-field="text"]').textContent,
    buttons: [...li.querySelectorAll('wa-button:not([hidden])')].map((b) => b.textContent),
  })));
  const lockIsFree = (p = page) => p.evaluate(async () => !(await navigator.locks.query()).held.some((l) => l.name === 'equalization-heavy-work'));
  const clear = (p = page) => p.evaluate(async () => {
    const { importer, songs } = window.__session.services;
    await importer.cancelAll();
    for (const j of importer.jobs()) await importer.cancel(j.jobId);
    for (const r of importer.resumable()) if (r.inboxId) await importer.discard(r.inboxId);
    const { ok } = await songs.clearAll();
    if (!ok) throw new Error('the songs could not be removed');
    await importer.refreshLibrary();
  });
  /** Take away what an earlier run left in the profile, models included. */
  const wipe = async (p) => {
    await p.goto(BLANK);
    await p.evaluate(async () => {
      localStorage.clear();
      const root = await navigator.storage.getDirectory();
      for await (const name of root.keys()) await root.removeEntry(name, { recursive: true });
    });
  };

  await page.addInitScript(spies);
  await wipe(page);
  await open();

  await step('question', async () => {
    await pick(wav('first.wav', 110));
    await page.waitForSelector('#import-jobs [data-field="question"] wa-button', { timeout: 30000 });
    const shown = await page.evaluate(() => ({
      text: document.querySelector('#import-jobs [data-field="question-text"]').textContent,
      options: [...document.querySelectorAll('#import-jobs [data-field="question"] li')].map((li) => li.textContent),
      cancel: document.querySelector('#import-jobs wa-button[data-action="cancel-import"]').textContent,
      made: window.__workers.made.import ?? 0,
      wide: [...document.querySelectorAll('#import-jobs wa-card *')].filter((el) => el.getBoundingClientRect().right > innerWidth).length,
    }));
    same([shown.text, shown.cancel, shown.made, shown.wide], ['Session Musician has to download its models once.', 'Cancel', 0, 0], 'the question');
    check(/^Six stems \(\d+ MB\)$/.test(shown.options[0]) && /^Four stems \(\d+ MB\)Guitar and piano stay together in Other\.$/.test(shown.options[1]), `the answers: ${shown.options.join(' | ')}`);
    metrics.question = shown.options.join(' | ');
    await page.waitForTimeout(500);
    const inSight = () => page.evaluate(() => { const r = document.querySelector('#import-jobs [data-field="question"]').getBoundingClientRect(); return r.top >= 0 && r.bottom < innerHeight + 1; });
    check(await inSight(), 'the question is out of sight');
    check((await page.textContent(row('first'))).includes('Waiting for your answer below'), `the row: ${await page.textContent(row('first'))}`);
    await selectView(page, 'play');
    await page.evaluate(() => scrollTo(0, 0));
    await selectView(page, 'library');
    await page.waitForTimeout(500);
    check(await inSight(), 'the question is out of sight after a look at Play');
    same(requests, [], 'downloads before the answer');
  });

  await step('one worker', async () => {
    await page.press('#import-jobs wa-button[data-rung="cpu6"]', 'Enter');
    await segment(2);
    check(await page.evaluate(() => document.activeElement?.matches('#import-jobs h3')), 'the focus is not on the heading of the card after the answer');
    const card = await page.evaluate(() => {
      const el = document.querySelector('#import-jobs wa-card');
      return { note: el.querySelector('[data-field="note"]').textContent, open: !el.querySelector('[data-field="keep-open"]').hidden, state: el.querySelector('li[data-stage="separate"] [data-field="state"]').textContent };
    });
    same(card.note, 'You can play the full mix now: press Play beside the song.', 'the note');
    check(card.open && /^Segment \d of 8 · about \d+ s left$/.test(card.state), `the card: ${JSON.stringify(card)}`);
    same(await idle(), [['first', 'ready']], 'the library');
    same(await segments(), [0, 1, 2, 3, 4, 5, 6, 7], 'segments');
    const seen = await page.evaluate(async () => ({ most: window.__workers.most, made: window.__workers.made.import, ...window.__spies }));
    same([seen.most, seen.made, seen.decodes], [1, 1, 1], 'heavy workers at a time, import workers, decodes');
    check(seen.largest > 0 && seen.largest < 2 ** 20, `the largest file of a createWritable(): ${seen.largest} bytes`);
    metrics.largestWritable = seen.largest;
    same(await page.evaluate(async () => (await import('/js/storage/opfs.js')).list(['inbox'])), [], 'files left in the inbox');
  });

  // The answer for the steps below, when they run alone.
  await page.evaluate(() => localStorage.setItem('session.rung.v1', 'cpu6'));

  await step('hidden', async () => {
    await clear();
    await page.evaluate(() => { window.__ran.length = 0; });
    await pick(wav('hidden.wav', 120));
    await page.waitForFunction(() => window.__ran.some((r) => r.run === 0), null, { timeout: 30000 });
    await page.evaluate(() => window.__fakes.hide());
    await label('Paused in the background');
    await page.waitForTimeout(4 * SEGMENT_MS);
    same(await page.evaluate(() => window.__ran.filter((r) => 'run' in r).map((r) => r.run)), [0], 'runs of the analysis while hidden');
    await page.evaluate(() => window.__fakes.show());
    await segment(1);
    await page.evaluate(() => window.__fakes.hide());
    await label('Paused in the background');
    const ran = (await segments()).length;
    check(await lockIsFree(), 'a hidden page keeps the heavy lock');
    await page.waitForTimeout(4 * SEGMENT_MS);
    same((await segments()).length, ran, 'segments while hidden');
    await page.evaluate(() => window.__fakes.show());
    same(await idle(), [['hidden', 'ready']], 'the library');
    same(await segments(), [0, 1, 2, 3, 4, 5, 6, 7], 'segments');
  });

  await step('mixer', async () => {
    await clear();
    await page.evaluate(() => { window.__ran.length = 0; });
    await pick(wav('mixer.wav', 130));
    await segment(1);
    const turn = await page.evaluate(async () => {
      const { withHeavyLock } = await import('/shared/heavy-lock.js');
      const t0 = performance.now();
      let waited = false;
      window.__mixer = Promise.withResolvers();
      return new Promise((resolve) => {
        withHeavyLock('mixer-load', () => {
          resolve({ waited, ms: performance.now() - t0, open: window.__ran.at(-1) });
          return window.__mixer.promise;
        }, { onWait: () => { waited = true; } });
      });
    });
    check(turn.waited && turn.ms < 2 * SEGMENT_MS && 'segment' in turn.open, `the Mixer's turn: ${JSON.stringify(turn)}`);
    metrics.mixerWaitMs = Math.round(turn.ms);
    await label('Waiting for the Mixer');
    const ran = (await segments()).length;
    await page.waitForTimeout(4 * SEGMENT_MS);
    same((await segments()).length, ran, 'segments while the Mixer works');
    await page.evaluate(() => window.__mixer.resolve());
    same(await idle(), [['mixer', 'ready']], 'the library');
    same(await segments(), [0, 1, 2, 3, 4, 5, 6, 7], 'segments');
  });

  await step('forced end', async () => {
    await clear();
    await page.evaluate(() => { window.__ran.length = 0; });
    const { decodes } = await page.evaluate(() => window.__spies);
    await pick(wav('ended.wav', 140));
    await segment(2);
    await page.evaluate(async () => (await import('/js/util/worker-pool.js')).terminateWorker('import'));
    await page.waitForSelector(`${row('ended')} wa-button[data-action="resume"]:not([hidden])`, { timeout: 20000 });
    await page.tap(`${row('ended')} wa-button[data-action="resume"]`);
    await segment(7);
    same(await idle(), [['ended', 'ready']], 'the library');
    const begun = await page.evaluate(() => window.__ran.filter((r) => 'begun' in r).map((r) => r.begun));
    check(new Set(begun).size === SEGMENTS && begun.length <= SEGMENTS + 1, `segments that began: ${begun}`);
    same((await page.evaluate(() => window.__spies)).decodes, decodes + 1, 'decodes');
  });

  await step('closed page', async () => {
    /** The user goes to another app and closes the page there. */
    const closeAndOpen = async () => {
      await page.evaluate(() => window.__fakes.hide());
      await open();
    };
    await clear();
    // In the copy to the inbox or the decode: the file is offered again. The decode is held up, so that it is not over yet.
    await page.evaluate(() => { OfflineAudioContext.prototype.decodeAudioData = () => new Promise(() => {}); });
    await pick(wav('closed.wav', 150));
    await page.waitForFunction(() => Object.values(window.__session.store.get('imports'))[0]?.stage === 'decode', null, { timeout: 20000 });
    await page.waitForTimeout(500);
    await closeAndOpen();
    same(await waiting(), [{ text: '“closed” is not imported yet.', buttons: ['Continue', 'Remove'] }], 'closed in the decode');
    await page.tap('#library-continue wa-button[data-action="continue"]');
    // In stage A, in the separation: the song is there and its mix is used.
    await page.waitForSelector(`${row('closed')}`, { timeout: 20000 });
    same(await waiting(), [], 'the row after "Continue"');
    for (const k of [0, 3]) {
      await segment(k);
      await closeAndOpen();
      same(await waiting(), [], 'rows for a song that is not finished');
      check((await page.textContent(row('closed'))).includes('Import not finished. Resume to finish it.'), `the song: ${await page.textContent(row('closed'))}`);
      await page.tap(`${row('closed')} wa-button[data-action="resume"]`);
      await label('From this device');
      same((await page.evaluate(() => window.__spies)).decodes, 0, 'decodes after the mix was there');
    }
    await segment(7);
    same(await idle(), [['closed', 'ready']], 'the library');
  });

  await step('killed page', async () => {
    await clear();
    await pick(wav('killed.wav', 160));
    await segment(1);
    // A page that the system kills hears nothing: keep the record that `pagehide` would take back.
    const record = await page.evaluate(() => localStorage.getItem('equalization.attempts'));
    await page.goto(BLANK);
    await page.evaluate((r) => localStorage.setItem('equalization.attempts', r), record);
    await open();
    same(await waiting(), [{ text: '“killed”: This device ran out of memory while splitting.', buttons: ['Continue with the lighter model'] }], 'after a death in the separation');
    // Where the lighter model was the one, and there are no chords to play the full mix with.
    await page.evaluate(() => {
      const { importer } = window.__session.services;
      const real = importer.resumable;
      importer.resumable = () => real.call(importer).map((r) => ({ ...r, lighter: false }));
      return importer.refreshLibrary();
    });
    same(await waiting(), [{ text: '“killed”: This device ran out of memory while splitting.', buttons: ['Try again'] }], 'after a death with the lighter model');
    await page.evaluate(() => {
      const { importer } = window.__session.services;
      delete importer.resumable;
      return importer.refreshLibrary();
    });
    await page.tap('#library-continue wa-button[data-action="continue"]');
    await segment(7);
    same(await idle(), [['killed', 'ready']], 'the library');
    same(await page.evaluate(() => [window.__ran.find((r) => r.fetch)?.fetch, window.__session.store.get('library')[0].modelId, window.__spies.decodes]), ['cpu4', 'scnet4', 0], 'the lighter model, from the same mix');
    same(await waiting(), [], 'rows at the end');
  });

  await step('playing before Safari 27.3', async () => {
    const context = await launch();
    try {
      const p = await context.newPage();
      await p.addInitScript(() => { WebAssembly.validate = () => false; });
      await wipe(p);
      await p.evaluate(() => localStorage.setItem('session.rung.v1', 'cpu6'));
      await open(p);
      await p.evaluate(async () => {
        const { seedSong } = await import('/test/browser/seed.js');
        await seedSong(window.__session, { title: 'Seeded' });
      });
      for (const [i, name] of ['one', 'two'].entries()) {
        await pick(wav(`${name}.wav`, 200 + 10 * i), p);
        await p.waitForFunction((n) => window.__ran.filter((r) => r.segment === 1).length === n, i + 1, { timeout: 30000 });
        await p.tap(`${row('Seeded')} wa-button[data-action="open"]`);
        await p.waitForFunction(() => window.__session.services.session.loaded, null, { timeout: 20000 });
        await p.tap('#play-pause');
        await label('Paused while you play', p);
        const { status, songOpen } = await job(p);
        same([status, songOpen], ['paused', false], 'the job while the song plays');
        await p.waitForTimeout(1000);
        await p.tap('#play-pause');
        await p.evaluate(() => window.__session.services.importer.whenIdle()); // 10 s of quiet, then the rest
        await p.evaluate(() => { location.hash = '#session/library'; });
      }
      const r = await p.evaluate(() => ({
        library: window.__session.store.get('library').map((s) => s.status), made: window.__workers.made.import, most: window.__workers.most,
        segments: window.__ran.filter((x) => 'segment' in x).map((x) => x.segment),
      }));
      same(r, { library: ['ready', 'ready', 'ready'], made: 1, most: 1, segments: [0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 2, 3, 4, 5, 6, 7] }, 'two imports with playing in between');
      // Hidden in the last segment, after which the worker waits for nothing. The next import does not inherit that pause.
      await pick(wav('three.wav', 220), p);
      await p.waitForFunction(() => window.__ran.filter((x) => x.begun === 7).length === 3, null, { timeout: 30000 });
      await p.evaluate(() => window.__fakes.hide());
      await label('Paused in the background', p);
      await p.evaluate(() => window.__fakes.show());
      await idle(p);
      await pick(wav('four.wav', 230), p);
      await p.waitForFunction(() => window.__session.store.get('library').some((s) => s.title === 'four' && s.status === 'ready'), null, { timeout: 30000 });
      same(await p.evaluate(() => window.__workers.made.import), 1, 'import workers');
    } finally {
      await context.close();
    }
  });

  await step('small screens', async () => {
    await clear();
    const songId = await page.evaluate(async (title) => {
      const { seedSong } = await import('/test/browser/seed.js');
      await seedSong(window.__session, { title: 'Not Finished', state: 'stage-a' });
      return seedSong(window.__session, { title });
    }, SEEDED);
    await page.evaluate((id) => localStorage.setItem('session.open.v1', JSON.stringify({ songId: id, x: 4, at: Date.now() })), songId);
    for (const width of [320, 390, 744, 844]) {
      await page.setViewportSize({ width, height: 700 });
      for (const route of ['', '#session', '#session/library']) {
        const what = `${width} px, ${route || '/'}`;
        await page.goto('about:blank');
        await page.goto(new URL(route, baseURL).href);
        await page.waitForFunction(() => window.__session?.ready, null, { timeout: 30000 });
        await page.evaluate(() => window.__session.ready);
        await page.waitForSelector('#library-rows tr', { timeout: 20000 });
        await page.waitForFunction(() => !document.querySelector('#library-card :not(:defined)') && !document.documentElement.classList.contains('wa-cloak'), null, { timeout: 30000 });
        await page.waitForTimeout(300);
        const r = await page.evaluate(() => {
          const card = document.getElementById('library-card');
          const first = card.querySelector('#library-continue li');
          const things = [...card.querySelectorAll('#library-continue span[data-field], #library-rows th span, wa-button:not([hidden])')];
          const box = (el) => el.getBoundingClientRect();
          return {
            first: first?.querySelector('[data-field="text"]').textContent,
            above: Boolean(first) && box(first).top < box(card.querySelector('search')).top,
            count: things.length,
            outside: things.filter((el) => box(el).width === 0 || box(el).left < 0 || box(el).right > document.documentElement.clientWidth).map((el) => el.textContent),
            scrollers: [...card.querySelectorAll('wa-scroller')].filter((s) => { const c = s.shadowRoot.querySelector('#content'); return c.scrollWidth > c.clientWidth; }).length,
            under: [...card.querySelectorAll('#library-rows tr')].every((tr) => box(tr.querySelector('wa-button')).top >= box(tr.querySelector('th')).bottom),
            cut: [...card.querySelectorAll('#library-rows tr')].some((tr) => [...tr.querySelectorAll('wa-button:not([hidden])')].some((b) => box(b).left < box(tr).left)),
          };
        });
        same([r.first, r.above, r.outside, r.scrollers, r.under, r.cut], [`Continue with “${SEEDED}”`, true, [], 0, true, false], what);
        check(r.count >= 8, `${what}: only ${r.count} things`);
        check(await noSidewaysScroll(page), `${what}: the page scrolls sideways`);
      }
    }
    const roles = await page.evaluate(() => ['table', 'rowgroup', 'row', 'cell', 'rowheader'].map((r) => document.querySelectorAll(`#library-card [role="${r}"]`).length));
    same(roles, [1, 2, 3, 10, 2], 'roles of the table');
    await page.tap('#library-continue wa-button[data-action="continue"]');
    await page.waitForFunction((id) => window.__session.services.session.loaded && window.__session.store.get('song')?.songId === id && !document.getElementById('play').hidden, songId, { timeout: 20000 });
    same(await waiting(), [], 'the row once a song is open');
  });

  await step('storage', async () => {
    await open();
    await page.waitForFunction(() => document.getElementById('storage-use-text').textContent !== '', null, { timeout: 5000 });
    const r = await page.evaluate(() => ({
      meter: document.getElementById('storage-use').hidden, text: document.getElementById('storage-use-text').textContent,
      advice: document.getElementById('storage-advice').hidden ? '' : document.getElementById('storage-advice').textContent,
    }));
    check(r.meter && /^[\d.]+ \w+ used\.$/.test(r.text), `the storage: ${JSON.stringify(r)}`);
    same(r.advice, 'Safari may delete these songs if you do not visit for a week or more. Keep the original files.', 'the advice');
  });

  await step('real models', async () => {
    const context = await launch();
    try {
      const p = await context.newPage();
      await p.addInitScript(spies);
      await wipe(p);
      await open(p, null);
      await p.evaluate(() => { window.__errors = []; window.__session.bus.addEventListener('error', (e) => window.__errors.push(e.detail.message)); });
      const t0 = Date.now();
      await pick(path.join(SONGS, 'short', 'mix.wav'), p);
      await p.waitForSelector('#import-jobs [data-field="question"] wa-button', { timeout: 30000 });
      await p.tap('#import-jobs wa-button[data-rung="cpu4"]');
      const library = await idle(p);
      metrics.realImportS = Math.round((Date.now() - t0) / 1000);
      same([library, await p.evaluate(() => window.__errors)], [[['mix', 'ready']], []], 'the library and the errors');
      const seen = await p.evaluate(() => ({ most: window.__workers.most, ...window.__spies }));
      check(seen.most === 1 && seen.largest > 0 && seen.largest < 2 ** 20, `workers and files: ${JSON.stringify(seen)}`);
      const { stageB, stems } = await p.evaluate(async () => {
        const { songs } = window.__session.services;
        const [r] = window.__session.store.get('library');
        const m = await songs.get(r.songId);
        return { stageB: m.analysis.stageB, stems: m.separation.stems.length };
      });
      same([stageB, stems], ['done', 4], 'stage B and the stems');
    } finally {
      await context.close();
    }
  });

  return { ok: failures.length === 0, failures, metrics };
};
