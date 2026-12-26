// bench spec (ARCHITECTURE.md §10.2–10.4, §13.1): a fixed-rate take through the real bench UI on
// `basic`, its files, its score, its replay, and the Self-tests card.
//
//   node tools/run-browser-tests.mjs bench --profile b2-bench
//
// Setup (test hooks only, no getUserMedia, §13.1):
//   - `basic` is seeded into OPFS with its truth stems under the HTDemucs names and its truth analysis, then
//     `importer.repair()` writes the follower reference from the guitar stem (the separated guitar of the synthetic
//     songs is near silent).
//   - The instrument is the truth guitar stem made into a different "player": tanh drive 4 and −4 dB, then a
//     60 ms DelayNode (the simulated round trip), into a mono GainNode given to `input.setTestSource`. It starts at
//     the run's tStart + 60 ms at song position 8 s (bar 4), so it plays in time with what the band emits:
//     g(tCap) = a_engine(tCap − RT) holds by construction.
//   - Calibration injected for the test source's key: {method: 'cable', rttFrames: 2646 (60 ms), engineOffsetMs: 0}.
// Checks: the take starts at bar 4 and covers ≥ 8 bars of guitar (≥ 18 s); every take file exists
// including control.json; mic.f32 and back.f32 hold exactly `frames` samples; gaps are listed; score.json's median
// error ≤ 100 ms; a replay reproduces follower.json exactly and two replays are identical; the Results card lists
// the take and Show fills the detail list and the plot; the Self-tests card runs `istft` and a one-row benchmark
// and shows their rows; no alerts or EV.ERROR.
// Web Awesome: the controls are wa-select / wa-radio-group / wa-button hosts, set through wa.mjs
// (setValue, enabled); #take-progress counts 0 to 100; a running take can be cancelled (takes.cancel, which leaving
// the tab calls) and leaves no files; a self-test shows a wa-spinner on its button and a wa-tag status, and a
// second click while it runs still arrives and gives a "Refused" row.
// On an iPhone (fakes, a phone's window, a seeded song): the takes fit the screen, each value with its name; the field of
// the feel offset asks for no keyboard without a minus sign; the pace of a separation that ended has its row.
// Follow mode and the output device:
//   - a follow-mode take of 3 minutes (sections 1–4 of `basic` looped, the "player" looping the same span in time
//     with the band): the follower worker's control log, as `fol/record` returns it, stays ≤ 5 MB per minute (the
//     follow service now forwards only the changed part of each time map; before, about 34 MB per minute), and a
//     replay is still identical to the recording;
//   - the output device changes after calibrating: a new output in Settings re-keys the calibration (follow mode
//     switches off and refuses until that output has a calibration, then uses it); "System default" turning into
//     another device (a different output name, or a different output delay) switches follow mode off and refuses with
//     a clear message. The browser's device switch itself is stubbed (`setSinkId`, `enumerateDevices`,
//     `outputLatency`): a headless browser has no second output.

import fs from 'node:fs';
import path from 'node:path';
import { openSession, wantStep, setValue, enabled, toggleDetails } from '../wa.mjs';
import { noSidewaysScroll } from '../touch.mjs';

export const timeout = 900;

const scratch = process.env.S || (process.env.SESSION_PW ? path.dirname(process.env.SESSION_PW) : '');
const SHOTS = scratch ? path.join(scratch, 'b2', 'shots') : null;
const RT_FRAMES = 2646;
const X0 = 8; // bar 4 of basic (120 BPM, 2 s bars)
const COVER_S = 18; // at least 8 bars of guitar plus a margin
const FOLLOW_TAKE_S = 180; // The follow-mode take
const LOOP = { fromSection: 1, toSection: 4, x0: 8, x1: 72 }; // Verse 1 … Chorus 2 of basic

