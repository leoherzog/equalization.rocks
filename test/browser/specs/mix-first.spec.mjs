// A song before its stems exist, or without them (ARCHITECTURE.md §2.10, §5.1), on a phone:
// node tools/run-browser-tests.mjs mix-first
//
//  - A song that was never separated plays as one full mix: seek, sections, loop, tempo, count-in, all five cues, chords and
//    key. What needs the stems is off and says so, and an improvised run leaves its volume alone.
//  - An import finds the chords first. Then the song opens, plays and takes changes while it is separated, in one worker at a
//    time, and "Load them" brings the stems with everything that was changed.
//  - "Full mix only" instead of a model, and "Separate anyway" later.
//  - A song whose import was left says so. One without bars has equal parts, and a small phone says what it can do.
//
// Seeded songs, and a stand-in for the import worker that writes real files without a model. The last step runs the real one.

import path from 'node:path';
import { noSidewaysScroll, tap } from '../touch.mjs';
import { enabled, innerAttr, openSession, openSong, selectView, setChecked, setValue, toggleDetails, wantStep } from '../wa.mjs';

export const device = 'phone';
export const fakes = 'ios';
export const timeout = 420;

const SEGMENTS = 12;
const SEGMENT_MS = 250;
const NEEDS_STEMS = 'This needs the separated song.';
const NO_BARS = 'The bars of this song are not known.';
const NO_ANALYSIS = 'This device could not find the bars and chords of this song.';
const SONGS = process.env.SESSION_TESTSONGS || path.join(process.env.S || path.dirname(process.env.SESSION_PW), 'testsongs');