export default async ({ page, baseURL, log, launch }) => {
  const failures = [];
  const metrics = {};
  const metric = (name, value) => { metrics[name] = value; };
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
  const shot = async (name) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }).catch(() => {});
  };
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

  await openSession(page, baseURL, 'bench');
  await page.evaluate(() => {
    window.__ev = [];
    for (const type of ['error', 'transport']) {
      window.__session.bus.addEventListener(type, (e) => window.__ev.push({ type, message: e.detail?.message, state: e.detail?.state }));
    }
  });

  await step('the bench view is bound', async () => {
    const r = await page.evaluate(() => ({
      take: document.getElementById('take-card').hidden, results: document.getElementById('results-card').hidden,
      selftests: document.getElementById('selftests').hidden, features: window.__session.features,
    }));
    metric('view', { takeHidden: r.take, resultsHidden: r.results, selftestsHidden: r.selftests });
    check(!r.take && !r.results && !r.selftests, `bench cards: ${JSON.stringify(r)}`);
    check(r.features['./bench/takes.js'] === 'loaded' && r.features['./ui/bench-view.js'] === 'loaded', `features ${JSON.stringify(r.features)}`);
  });

  // ---- seed `basic` with its truth stems; stage B through importer.repair -------------------------------
  let songId = null;
  await step('seed basic (truth stems) and prepare the follower reference', async () => {
    const r = await page.evaluate(async () => {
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
      // A full run shares one origin (and OPFS) across specs: drop a `basic` an earlier spec left.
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
      await S.services.importer.refreshLibrary?.();
      const rep = await S.services.importer.repair(id);
      const m = await songs.get(id);
      return { id, rep, followerRefs: m.followerRefs.length, stageB: m.analysis.stageB };
    });
    songId = r.id;
    metric('seed', { ran: r.rep.ran, stageB: r.stageB, followerRefs: r.followerRefs });
    check(r.stageB === 'done' && r.followerRefs === 1, `repair: ${JSON.stringify(r)}`);
    await page.evaluate((id) => window.__session.services.session.open(id), songId);
    await until(() => {
      const s = window.__session.services.session;
      return s.loaded && !s.busy && window.__session.store.get('song')?.songId;
    }, null, 60000, 'the song to load');
  });

  // ---- the "player" and the calibration --------------------------------------------------------------------
  await step('instrument test source (driven, −4 dB, 60 ms late) and an injected calibration', async () => {
    const r = await page.evaluate(async ({ rttFrames }) => {
      const S = window.__session;
      const ac = await S.getAudioContext();
      if (ac.state !== 'running') await ac.resume();
      const { decodeWav } = await import('/js/dsp/wav.js');
      const w = decodeWav(await (await fetch('/_testsongs/basic/stems/guitar.wav')).arrayBuffer());
      const n = w.channels[0].length;
      const buf = new AudioBuffer({ length: n, sampleRate: w.sampleRate, numberOfChannels: 1 });
      const mono = buf.getChannelData(0);
      for (let i = 0; i < n; i++) mono[i] = 0.5 * (w.channels[0][i] + w.channels[1][i]);
      window.__liveBuf = buf;
      const curve = new Float32Array(4096);
      for (let i = 0; i < curve.length; i++) { const x = (2 * i) / (curve.length - 1) - 1; curve[i] = Math.tanh(4 * x) / Math.tanh(4); }
      window.__drive = new WaveShaperNode(ac, { curve, oversample: '2x' });
      window.__gain = new GainNode(ac, { gain: 10 ** (-4 / 20) });
      window.__delay = new DelayNode(ac, { maxDelayTime: 1, delayTime: rttFrames / ac.sampleRate });
      window.__liveIn = new GainNode(ac, { gain: 1, channelCount: 1, channelCountMode: 'explicit' });
      window.__drive.connect(window.__gain).connect(window.__delay).connect(window.__liveIn);
      S.services.input.setTestSource(window.__liveIn);
      S.settings.set('headphones', false);
      const { makeCalibration, saveCalibration } = await import('/js/audio/calibrate.js');
      const c = makeCalibration({
        method: 'cable', rttFrames, sampleRate: ac.sampleRate, runs: 5, psr: 50, renderQuantumSize: ac.renderQuantumSize ?? 128,
        baseLatency: ac.baseLatency, outputLatency: ac.outputLatency, engineOffsetMs: 0, loopChannel: 1, headphones: false,
        inputLabel: S.store.get('input').label, sinkId: '',
      });
      saveCalibration(c);
      const cal = S.services.calibration.refresh();
      return { granted: S.store.get('input').granted, cal: { rttFrames: cal?.rttFrames, key: S.services.calibration.key } };
    }, { rttFrames: RT_FRAMES });
    metric('calibration', r.cal);
    check(r.granted && r.cal.rttFrames === RT_FRAMES, `input/calibration: ${JSON.stringify(r)}`);
  });

  // ---- 1. a fixed-rate take from bar 4 through the UI -------------------------------------------------------
  let take = null;
  await step('fixed-rate take on basic from bar 4 through #take-record', async () => {
    // Choose the song, fixed mode, 100 %; play from bar 4 with the song's count-in. The song list is filled
    // asynchronously (setOptions), so its option is waited for first.
    await page.waitForFunction((id) => document.querySelector(`#take-song wa-option[value="${id}"]`), songId, { timeout: 10000 });
    await setValue(page, '#take-song', songId);
    await setValue(page, '#take-mode', 'fixed');
    await setValue(page, '#take-rate', '1');
    const form = await page.evaluate(() => ({
      song: document.getElementById('take-song').value, mode: document.getElementById('take-mode').value,
      rate: document.getElementById('take-rate').value, rateDisabled: document.getElementById('take-rate').disabled,
    }));
    metric('take.form', form);
    check(form.song === songId && form.mode === 'fixed' && form.rate === '1' && form.rateDisabled === false, `take form ${JSON.stringify(form)}`);
    await enabled(page, '#take-record');
    await page.evaluate(async ({ x0, rtFrames }) => {
      const S = window.__session;
      await S.services.session.seek(x0, { quantize: 'none' });
      const eng = S.services.session.engine;
      window.__run = null;
      eng.addEventListener('run-start', (e) => {
        window.__run = { ...e.detail };
        const src = new AudioBufferSourceNode(eng.context, { buffer: window.__liveBuf });
        src.connect(window.__drive);
        src.start(e.detail.tStart, e.detail.x0);
        window.__src = src;
      }, { once: true });
      window.__rtS = rtFrames / eng.context.sampleRate;
    }, { x0: X0, rtFrames: RT_FRAMES });
    await page.click('#take-record');
    await until(() => window.__session.services.takes.status.recording && window.__run, null, 30000, 'recording and the run start');
    const run = await page.evaluate(() => window.__run);
    metric('take.run', run);
    check(Math.abs(run.x0 - X0) < 1e-6, `the run starts at x0 = ${run.x0}`);
    await sleep(1500);
    await shot('01-recording');
    const live = await page.evaluate(() => {
      const b = document.getElementById('take-record');
      return {
        readout: document.getElementById('take-readout').textContent, button: b.textContent, disabled: b.disabled, loading: b.loading,
        progress: document.getElementById('take-progress').value, songDisabled: document.getElementById('take-song').disabled,
        modeDisabled: document.getElementById('take-mode').disabled, rateDisabled: document.getElementById('take-rate').disabled,
      };
    });
    metric('take.liveReadout', live);
    check(/^Recording/.test(live.readout) && live.button === 'Stop take', `live readout ${JSON.stringify(live)}`);
    check(live.disabled === false && live.loading === false, `the record button stops the take while recording: ${JSON.stringify(live)}`);
    // wa-progress-bar counts 0 to 100 (setProgress takes a fraction).
    check(live.progress > 0 && live.progress <= 100, `take progress ${live.progress} (0 to 100)`);
    check(live.songDisabled && live.modeDisabled && live.rateDisabled, `the form is locked while recording: ${JSON.stringify(live)}`);
    // Until the band has played COVER_S + 1 s past bar 4, then Stop.
    await until(({ x }) => window.__session.services.session.engine.xAtT(window.__session.services.session.engine.context.currentTime) >= x, { x: X0 + COVER_S + 1 }, 60000, 'the take to cover 8+ bars');
    await page.click('#take-record');
    await until(() => {
      const t = window.__session.services.takes.status;
      return !t.recording && !t.busy && document.querySelector('#results-rows tr');
    }, null, 60000, 'the take to be saved and listed');
    await page.evaluate(() => { try { window.__src.stop(); } catch { /* ended */ } });
    take = await page.evaluate(async () => {
      const S = window.__session;
      const rows = await S.services.takes.list();
      const t = rows[0];
      const parts = await S.services.takes.load(t.takeId);
      const { list, fileSize } = await import('/js/storage/opfs.js');
      const files = await list(['takes', t.takeId]);
      return {
        takeId: t.takeId, rows: rows.length, files: files.map((f) => [f.name, f.size]),
        meta: { ...parts.meta, followerGrid: undefined, settings: undefined, calibration: { rttFrames: parts.meta.calibration.rttFrames } },
        micBytes: await fileSize(['takes', t.takeId, 'mic.f32']), backBytes: await fileSize(['takes', t.takeId, 'back.f32']),
        control: { n: parts.control.length, ops: [...new Set(parts.control.map((c) => c.op))], first: parts.control[0] },
        updates: parts.follower.length, controller: parts.controller.length, cues: parts.cues.length,
        engine: { segments: parts.engine.segments.length, xsegs: parts.engine.xsegs.length, edges: parts.engine.edges.length, runs: parts.engine.runs, clicks: parts.engine.clicks.length },
        score: parts.score,
        readout: document.getElementById('take-readout').textContent,
        progress: document.getElementById('take-progress').value,
        button: document.getElementById('take-record').textContent,
      };
    });
    metric('take.id', take.takeId);
    metric('take.files', take.files);
    metric('take.meta', take.meta);
    metric('take.control', take.control);
    metric('take.engine', take.engine);
    metric('take.counts', { updates: take.updates, controllerTicks: take.controller, cues: take.cues });
    metric('take.readoutAfterStop', take.readout);
    check(take.progress === 100 && take.button === 'Record take', `after the stop: progress ${take.progress}, button ${take.button}`);
    const names = take.files.map((f) => f[0]);
    for (const f of ['meta.json', 'mic.f32', 'back.f32', 'engine.json', 'follower.json', 'control.json', 'controller.json', 'cues.json', 'score.json', 'follower-state.bin']) {
      check(names.includes(f), `take file ${f} missing (${names.join(', ')})`);
    }
    const m = take.meta;
    check(m.complete === true && m.mode === 'fixed' && m.rate0 === 1, `meta mode/rate/complete ${JSON.stringify({ mode: m.mode, rate0: m.rate0, complete: m.complete })}`);
    check(m.songId === songId, 'meta.songId');
    check(take.micBytes === 4 * m.frames, `mic.f32 ${take.micBytes} B ≠ 4 × frames ${m.frames}`);
    check(take.backBytes === 4 * m.frames, `back.f32 ${take.backBytes} B ≠ 4 × frames ${m.frames}`);
    check(Array.isArray(m.gaps), 'meta.gaps listed');
    check(Number.isInteger(m.firstFrame) && m.firstFrame > 0, `firstFrame ${m.firstFrame}`);
    const durS = m.frames / m.sampleRate;
    metric('take.durationS', Number(durS.toFixed(2)));
    check(durS >= COVER_S, `take ${durS} s < ${COVER_S} s`);
    check(take.control.n > 0 && take.control.ops.includes('start') && take.control.ops.includes('timemap'), `control.json ${JSON.stringify(take.control)}`);
    check(take.updates > 50 * COVER_S, `follower.json has ${take.updates} updates`);
  });

  // ---- 2. the score ------------------------------------------------------------------------------------------
  if (take?.score) {
    await step('score.json: median error ≤ 100 ms over the guitar', async () => {
      const s = take.score;
      const a = s.alignment;
      const r = (v) => (Number.isFinite(v) ? Number((v * 1000).toFixed(1)) : v);
      metric('score', {
        gtSource: s.gtSource, field: s.field, frames: s.frames, medianMs: r(a.median), meanMs: r(a.mean), p95Ms: r(a.p95), maxMs: r(a.max),
        biasMs: r(a.bias), pct50: a.pct50, pct100: a.pct100, pctBeat: a.pctBeat, ladder: a.ladder, beatTol: a.beatTol, aaeMs: r(a.aae), maeMs: r(a.mae),
        lostRate: a.lostRate, offBeatSpans: s.offBeatSpans, tempo: s.tempo, relocations: s.relocations, falseRelocationsPerHour: s.falseRelocationsPerHour, audio: s.audio, latency: s.latency,
      });
      check(s.gtSource === 'fixed', `ground truth ${s.gtSource}`);
      check(s.frames >= 50 * 15, `${s.frames} scored frames (gate-open, run)`);
      check(a.median <= 0.1, `median error ${(a.median * 1000).toFixed(1)} ms > 100 ms`);
      // The scored frames cover at least 8 bars of guitar: from bar 4's entry for ≥ 16 s of the run.
      const span = await page.evaluate(async (takeId) => {
        const { scoreParts, readTake } = await import('/js/bench/takes.js');
        const parts = await readTake(takeId);
        const { plot } = await scoreParts(parts);
        return { t0: plot.t[0], t1: plot.t[plot.t.length - 1], n: plot.t.length };
      }, take.takeId);
      metric('score.span', span);
      check(span.t1 - span.t0 >= 16, `scored span ${(span.t1 - span.t0).toFixed(1)} s < 16 s (8 bars)`);
    });
  }

  // ---- 3. replay ---------------------------------------------------------------------------------------------
  if (take) {
    await step('replay reproduces follower.json exactly; two replays are identical', async () => {
      const r = await page.evaluate(async (takeId) => {
        const { replayTake } = await import('/js/bench/replay.js');
        const { encodeJson } = await import('/js/bench/takes.js');
        const a = await replayTake(takeId);
        const b = await replayTake(takeId, { options: { chunk: 1000 } });
        return {
          identical: a.identical, compared: a.compared, firstDiff: a.firstDiff, ms: Math.round(a.ms), n: a.updates.length,
          twoEqual: encodeJson(a.updates) === encodeJson(b.updates), secondIdentical: b.identical,
          medianMs: Number((a.metrics.alignment.median * 1000).toFixed(1)), relocations: a.relocations,
        };
      }, take.takeId);
      metric('replay', r);
      check(r.identical && r.compared === take.updates && r.n === take.updates, `replay vs follower.json: ${JSON.stringify(r)}`);
      check(r.twoEqual && r.secondIdentical, 'two replays (8192- and 1000-sample chunks) differ');
    });

    await step('Results card: the row, Show (detail and plot), Replay through the UI', async () => {
      const sel = `#results-rows tr[data-take="${take.takeId}"]`;
      const group = await page.evaluate((s) => document.querySelector(`${s} wa-button-group`)?.label, sel);
      check(group === `Take ${take.takeId}`, `the row's actions are named by the take: ${group}`);
      await page.click(`${sel} wa-button[data-action="show"]`);
      await until(() => document.querySelectorAll('#result-detail dt').length > 5, null, 20000, 'the result detail');
      const r = await page.evaluate((s) => {
        const row = document.querySelector(s);
        const f = (k) => row.querySelector(`[data-field="${k}"]`).textContent;
        const c = document.getElementById('error-plot');
        const g = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let painted = 0;
        for (let i = 3; i < g.length; i += 4) if (g[i]) painted++;
        return {
          median: f('median'), p95: f('p95'), worst: f('worst'), lost: f('lost'), tempo: f('tempo'), song: f('song'),
          detail: [...document.querySelectorAll('#result-detail dt')].map((d) => d.textContent), plot: { w: c.width, h: c.height, painted },
        };
      }, sel);
      metric('results.row', r);
      check(/ms$/.test(r.median) && r.song === 'basic', `row ${JSON.stringify(r)}`);
      check(r.detail.includes('Median error') && r.detail.includes('Ladder'), `detail ${r.detail.join(', ')}`);
      check(r.plot.w > 0 && r.plot.painted > 100, `plot ${JSON.stringify(r.plot)}`);
      // The plot draws in both themes: the view redraws it 300 ms after wa-dark changes, with the theme's tokens.
      const plotPixels = () => page.evaluate(() => {
        const c = document.getElementById('error-plot');
        const g = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let painted = 0;
        const colours = new Set();
        for (let i = 0; i < g.length; i += 4) if (g[i + 3] > 200) { painted++; colours.add(`${g[i]},${g[i + 1]},${g[i + 2]}`); }
        return { painted, colours: [...colours].sort().join(';') };
      });
      const startDark = await page.evaluate(() => document.documentElement.classList.contains('wa-dark'));
      const themed = {};
      for (const dark of [false, true]) {
        await page.evaluate((d) => document.documentElement.classList.toggle('wa-dark', d), dark);
        await sleep(900); // the kit's colour transitions, then the view's 300 ms redraw delay
        themed[dark ? 'dark' : 'light'] = await plotPixels();
        if (scratch) {
          fs.mkdirSync(path.join(scratch, 'shots'), { recursive: true });
          await page.locator('#error-plot').screenshot({ path: path.join(scratch, 'shots', `z5-plot-${dark ? 'dark' : 'light'}.png`) }).catch(() => {});
        }
      }
      await page.evaluate((d) => document.documentElement.classList.toggle('wa-dark', d), startDark);
      await sleep(900);
      metric('results.plotThemes', { light: themed.light.painted, dark: themed.dark.painted });
      check(themed.light.painted > 100 && themed.dark.painted > 100, `plot painted in light ${themed.light.painted}, dark ${themed.dark.painted}`);
      check(themed.light.colours !== themed.dark.colours, 'the plot kept the same colours after the theme changed');
      await page.click(`${sel} wa-button[data-action="replay"]`);
      await until(() => [...document.querySelectorAll('#result-detail dt')].some((d) => d.textContent === 'Replay'), null, 30000, 'the replay detail');
      const rep = await page.evaluate(() => {
        const dts = [...document.querySelectorAll('#result-detail dt')];
        const i = dts.findIndex((d) => d.textContent === 'Replay');
        return dts[i].nextElementSibling.textContent;
      });
      metric('results.replay', rep);
      check(/^identical/.test(rep), `UI replay: ${rep}`);
      await shot('02-results');
    });
  }

  // ---- 3b. a running take is cancelled (decision 5: leaving the tab calls takes.cancel) -----------------------------
  await step('cancel a running take: discarded with no files, announced, the form unlocked', async () => {
    await setValue(page, '#take-mode', 'fixed');
    await page.evaluate((x0) => window.__session.services.session.seek(x0, { quantize: 'none' }), X0);
    const before = await page.evaluate(async () => (await window.__session.services.takes.list()).map((t) => t.takeId));
    await enabled(page, '#take-record');
    await page.click('#take-record');
    await until(() => window.__session.services.takes.status.recording, null, 30000, 'the take to record');
    await sleep(1000);
    const r = await page.evaluate(async () => {
      const S = window.__session;
      const takeId = S.services.takes.status.takeId;
      const cancelled = await S.services.takes.cancel();
      const announced = document.getElementById('announcer').textContent;
      const again = await S.services.takes.cancel();
      S.services.session.pause();
      const { list } = await import('/js/storage/opfs.js');
      const dirs = (await list(['takes'])).map((e) => e.name);
      return { takeId, cancelled, again, announced, status: S.services.takes.status, dirs, listed: (await S.services.takes.list()).map((t) => t.takeId) };
    });
    metric('cancel', { cancelled: r.cancelled, again: r.again, announced: r.announced, status: r.status });
    check(r.cancelled === true && r.again === false, `cancel resolves true once, then false: ${JSON.stringify(r)}`);
    check(!r.status.recording && !r.status.busy, `not recording after the cancel: ${JSON.stringify(r.status)}`);
    check(r.announced === 'Take cancelled.', `announced: ${r.announced}`);
    check(!r.dirs.includes(r.takeId) && !r.listed.includes(r.takeId), `the cancelled take ${r.takeId} left files: ${JSON.stringify(r.dirs)}`);
    check(JSON.stringify(r.listed) === JSON.stringify(before), `takes listed before ${JSON.stringify(before)}, after ${JSON.stringify(r.listed)}`);
    await until(() => {
      const b = document.getElementById('take-record');
      return b.textContent === 'Record take' && !b.disabled && !b.loading && !document.getElementById('take-song').disabled;
    }, null, 10000, 'the take form to unlock after the cancel');
    await until((id) => !document.querySelector(`#results-rows tr[data-take="${id}"]`), r.takeId, 10000, 'no Results row for the cancelled take');
  });

  // ---- 5. a 3-minute follow-mode take, its control log and its replay ------------------------------
  let followTake = null;
  await step('follow-mode take of 3 minutes: control log ≤ 5 MB per minute; the replay is identical', async () => {
    const start = await page.evaluate(async ({ rttFrames, loop, seconds }) => {
      const S = window.__session;
      const s = S.services.session;
      const eng = s.engine;
      await s.setLoop({ enabled: true, fromSection: loop.fromSection, toSection: loop.toSection });
      await s.seek(loop.x0, { quantize: 'none' });
      // The engine's own time-map messages (what the follower would get untrimmed), for comparison.
      window.__tm = { n: 0, pieces: 0, bytes: 0, on: false };
      eng.addEventListener('timemap', (e) => {
        if (!window.__tm.on) return;
        window.__tm.n++;
        window.__tm.pieces += e.detail.segs.length;
        window.__tm.bytes += JSON.stringify({ frame: 0, op: 'timemap', args: { runId: e.detail.runId, segs: e.detail.segs } }).length;
      });
      // The player: the guitar stem from x0, looping [x0, x1) like the band, at a tempo that keeps moving (±4 % sine,
      // period 40 s, like a live take; rendered offline through Signalsmith Stretch so its pitch stays), so the band's
      // rate changes on most ticks, which is what made the time map messages large.
      const { StretchBank } = await import('/js/engine/stretch-bank.js');
      const { createPcm, pcmViews } = await import('/js/contracts/sab-layouts.js');
      const sr = eng.context.sampleRate;
      const total = seconds + 10;
      const pieces = [];
      let t = 0;
      let x = loop.x0;
      while (t < total) {
        const r = 1 + 0.04 * Math.sin((2 * Math.PI * t) / 40);
        const dt = Math.min(0.1, (loop.x1 - x) / r);
        pieces.push({ output: t, input: x, rate: r, active: true });
        t += dt;
        x += r * dt;
        if (x >= loop.x1 - 1e-9) x = loop.x0;
      }
      pieces.push({ output: total, input: x, rate: 1, active: false });
      const off = new OfflineAudioContext({ numberOfChannels: 1, length: Math.ceil((total + 0.5) * sr), sampleRate: sr });
      const bank = await StretchBank.create(off);
      await bank.ensureNodes(['guitar']);
      const g = window.__liveBuf.getChannelData(0);
      const pcm = createPcm(g.length, 1, sr);
      pcmViews(pcm)[0].set(g);
      await bank.loadSong({ guitar: pcm });
      await bank.schedule(pieces);
      bank.node('guitar').connect(off.destination);
      await bank.flush();
      const t0 = performance.now();
      const rendered = await off.startRendering();
      const renderMs = Math.round(performance.now() - t0);
      window.__run = null;
      eng.addEventListener('run-start', (e) => {
        window.__run = { ...e.detail };
        const src = new AudioBufferSourceNode(eng.context, { buffer: rendered });
        src.connect(window.__drive);
        src.start(e.detail.tStart);
        window.__src = src;
      }, { once: true });
      window.__tm.on = true;
      const r = await S.services.takes.record({ songId: s.songId, mode: 'follow', x0: loop.x0, countIn: false });
      return { takeId: r.takeId, follow: S.store.get('follow').enabled, rttS: rttFrames / eng.context.sampleRate, renderMs, pieces: pieces.length };
    }, { rttFrames: RT_FRAMES, loop: LOOP, seconds: FOLLOW_TAKE_S });
    metric('followTake.player', { renderMs: start.renderMs, pieces: start.pieces });
    check(start.follow === true, `follow mode on for the take: ${JSON.stringify(start)}`);
    await until(() => window.__run, null, 30000, 'the follow take\'s run');
    await until((s) => (window.__session.services.takes.live()?.elapsedS ?? 0) >= s, FOLLOW_TAKE_S + 1, (FOLLOW_TAKE_S + 60) * 1000, 'three minutes of follow-mode take');
    const mid = await page.evaluate(() => ({ follow: { ...window.__session.store.get('follow') } }));
    const res = await page.evaluate(async () => {
      const S = window.__session;
      window.__tm.on = false;
      const out = await S.services.takes.stop({ pause: true });
      try { window.__src.stop(); } catch { /* ended */ }
      await S.services.follow.disable();
      await S.services.session.setLoop({ enabled: false });
      const parts = await S.services.takes.load(out.takeId);
      const ups = parts.follower;
      const states = {};
      for (const u of ups) states[u.state] = (states[u.state] ?? 0) + 1;
      return {
        takeId: out.takeId, meta: { mode: parts.meta.mode, frames: parts.meta.frames, sampleRate: parts.meta.sampleRate, complete: parts.meta.complete, controlLog: parts.meta.controlLog },
        files: out.files, updates: ups.length, controllerTicks: parts.controller.length, states, tm: { ...window.__tm },
        seeks: parts.controller.filter((c) => c.seek).length, committedEdges: (parts.engine.edges ?? []).filter((e) => e.event === 'edge-committed').length, rateChanges: parts.controller.reduce((n, c, i, a) => n + (i && Math.abs(c.rate - a[i - 1].rate) > 1e-4 ? 1 : 0), 0),
      };
    });
    followTake = res;
    const minutes = res.meta.frames / res.meta.sampleRate / 60;
    const cl = res.meta.controlLog;
    const untrimmedPerMin = res.tm.bytes / minutes;
    metric('followTake', {
      takeId: res.takeId, durationS: Number((minutes * 60).toFixed(1)), updates: res.updates, controllerTicks: res.controllerTicks, states: res.states,
      rateChangesPerMin: Math.round(res.rateChanges / minutes), seeks: res.seeks, committedEdges: res.committedEdges, controlLog: cl, controlJsonBytes: res.files['control.json'],
      controlLogMBPerMin: Number((cl.bytesPerMinute / 1e6).toFixed(3)),
      engineTimemaps: { messages: res.tm.n, pieces: res.tm.pieces, untrimmedMBPerMin: Number((untrimmedPerMin / 1e6).toFixed(2)) }, followWhileRecording: mid.follow.display,
    });
    check(res.meta.mode === 'follow' && res.meta.complete && minutes * 60 >= FOLLOW_TAKE_S, `follow take: ${JSON.stringify(res.meta)}`);
    check(cl && cl.bytesPerMinute <= 5e6, `control log ${cl?.bytesPerMinute} bytes per minute (> 5 MB)`);
    // The band followed a player whose tempo keeps moving, so the controller changed the rate on most ticks: the engine's
    // own time-map messages, forwarded whole, would be far over the bound.
    check(untrimmedPerMin > 5e6 && untrimmedPerMin > 10 * cl.bytesPerMinute, `untrimmed ${untrimmedPerMin} vs trimmed ${cl.bytesPerMinute} bytes per minute`);
    check((res.states.TRACK ?? 0) > 0.5 * res.updates, `TRACK on ${res.states.TRACK} of ${res.updates} updates`);
    const rep = await page.evaluate(async (takeId) => {
      const { replayTake } = await import('/js/bench/replay.js');
      const a = await replayTake(takeId);
      return { identical: a.identical, compared: a.compared, firstDiff: a.firstDiff, n: a.updates.length, ms: Math.round(a.ms) };
    }, res.takeId);
    metric('followTake.replay', rep);
    check(rep.identical && rep.compared === res.updates && rep.n === res.updates, `follow take replay: ${JSON.stringify(rep)}`);
  });

  // ---- 6. the output device changes after calibrating ----------------------------------------------
  await step('output device change after calibration: refused with a clear message, or that output\'s calibration is used', async () => {
    const r = await page.evaluate(async ({ rttFrames }) => {
      const S = window.__session;
      const { FOLLOW_TEXT } = await import('/js/follow/follow-service.js');
      const { makeCalibration, saveCalibration } = await import('/js/audio/calibrate.js');
      const ac = await S.getAudioContext();
      const f = S.services.follow;
      const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
      const ui = () => ({
        enabled: S.store.get('follow').enabled, available: S.store.get('follow').available, code: S.store.get('follow').code,
        warning: document.getElementById('follow-warning').hidden ? null : document.getElementById('follow-warning-text').textContent,
        // The warning reaches the wa-switch's inner input as aria-description (an id reference cannot cross the shadow root).
        toggleDisabled: document.getElementById('follow-toggle').disabled,
        description: document.getElementById('follow-toggle').shadowRoot?.querySelector('input')?.getAttribute('aria-description') ?? null,
        key: S.services.calibration.key, rttFrames: S.services.calibration.current?.rttFrames ?? null,
      });
      const waitFor = async (fn, ms = 8000) => { const t0 = performance.now(); while (!fn()) { if (performance.now() - t0 > ms) return false; await sleep(50); } return true; };
      const inject = (extra) => {
        const c = makeCalibration({
          method: 'cable', rttFrames: extra.rttFrames ?? rttFrames, sampleRate: ac.sampleRate, runs: 5, psr: 50, renderQuantumSize: ac.renderQuantumSize ?? 128,
          baseLatency: ac.baseLatency, outputLatency: extra.outputLatency ?? 0, engineOffsetMs: 0, loopChannel: 1, headphones: false,
          inputLabel: S.store.get('input').label, sinkId: extra.sinkId ?? '',
        });
        if (extra.outputLabel !== undefined) c.outputLabel = extra.outputLabel;
        saveCalibration(c);
        return S.services.calibration.refresh();
      };
      const out = { T: { sink: FOLLOW_TEXT['sink-changed'], none: FOLLOW_TEXT['no-calibration'], changed: FOLLOW_TEXT['output-changed'] } };
      // The browser's output switch, stubbed: a headless browser has one output.
      const realSetSinkId = ac.setSinkId;
      ac.setSinkId = async (id) => { Object.defineProperty(ac, 'sinkId', { value: id, configurable: true }); };
      // A. Another output chosen in Settings.
      inject({});
      out.a0 = { on: await f.enable(), rtEffS: f.controller.rtEffS, ...ui() };
      S.settings.set('sinkId', 'test-output-2');
      await waitFor(() => !S.store.get('follow').enabled && S.services.calibration.key.includes('test-output-2'));
      await sleep(100);
      out.a1 = { ...ui(), notice: S.store.get('follow').warning, refused: await f.enable(), acSinkId: ac.sinkId };
      inject({ sinkId: 'test-output-2', rttFrames: 4410 });
      await sleep(100);
      out.a2 = { on: await f.enable(), rtEffS: f.controller.rtEffS, ...ui() };
      await f.disable();
      S.settings.set('sinkId', '');
      await waitFor(() => S.services.calibration.key.includes('"default"'));
      await sleep(100);
      out.a3 = { on: await f.enable(), rtEffS: f.controller.rtEffS, ...ui() };
      await f.disable();
      ac.setSinkId = realSetSinkId;
      delete ac.sinkId;
      // B. "System default" becomes another device (same sinkId ''): another output name.
      const md = navigator.mediaDevices;
      let name = 'Default - Wired headphones (test)';
      md.enumerateDevices = async () => [{ kind: 'audiooutput', deviceId: 'default', groupId: 'g', label: name, toJSON() { return this; } }];
      inject({ outputLabel: name });
      await sleep(100);
      out.b0 = { on: await f.enable(), ...ui() };
      name = 'Default - Bluetooth headphones (test)';
      md.dispatchEvent(new Event('devicechange'));
      await waitFor(() => !S.store.get('follow').enabled && S.store.get('follow').code === 'output-changed');
      await sleep(100);
      out.b1 = { ...ui(), notice: S.store.get('follow').warning, refused: await f.enable() };
      name = 'Default - Wired headphones (test)';
      md.dispatchEvent(new Event('devicechange'));
      await waitFor(() => S.store.get('follow').available);
      out.b2 = ui();
      delete md.enumerateDevices;
      // C. Same name, but the output's delay is 35 ms longer than calibrated (not yet "Bluetooth", > 60 ms).
      const lat0 = 0.02;
      Object.defineProperty(ac, 'outputLatency', { value: lat0, configurable: true });
      inject({ outputLatency: lat0 });
      await sleep(100);
      out.c0 = { on: await f.enable(), ...ui() };
      Object.defineProperty(ac, 'outputLatency', { value: lat0 + 0.035, configurable: true });
      md.dispatchEvent(new Event('devicechange'));
      await waitFor(() => !S.store.get('follow').enabled && S.store.get('follow').code === 'output-changed');
      await sleep(100);
      out.c1 = { ...ui(), notice: S.store.get('follow').warning, refused: await f.enable() };
      delete ac.outputLatency;
      inject({}); // the bench's own calibration again
      await sleep(100);
      md.dispatchEvent(new Event('devicechange'));
      await waitFor(() => S.store.get('follow').available);
      out.end = ui();
      return out;
    }, { rttFrames: RT_FRAMES });
    metric('outputChange', r);
    const T = r.T;
    // A: keyed per output.
    check(r.a0.on === true && Math.abs(r.a0.rtEffS - RT_FRAMES / 44100) < 1e-6, `before the change: ${JSON.stringify(r.a0)}`);
    check(r.a1.enabled === false && r.a1.notice === T.sink && r.a1.acSinkId === 'test-output-2', `after choosing another output: ${JSON.stringify(r.a1)}`);
    check(r.a1.available === false && r.a1.code === 'no-calibration' && r.a1.warning === T.none && r.a1.toggleDisabled && r.a1.description === T.none && r.a1.refused === false,
      `no calibration for the new output: ${JSON.stringify(r.a1)}`);
    check(r.a2.on === true && r.a2.rttFrames === 4410 && Math.abs(r.a2.rtEffS - 0.1) < 1e-6, `the new output's calibration is used: ${JSON.stringify(r.a2)}`);
    check(r.a3.on === true && r.a3.rttFrames === RT_FRAMES && Math.abs(r.a3.rtEffS - RT_FRAMES / 44100) < 1e-6, `back on the first output: ${JSON.stringify(r.a3)}`);
    // B: "System default" now another device by name.
    check(r.b0.on === true, `B before: ${JSON.stringify(r.b0)}`);
    check(r.b1.enabled === false && r.b1.notice === T.changed && r.b1.available === false && r.b1.code === 'output-changed' && r.b1.refused === false,
      `another default output by name: ${JSON.stringify(r.b1)}`);
    check(r.b1.warning === T.changed && r.b1.toggleDisabled && r.b1.description === T.changed, `B warning shown: ${JSON.stringify(r.b1)}`);
    check(r.b2.available === true, `B back on the calibrated output: ${JSON.stringify(r.b2)}`);
    // C: the same name, a longer output delay.
    check(r.c0.on === true, `C before: ${JSON.stringify(r.c0)}`);
    check(r.c1.enabled === false && r.c1.notice === T.changed && r.c1.code === 'output-changed' && r.c1.refused === false, `a longer output delay: ${JSON.stringify(r.c1)}`);
    check(r.end.available === true, `available again at the end: ${JSON.stringify(r.end)}`);
    await shot('04-output-changed');
  });

  // ---- 4. Self-tests card: istft and a one-row benchmark ------------------------------------------------------
  await step('Self-tests: istft (button, spinner, a refused second click) and a one-row benchmark', async () => {
    const BTN = '#selftests wa-button[data-selftest="istft"]';
    await toggleDetails(page, '#developer-tools', true);
    await page.click(BTN);
    const running = await page.evaluate((b) => document.querySelectorAll(`${b} > wa-spinner[slot="end"]`).length, BTN);
    // A second click while it runs must still arrive (no `loading` on these buttons) and give a "Refused" row.
    await page.click(BTN);
    await until(() => [...document.querySelectorAll('#selftest-rows tr')].some((tr) => tr.dataset.selftest === 'iSTFT exactness' && tr.dataset.status === 'Refused'), null, 10000, 'the refused row');
    const refused = await page.evaluate((b) => {
      const tr = [...document.querySelectorAll('#selftest-rows tr')].find((x) => x.dataset.selftest === 'iSTFT exactness' && x.dataset.status === 'Refused');
      const badge = tr.querySelector('[data-field="status"] wa-tag');
      return {
        detail: tr.querySelector('[data-field="detail"]').textContent, badge: badge ? { text: badge.textContent, variant: badge.getAttribute('variant') } : null,
        spinners: document.querySelectorAll(`${b} > wa-spinner`).length, announced: document.getElementById('announcer').textContent,
      };
    }, BTN);
    metric('selftest.refused', { running, ...refused });
    check(running === 1, `one spinner on the running self-test's button, got ${running}`);
    // While istft runs, it is the busy self-test (or, through the import queue, the running job).
    check(/Another self-test is running|An import is running/.test(refused.detail), `refused detail: ${refused.detail}`);
    check(refused.badge?.text === 'Refused' && refused.badge.variant === 'warning', `refused badge ${JSON.stringify(refused.badge)}`);
    check(refused.spinners === 1, `the refused click leaves the running spinner alone: ${refused.spinners} spinners`);
    // Settled in Z5: the announcer still holds the refusal when read (nothing else is announced in between).
    check(refused.announced.startsWith('iSTFT exactness: '), `refusal announced: ${refused.announced}`);
    await until(() => [...document.querySelectorAll('#selftest-rows tr')].some((tr) => tr.dataset.selftest === 'iSTFT exactness' && ['Passed', 'Failed'].includes(tr.dataset.status)), null, 180000, 'the istft row');
    const ist = await page.evaluate((b) => {
      const tr = [...document.querySelectorAll('#selftest-rows tr')].find((x) => x.dataset.selftest === 'iSTFT exactness' && ['Passed', 'Failed'].includes(x.dataset.status));
      const f = (k) => tr.querySelector(`[data-field="${k}"]`).textContent;
      const badge = tr.querySelector('[data-field="status"] wa-tag');
      return {
        status: f('status'), result: f('result'), detail: f('detail'), variant: badge?.getAttribute('variant') ?? null,
        spinners: document.querySelectorAll(`${b} > wa-spinner`).length,
      };
    }, BTN);
    metric('selftest.istft', ist);
    check(ist.status === 'Passed', `istft ${JSON.stringify(ist)}`);
    check(ist.variant === 'success', `istft badge ${JSON.stringify(ist)}`);
    // The spinner is removed in a finally after the row is written: wait a moment for it.
    await until((b) => !document.querySelector(`${b} > wa-spinner`), BTN, 5000, 'the spinner to go when the self-test settles');
    const bench = await page.evaluate(async () => {
      const { runSelftest } = await import('/js/ui/bench-view.js');
      const r = await runSelftest(window.__session, 'benchmark', { plan: { threads: [4], models: ['htdemucs6s'], backends: ['webgpu'], segments: 1 } });
      const rows = [...document.querySelectorAll('#selftest-rows tr')].filter((x) => x.dataset.selftest.startsWith('Separation speed'));
      return {
        ok: r.ok, n: r.rows.length, row: r.rows[0] ? { modelId: r.rows[0].modelId, backend: r.rows[0].backend, threads: r.rows[0].threads, msPerSegment: Math.round(r.rows[0].msPerSegment), rtf: r.rows[0].rtf, msSessionCreate: Math.round(r.rows[0].msSessionCreate) } : null,
        shown: rows.map((tr) => ({ name: tr.dataset.selftest, status: tr.dataset.status, result: tr.querySelector('[data-field="result"]').textContent })),
      };
    });
    metric('selftest.benchmark', bench);
    check(bench.ok && bench.n === 1 && bench.shown.length === 1 && bench.shown[0].status === 'Measured', `benchmark ${JSON.stringify(bench)}`);
    check(bench.row?.threads === 4, `benchmark row threads ${bench.row?.threads}`);
    await shot('03-selftests');
  });

  await step('phone: the takes fit the screen, the feel offset has a minus sign, the pace of a separation is listed', async () => {
    const context = await launch({ device: 'phone', fakes: 'ios', contextOptions: { baseURL } });
    const phone = await context.newPage();
    await openSession(phone, baseURL, 'bench');
    await phone.evaluate(async () => {
      const S = window.__session;
      const { seedSong } = await import('/test/browser/seed.js');
      const { writeJson } = await import('/js/storage/opfs.js');
      const { EV, emit } = await import('/js/contracts/events.js');
      const songId = await seedSong(S);
      const alignment = { median: 0.0412, p95: 0.1234, max: 1.2345, lostRate: 0.012 };
      for (const [takeId, extra] of [['take-20261226-120000', {}], ['take-20261226-130000', { invalid: 'interrupted' }]]) {
        await writeJson(['takes', takeId, 'meta.json'], { takeId, songId, createdAt: '2026-12-26T12:00:00.000Z', complete: true, ...extra });
        await writeJson(['takes', takeId, 'score.json'], { alignment, tempo: { medianPct: 0.42 } });
      }
      emit(S.bus, EV.IMPORT_DONE, { songId, separation: { modelId: 'htdemucs6s', backend: 'wasm', segments: 9, segmentsRun: 9, seconds: 297 } });
    });
    // The takes are read when the view is bound.
    await openSession(phone, baseURL, 'bench');
    await phone.waitForFunction(() => document.getElementById('results-rows').children.length === 2, null, { timeout: 10000 });
    await toggleDetails(phone, '#developer-tools', true);
    const seen = await phone.evaluate(() => {
      const rows = document.getElementById('results-rows');
      const box = rows.getBoundingClientRect();
      const field = document.getElementById('latency-offset').shadowRoot.querySelector('input');
      return {
        fits: rows.closest('wa-scroller').scrollWidth <= rows.closest('wa-scroller').clientWidth && box.left >= 0 && box.right <= innerWidth,
        names: [...rows.querySelectorAll('tr:first-child td')].map((td) => getComputedStyle(td, '::before').content).slice(0, 7),
        takes: [...rows.querySelectorAll('th')].map((th) => th.textContent).sort(),
        feel: [field.type, field.getAttribute('inputmode')],
        pace: [...document.querySelectorAll('#rung-times td, #rung-times th')].map((c) => c.textContent).slice(0, 2),
        paceShown: document.getElementById('rung-times').checkVisibility(),
      };
    });
    metric('phone', seen);
    check(seen.fits && await noSidewaysScroll(phone), `the takes do not fit a phone: ${JSON.stringify(seen)}`);
    check(seen.names.join() === '"Song: ","Recorded: ","Median error: ","95th percentile: ","Worst: ","Lock lost: ","Tempo error: "', `names of the values: ${seen.names}`);
    check(seen.takes[1] === 'take-20261226-130000 (interrupted)', `takes: ${seen.takes}`);
    check(seen.feel[0] === 'number' && seen.feel[1] === null, `the field of the feel offset: ${seen.feel}`);
    check(seen.paceShown && /33/.test(seen.pace[1]), `the pace: ${seen.pace}`);
    if (SHOTS) await phone.locator('#results-card').screenshot({ path: path.join(SHOTS, 'phone-results.png') }).catch(() => {});
    await context.close();
  });

  await step('no alerts and no error events', async () => {
    const r = await page.evaluate(() => ({
      alerts: [...document.querySelectorAll('#alerts > wa-callout[role="alert"]')].map((a) => a.textContent.trim().slice(0, 200)),
      errors: window.__ev.filter((e) => e.type === 'error').map((e) => e.message),
    }));
    check(r.alerts.length === 0, `alerts: ${JSON.stringify(r.alerts)}`);
    check(r.errors.length === 0, `EV.ERROR: ${JSON.stringify(r.errors)}`);
  });

  return { ok: failures.length === 0, failures, metrics };
};