/** The import worker of the tests. It says on a channel what it ran. */
const standIn = (base) => `
import { serveRpc } from '${base}js/util/rpc.js';
import * as opfs from '${base}js/storage/opfs.js';
import { MODELS, modelOpfsPath } from '${base}js/contracts/models.js';
const ran = new BroadcastChannel('mix-first');
const basic = await (await fetch('${base}test/fixtures/analysis-basic.json')).json();
const sleep = (ms) => new Promise((go) => { setTimeout(go, ms); });
let held = false;
const change = async (dir, fn) => {
  const path = [...dir, 'analysis.json'];
  const a = fn(await opfs.readJson(path));
  await opfs.writeJson(path, a);
  return { ...a, followerRef: null };
};
/** What a real analysis leaves behind: the beats of the song and its models, here empty files of their size. */
const leave = async (dir) => {
  await opfs.writeFile([...dir, 'beat-logits.f32'], new Uint8Array(4));
  for (const id of ['beatthis', 'linkseg', 'chordmini', 'cqtplan']) {
    const path = modelOpfsPath(MODELS[id]);
    const { sha256, bytes } = MODELS[id];
    const f = await opfs.openSync(path, { create: true });
    f.truncate(bytes);
    f.close();
    await opfs.writeJson([...path.slice(0, -1), path.at(-1) + '.json'], { sha256, bytes });
  }
};
const chords = (a, modelId) => ({ ...a, chords: basic.chords, key: basic.key, jump: basic.jump,
  stageB: modelId === 'mix' ? 'pending' : 'done', intensity: modelId === 'mix' ? null : basic.intensity,
  inputs: { ...a.inputs, stemsModelId: modelId, models: { ...a.inputs.models, chordmini: basic.inputs.models.chordmini } } });
serveRpc(self, {
  'sep/fetch': async () => ({}),
  'sep/init': async () => ({}),
  'sep/release': async () => ({}),
  'an/init': async () => ({}),
  'an/throttle': async () => ({}),
  'sep/throttle': async ({ paused }) => { held = paused; return {}; },
  'an/stage-b': async ({ dir, modelId }) => {
    ran.postMessage({ chords: modelId });
    await leave(dir);
    return change(dir, (a) => chords(a, modelId));
  },
  'an/regrid': async ({ dir, modelId, user }) => {
    ran.postMessage({ regrid: modelId });
    return change(dir, (a) => ({ ...chords(a, modelId), gridFlags: { ...a.gridFlags, user: { meter: user.meter, tempoScale: user.tempoScale, downbeatShift: user.downbeatShift } },
      sections: a.sections.map((s, i) => (i ? s : { ...s, name: 'Edited' })) }));
  },
  'sep/separate': async ({ modelId, paths, frames }, { signal, emit }) => {
    const files = await Promise.all(Object.values(paths.stems).map((p) => opfs.openSync(p, { create: true })));
    try {
      for (const f of files) f.truncate(frames * 4);
      for (let k = (await opfs.readJson(paths.progress))?.done ?? 0; k < ${SEGMENTS}; k++) {
        while (held && !signal.aborted) await sleep(10);
        signal.throwIfAborted();
        await sleep(${SEGMENT_MS});
        await opfs.writeJson(paths.progress, { done: k + 1 });
        ran.postMessage({ segment: k });
        emit('sep/progress', { phase: held ? 'paused' : 'separate', segment: k + 1, segments: ${SEGMENTS} });
      }
    } finally {
      for (const f of files) f.close();
    }
    return { modelId, backend: 'wasm', segments: ${SEGMENTS}, rtf: 1, seconds: 1 };
  },
});`;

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

  /** Open Songs with the stand-in, or null for the real import worker, and a library of its own songs. */
  const open = async (p = page, importWorker = standIn(baseURL)) => {
    await openSession(p, baseURL);
    await p.evaluate(async (source) => {
      const { setWorkerFactory } = await import('/js/util/worker-pool.js');
      const ctx = window.__session;
      const { importer, songs } = ctx.services;
      await importer.cancelAll();
      for (const j of importer.jobs()) await importer.cancel(j.jobId);
      await songs.clearAll();
      await (await import('/js/storage/opfs.js')).remove(['models'], { recursive: true });
      await importer.refreshLibrary();
      ctx.settings.set('countIn', false);
      ctx.settings.set('modelPolicy', 'auto');
      localStorage.removeItem('session.rung.v1');
      window.__ran = [];
      new BroadcastChannel('mix-first').onmessage = (e) => { window.__ran.push(e.data); };
      window.__workers = { alive: 0, most: 0 };
      setWorkerFactory((name, url) => {
        const code = name === 'import' && source ? source : `await import('${url}');`;
        const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })), { type: 'module', name });
        if (!['import', 'separation', 'analysis'].includes(name)) return worker;
        const w = window.__workers;
        w.most = Math.max(w.most, ++w.alive);
        const end = worker.terminate.bind(worker);
        worker.terminate = () => { w.alive -= 1; end(); };
        return worker;
      });
      window.__edges = [];
      ctx.bus.addEventListener('edge-committed', (e) => window.__edges.push(e.detail.edge.kind));
    }, importWorker);
  };
  const seed = (title, state, p = page) => p.evaluate(async (o) => {
    const { seedSong } = await import('/test/browser/seed.js');
    return seedSong(window.__session, o);
  }, { title, state });
  /** A song whose analysis ended the page twice. */
  const seedWithoutBars = async (title, state) => {
    const id = await seed(title, state);
    await page.evaluate(async ([songId, error]) => {
      const { songs, importer } = window.__session.services;
      await (await import('/js/storage/opfs.js')).remove(songs.paths(songId).analysis);
      await songs.patch(songId, { analysis: { status: 'failed', stageB: 'failed', error } });
      await importer.refreshLibrary();
    }, [id, NO_ANALYSIS]);
    return id;
  };
  const text = (selector, p = page) => p.evaluate((s) => document.querySelector(s).textContent.trim(), selector);
  const row = (id) => `#library-rows tr[data-song-id="${id}"]`;
  const rowText = (id, p = page) => p.evaluate((s) => {
    const tr = document.querySelector(s);
    return [tr.querySelector('th').lastElementChild.textContent, ...[...tr.querySelectorAll('wa-button:not([hidden])')].filter((b) => !b.disabled).map((b) => b.textContent.trim())];
  }, row(id));
  const toSongs = async () => {
    if (!(await page.evaluate(() => location.hash === '#session/library'))) await selectView(page, 'library');
  };
  const place = () => page.evaluate(() => {
    const at = window.__session.services.session.position();
    return { x: at.x, state: at.state, bar: at.bar, section: at.section };
  });
  const moving = () => page.waitForFunction(() => window.__session.services.session.position()?.state === 'playing', null, { timeout: 15000 });
  const seekTo = async (x) => {
    await page.evaluate((to) => window.__session.services.session.seek(to), x);
    await page.waitForFunction((to) => Math.abs(window.__session.services.session.position().x - to) < 0.5, x, { timeout: 5000 });
  };
  const pause = async () => {
    await page.evaluate(() => window.__session.services.session.pause());
    await page.waitForFunction(() => !window.__session.services.session.playing, null, { timeout: 5000 });
  };
  /** The Stems card: its rows, its note and the offer. */
  const stems = (p = page) => p.evaluate(() => ({
    rows: [...document.querySelectorAll('#mixer-rows th')].map((th) => th.textContent.trim()),
    note: document.getElementById('mix-only-note').hidden ? '' : document.getElementById('mix-only-note').textContent,
    ready: !document.getElementById('stems-ready').hidden,
  }));
  /** No view may promise what never comes. */
  const saysAnalysing = () => page.evaluate(() => document.getElementById('app').textContent.match(/[^.]*(still analy|finishing analysis|analysing|analyzing)[^.]*/i)?.[0].trim() ?? '');

  await open();

  await step('a song that was never separated', async () => {
    const id = await seed('Only a Mix', 'mix-only');
    same(await rowText(id), ['Not separated. You can play the full mix.', 'Play', 'Separate anyway', 'Delete'], 'the row');
    // Switched on for a song that could follow; here they must do nothing.
    await page.evaluate(() => { for (const key of ['improvise', 'intensityFollow']) window.__session.settings.set(key, true); });
    await openSong(page, id);
    same(await stems(), { rows: ['Full mix'], note: 'This song is not separated. You can still loop, slow down and see the chords. “Separate anyway” under Songs splits it.', ready: false }, 'the Stems card');
    check(/^Only a Mix · 0:32 · 120 BPM · 4\/4 · C major$/.test(await text('#play-song-title')), `the title: ${await text('#play-song-title')}`);
    same(await page.evaluate(() => ['part-mute', 'intensity-follow', 'improvise'].map((i) => document.getElementById(i).disabled)), [true, true, false], 'what needs the stems is off');
    check(!(await page.isVisible('#band-intensity-row')), 'the intensity of the band shows without a band');
    same([await innerAttr(page, '#part-mute', 'aria-description'), await page.evaluate(() => document.getElementById('intensity-follow').hint), await text('#follow-warning-text')],
      [NEEDS_STEMS, NEEDS_STEMS, NEEDS_STEMS], 'the reasons');
    check(await noSidewaysScroll(page), 'the page scrolls sideways');

    // Play, seek, sections, loop.
    await tap(page, '#play-pause');
    await moving();
    same(await page.evaluate(() => { const m = window.__session.store.get('mix'); return Object.keys(m).map((k) => [k, m[k].mute, m[k].volDb]); }), [['other', false, 0]], 'the one track is heard');
    await tap(page, '#section-list li:nth-child(3) wa-button');
    await page.waitForFunction(() => window.__session.services.session.position().section === 2, null, { timeout: 8000 });
    await tap(page, '#loop-here');
    await seekTo(18);
    await page.waitForFunction(() => window.__edges.includes('loop') && window.__session.services.session.position().x < 14, null, { timeout: 8000 });
    await tap(page, '#loop-here');

    // The tempo, from end to end.
    for (const pct of [50, 150]) {
      await setValue(page, '#tempo', pct);
      await seekTo(4);
      await page.waitForTimeout(500);
      const from = await page.evaluate(() => { const at = window.__session.services.session.position(); return { x: at.x, rate: at.rate }; });
      const t0 = Date.now();
      await page.waitForTimeout(1500);
      const speed = ((await place()).x - from.x) / ((Date.now() - t0) / 1000);
      check(Math.abs(speed - pct / 100) < 0.08, `${pct} %: the song moves at ${speed.toFixed(2)}`);
    }
    await setValue(page, '#tempo', 100);
    await pause();

    // The count-in.
    await setChecked(page, '#count-in', true);
    await tap(page, '#play-pause');
    await page.waitForFunction(() => window.__session.services.session.position().state === 'count-in', null, { timeout: 5000 });
    await moving();
    await setChecked(page, '#count-in', false);

    // The cues, from the first verse.
    for (const cue of ['again', 'next', 'previous', 'vamp', 'out']) {
      await seekTo(6);
      await page.evaluate(() => window.__edges.splice(0));
      await tap(page, `#${cue === 'previous' ? 'quick-keys' : 'cue-buttons'} [data-cue="${cue}"]`);
      await page.waitForFunction((c) => window.__edges.includes(c), cue, { timeout: 20000 });
      if (cue === 'vamp') await tap(page, '#cue-buttons [data-cue="vamp"]');
      if (cue === 'out') break;
      await page.waitForFunction(() => !window.__session.store.get('cues').pending?.length, null, { timeout: 20000 });
    }
    same(await saysAnalysing(), '', 'a view waits for the analysis');
  });

  await step('an improvised run leaves the volume alone', async () => {
    await page.evaluate(() => { for (const key of ['improvise', 'intensityFollow']) window.__session.settings.set(key, true); });
    await openSong(page, await seed('Improvised', 'mix-only'));
    await page.evaluate(() => {
      const { session, improviser } = window.__session.services;
      window.__run = { gains: [], sections: new Set(), loudest: -Infinity, decisions: () => improviser.log.length };
      const set = session.engine.setIntensity.bind(session.engine);
      session.engine.setIntensity = (db, ...rest) => { window.__run.gains.push(db); return set(db, ...rest); };
    });
    await setValue(page, '#tempo', 150);
    await tap(page, '#play-pause');
    await moving();
    const seen = await page.evaluate(async () => {
      const { session } = window.__session.services;
      const run = window.__run;
      const mix = new Set();
      for (let n = 0; n < 250 && run.sections.size < 5; n++) {
        await new Promise((r) => { setTimeout(r, 100); });
        const at = session.position();
        if (at.state !== 'playing') break;
        run.sections.add(at.section);
        const { other } = window.__session.store.get('mix');
        mix.add(`${other.mute} ${other.volDb}`);
      }
      return { sections: [...run.sections].sort(), gains: run.gains, mix: [...mix], decisions: run.decisions() };
    });
    metrics.improvised = seen;
    check(seen.sections.length >= 4, `the run went through ${seen.sections.length} sections`);
    same([seen.gains.filter((g) => Object.values(g).some((db) => db !== 0)), seen.mix], [[], ['false 0']], 'changes of the volume, and the mix');
    await pause();
    await page.evaluate(() => { for (const key of ['improvise', 'intensityFollow']) window.__session.settings.set(key, false); });
  });

  await step('an import that was left', async () => {
    const id = await seed('Left', 'mix-only');
    await page.evaluate(async (songId) => {
      const { songs, importer } = window.__session.services;
      await songs.patch(songId, { separation: { status: 'none' } });
      await importer.refreshLibrary();
    }, id);
    await toSongs();
    same(await rowText(id), ['Import not finished. Resume to finish it. You can play the full mix.', 'Play', 'Resume', 'Delete'], 'the row');
    await openSong(page, id);
    same((await stems()).note, 'The import of this song is not finished. “Resume” under Songs makes the stems.', 'the note');
  });

  await step('the chords come first, then the stems of the open song', async () => {
    const id = await seed('Soon a Band', 'stage-a');
    await toSongs();
    same(await rowText(id), ['Import not finished. Resume to finish it.', 'Resume', 'Delete'], 'the row before');
    await page.evaluate(() => { localStorage.setItem('session.rung.v1', 'cpu6'); window.__ran.length = 0; });
    await tap(page, `${row(id)} wa-button[data-action="resume"]`);
    await enabled(page, `${row(id)} wa-button[data-action="open"]`);
    same(await page.evaluate(() => window.__ran.filter((r) => !('segment' in r))), [{ chords: 'mix' }], 'what ran before Play was on');
    same((await rowText(id))[0], 'Still importing. You can play the full mix.', 'the row while it is separated');
    await openSong(page, id);
    const open_ = await stems();
    same([open_.rows, open_.ready, /^The stems are made while the song is paused\./.test(open_.note)], [['Full mix'], false, true], 'the Stems card while the song is separated');

    // A long song lets no job go on beside it, and Play says so.
    await page.evaluate(async () => { window.__letGo = (await import('/shared/heavy-lock.js')).holdPlaying('session', 80 * 2 ** 20); });
    await page.waitForFunction(() => /^The stems wait while this song is open\. “Continue the import” under Songs /.test(document.getElementById('mix-only-note').textContent), null, { timeout: 5000 });
    same(await page.evaluate(() => document.querySelector('#import-jobs wa-button[data-action="go-on"]:not([hidden])')?.textContent), 'Continue the import', 'the button that the note names');
    await page.evaluate(() => window.__letGo());
    await page.waitForFunction(() => /^The stems are made while the song is paused\./.test(document.getElementById('mix-only-note').textContent), null, { timeout: 5000 });

    // The song stands: the job goes on beside it. It plays: the worker goes.
    const at = await page.evaluate(() => window.__ran.length);
    await page.waitForFunction((n) => window.__ran.length > n + 1, at, { timeout: 15000 });
    await tap(page, '#play-pause');
    await moving();
    await page.waitForFunction(() => window.__workers.alive === 0, null, { timeout: 10000 });
    const ran = await page.evaluate(() => window.__ran.length);
    await tap(page, '#section-list li:nth-child(2) wa-button');
    await page.waitForFunction(() => window.__session.services.session.position().section === 1, null, { timeout: 8000 });
    await tap(page, '#tempo-steps [data-tempo="-5"]');
    await page.waitForTimeout(1500);
    same(await page.evaluate(() => window.__ran.length), ran, 'what ran while the song played');
    await pause();

    // An edit of the bars changes the sections, also now.
    await toggleDetails(page, '#grid-tools', true);
    await page.waitForTimeout(500); // it grows
    await tap(page, '#grid-tools [data-grid="shift-forward"]');
    await page.waitForFunction(() => document.getElementById('section-0')?.textContent.includes('Edited'), null, { timeout: 40000 });
    same(await page.evaluate(() => window.__ran.find((r) => r.regrid)?.regrid), 'mix', 'the edit reads the chords from the mix');

    await tap(page, '#loop-here'); // a loop ends with the old bars

    // Nothing loads by itself.
    await page.waitForFunction(() => !document.getElementById('stems-ready').hidden, null, { timeout: 60000 });
    const before = await place();
    same(await stems(), { rows: ['Full mix'], note: '', ready: true }, 'the Stems card when the stems are done');
    const size = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 664 });
    same(await page.evaluate(async () => {
      const button = document.querySelector('#stems-ready wa-button');
      const seen = [];
      for (const y of [0, 400, 1000, document.documentElement.scrollHeight]) {
        scrollTo(0, y);
        await new Promise((go) => { setTimeout(go, 100); });
        const { x, y: top, width, height } = button.getBoundingClientRect();
        seen.push(document.elementFromPoint(x + width / 2, top + height / 2) === button);
      }
      return seen;
    }), [true, true, true, true], 'the offer is in sight from the top of the page to its end');
    await page.setViewportSize(size);
    await tap(page, '#stems-ready wa-button');
    await page.waitForFunction(() => window.__session.services.session.loaded && !window.__session.services.session.mixOnly, null, { timeout: 30000 });
    const after = await page.evaluate(async (songId) => {
      const { session, songs } = window.__session.services;
      const { analysis, user, separation } = await songs.get(songId);
      const { fromSection, toSection, enabled: on } = window.__session.store.get('loop');
      return {
        bar: session.position().bar, playing: session.playing, tempo: window.__session.store.get('transport').tempoPct, loop: [on, fromSection, toSection],
        first: session.grid.sections[0].name, shift: user.downbeatShift, stageB: [analysis.status, analysis.stageB, session.analysis.inputs.stemsModelId],
        stems: separation.stems.length, workers: window.__workers.most,
      };
    }, id);
    same(after, { bar: before.bar, playing: false, tempo: 95, loop: [true, 1, 1], first: 'Edited', shift: 1, stageB: ['done', 'done', 'htdemucs6s'], stems: 6, workers: 1 }, 'the song with its stems');
    check(await page.evaluate(() => document.activeElement?.id === 'play-pause'), 'the focus went with the offer');
    const card = await stems();
    same([card.rows.length, card.note, card.ready], [6, '', false], 'the Stems card at the end');
    check(!(await page.evaluate(() => document.getElementById('part-mute').disabled)), 'your part cannot be muted');
    same(await saysAnalysing(), '', 'a view waits for the analysis');
  });

  await step('the full mix instead of a model', async () => {
    const id = await seed('No Model', 'stage-a');
    await page.evaluate(() => localStorage.removeItem('session.rung.v1'));
    await toSongs();
    await tap(page, `${row(id)} wa-button[data-action="resume"]`);
    await page.waitForSelector('#import-jobs [data-field="question"] wa-button', { timeout: 20000 });
    const answers = await page.evaluate(() => [...document.querySelectorAll('#import-jobs [data-field="question"] wa-button')].map((b) => b.textContent.trim().replace(/ \(.*\)/, '')));
    same(answers, ['Six stems', 'Four stems', 'Full mix only'], 'the answers');
    const size = page.viewportSize();
    await page.setViewportSize({ width: 320, height: 568 });
    await page.waitForTimeout(300);
    check(await noSidewaysScroll(page), 'the page with the question scrolls sideways at 320 px');
    same(await page.evaluate(() => {
      const card = document.querySelector('#import-jobs wa-card').getBoundingClientRect();
      return [...document.querySelectorAll('#import-jobs [data-field="question"] wa-button')].filter((b) => b.getBoundingClientRect().right > card.right).map((b) => b.textContent);
    }), [], 'answers wider than the card');
    await page.setViewportSize(size);
    await tap(page, '#import-jobs [data-field="question"] li:last-child wa-button');
    await page.evaluate(() => window.__session.services.importer.whenIdle());
    await page.waitForFunction((s) => document.querySelector(s).textContent.includes('Not separated.'), row(id), { timeout: 10000 });
    same(await rowText(id), ['Not separated. You can play the full mix.', 'Play', 'Separate anyway', 'Delete'], 'the row');
    same(await page.evaluate((s) => window.__session.services.songs.get(s).then((m) => m.separation.status), id), 'skipped', 'the separation');
    check(!(await text('#library-continue')).includes('No Model'), 'the song waits for something');
    await page.evaluate(() => { window.__ran.length = 0; });
    await tap(page, `${row(id)} wa-button[data-action="resume"]`);
    await page.waitForSelector('#import-jobs [data-field="question"] wa-button', { timeout: 20000 });
    await tap(page, '#import-jobs [data-field="question"] li:first-child wa-button');
    await page.evaluate(() => window.__session.services.importer.whenIdle());
    same(await page.evaluate((s) => window.__session.store.get('library').find((r) => r.songId === s).status, id), 'ready', 'after "Separate anyway"');
  });

  await step('a song without bars', async () => {
    const id = await seedWithoutBars('No Bars', 'mix-only');
    same(await rowText(id), [`${NO_ANALYSIS} You can play the full mix.`, 'Play', 'Try again', 'Delete'], 'the row');
    await openSong(page, id);
    same((await stems()).note, 'This song is not separated. You can still loop and slow down. “Try again” under Songs looks for its bars and chords.', 'the note');
    same(await page.evaluate(() => [...document.querySelectorAll('#section-list wa-button')].map((b) => b.textContent.trim())), ['Part 1', 'Part 2'], 'the parts');
    same([await text('#play-song-title'), await text('#play-status')], ['No Bars · 0:32', NO_BARS], 'the title and the status');
    check(/^Part 1 · 0:00\.0 of 0:32$/.test(await text('#position-readout')), `the readout: ${await text('#position-readout')}`);
    same(await innerAttr(page, '#section-1', 'aria-description'), '0:16–0:32', 'the second part');
    same(await text('#cue-status'), 'Part 1', 'the place in the Cues card');
    const off = await page.evaluate(() => ['#cue-buttons [data-cue]', '#bar-steps > *', '#quick-keys [data-cue]', '#count-in', '#count-in-bars', '#grid-tools [data-grid]']
      .map((s) => [...document.querySelectorAll(s)].every((el) => el.disabled)));
    same(off, [true, true, true, true, true, true], 'the cues, the steps, the count-in and the grid are off');
    same([await innerAttr(page, '#cue-buttons [data-cue="next"]', 'aria-description'), ...await page.evaluate(() => ['count-in', 'improvise'].map((i) => document.getElementById(i).hint))],
      [NO_BARS, NO_BARS, NO_BARS], 'the reasons');
    check(await page.evaluate(() => document.getElementById('improvise').disabled), 'Improvise can be switched on');
    await page.keyboard.press('PageDown');
    await page.waitForTimeout(200);
    same(await text('#cue-status'), NO_BARS, 'what a pedal shows in the Cues card');
    await setValue(page, '#tempo', 80);
    await tap(page, '#play-pause');
    await moving();
    await tap(page, '#loop-here');
    await seekTo(14.5);
    await page.waitForFunction(() => window.__edges.at(-1) === 'loop' && window.__session.services.session.position().x < 10, null, { timeout: 10000 });
    await pause();
    // The next song has all of it again.
    await openSong(page, await seed('With Bars', 'mix-only'));
    same(await page.evaluate(() => [...document.querySelectorAll('#cue-buttons [data-cue], #count-in, #count-in-bars, #improvise')].filter((el) => el.disabled).length), 0, 'controls that stay off');
    same(await innerAttr(page, '#cue-buttons [data-cue="next"]', 'aria-description'), null, 'the reason that stays');
  });

  await step('the stems of a song without bars', async () => {
    const id = await seedWithoutBars('Stems without Bars', 'stage-a');
    await page.evaluate(() => localStorage.setItem('session.rung.v1', 'cpu6'));
    await openSong(page, id);
    await toSongs();
    await tap(page, `${row(id)} wa-button[data-action="resume"]`);
    await page.evaluate(() => window.__session.services.importer.whenIdle());
    await selectView(page, 'play');
    same(await stems(), { rows: ['Full mix'], note: '', ready: true }, 'the Stems card when the stems are done');
    await tap(page, '#stems-ready wa-button');
    await page.waitForFunction(() => window.__session.services.session.loaded && !window.__session.services.session.mixOnly, null, { timeout: 30000 });
    same([(await stems()).rows.length, await page.evaluate(() => window.__session.services.session.noBars)], [6, true], 'the song with its stems');
  });

  await step('the page is closed and comes back', async () => {
    const id = await seed('Back Again', 'mix-only');
    await openSong(page, id);
    await tap(page, '#play-pause');
    await moving();
    await seekTo(10);
    await pause();
    const before = await place();
    await page.reload();
    await page.waitForFunction(() => window.__session?.services.session?.loaded, null, { timeout: 30000 });
    same(await page.evaluate(() => { const { session } = window.__session.services; return [session.songId, session.mixOnly, session.playing]; }), [id, true, false], 'the song in Play');
    check(Math.abs((await place()).x - before.x) < 0.1, `its place: ${(await place()).x}, before ${before.x}`);
    await open();
  });

  await step('a phone that separates nothing by itself', async () => {
    const context = await launch({ fakes: 'android-small' });
    try {
      const p = await context.newPage();
      await open(p);
      const id = await seed('Small Phone', 'stage-a', p);
      await tap(p, `${row(id)} wa-button[data-action="resume"]`);
      await p.waitForSelector('#import-jobs [data-field="question"] wa-button', { timeout: 20000 });
      metrics.smallPhone = await p.evaluate(() => document.querySelector('#import-jobs [data-field="question"]').textContent.replace(/\s+/g, ' ').trim());
      await tap(p, '#import-jobs [data-field="question"] li:last-child wa-button');
      await enabled(p, `${row(id)} wa-button[data-action="open"]`);
      await openSong(p, id);
      await p.evaluate(() => window.__session.services.importer.whenIdle());
      await p.waitForFunction(() => /does not separate songs by itself/.test(document.getElementById('mix-only-note').textContent), null, { timeout: 10000 });
      same(await stems(p), {
        rows: ['Full mix'],
        note: 'This device does not separate songs by itself. You can still loop, slow down and see the chords. “Separate anyway” under Songs tries four stems. A computer can make them too: save the song there as a file and open it here.',
        ready: false,
      }, 'the Stems card');
      check(await noSidewaysScroll(p), 'the page scrolls sideways');
    } finally {
      await context.close();
    }
  });

  await step('real models', async () => {
    const context = await launch();
    try {
      const p = await context.newPage();
      await open(p, null);
      const t0 = Date.now();
      await p.setInputFiles('#song-file', path.join(SONGS, 'short', 'mix.wav'));
      await p.waitForSelector('#import-jobs [data-field="question"] wa-button', { timeout: 30000 });
      await tap(p, '#import-jobs wa-button[data-rung="cpu4"]');
      await p.waitForFunction(() => window.__session.store.get('library')[0]?.mixReady, null, { timeout: 120000 });
      metrics.realMixS = Math.round((Date.now() - t0) / 1000);
      const early = await p.evaluate(async () => {
        const { songs } = window.__session.services;
        const [r] = window.__session.store.get('library');
        const a = await songs.loadAnalysis(r.songId);
        return { id: r.songId, status: r.status, modelId: r.modelId, chords: new Set(a.chords.beatChord).size > 2, jump: Boolean(a.jump), from: a.inputs.stemsModelId, stageB: a.stageB };
      });
      const { id, ...mix } = early;
      same(mix, { status: 'importing', modelId: null, chords: true, jump: true, from: 'mix', stageB: 'pending' }, 'the analysis before the separation');
      await openSong(p, id);
      await tap(p, '#loop-here');
      await tap(p, '#tempo-steps [data-tempo="-5"]');
      await p.waitForFunction(() => !document.getElementById('stems-ready').hidden, null, { timeout: 180000 });
      await tap(p, '#stems-ready wa-button');
      await p.waitForFunction(() => window.__session.services.session.loaded && !window.__session.services.session.mixOnly, null, { timeout: 30000 });
      same(await p.evaluate(() => {
        const { session } = window.__session.services;
        const { inputs, stageB } = session.analysis;
        return [session.stems.length, inputs.stemsModelId, stageB, window.__session.store.get('loop').enabled, window.__session.store.get('transport').tempoPct, window.__workers.most];
      }), [4, 'scnet4', 'done', true, 95, 1], 'the song with its stems');
    } finally {
      await context.close();
    }
  });

  return { ok: failures.length === 0, failures, metrics };
};
