// B2 soak spec (ARCHITECTURE.md §10.4 "Soak", §12 B2, §13.1, §14.1): full load in real time on `basic`.
//
//   node tools/run-browser-tests.mjs soak --profile b2-soak
//
// Load: the six Signalsmith stretchers playing `basic`, the capture worklet and the follower worker (follow mode
// on, the drifting live guitar as the injected instrument), a follow-mode take recording to OPFS, and an import of
// `drift` in the background (separation ∥ stage A, then stage B; the device's first-use parity check is done by a
// first import of `short`, measured in window A0).
// Windows, each a run from the song's start with a fresh live take:
//   A0 20 s started while the first import (`short`) runs the device's first-use GPU/CPU parity check (reported, not
//      asserted: the throttle holds the separation only between runs, so the parity's 2.6 s WASM run can overlap it)
//   A  60 s, the import of `drift` separating (paused while playing) and analysing (stage A, never paused),
//      pauseSeparationWhilePlaying on → asserted: playbackStats.underrunEvents 0 and capture DROPPED 0
//   B  pauseSeparationWhilePlaying off  → reported as metrics (not asserted): the separation runs while playing
//   C  audio-graph churn (INTEGRATION-1 open item 8): every 1.5 s one of mute/unmute and solo/unsolo stems, a seek,
//      the section loop on/off, pause/play, plus main-thread GainNode create/connect/disconnect churn, while the
//      stretchers, capture and follower run → asserted: underrunEvents 0 and DROPPED 0
// Underruns come from `AudioContext.playbackStats` (updated once a second: each window is read after 1.2 s idle
// on both sides). DROPPED comes from the follower worker's `fol/diag {kind: 'overflow'}` (posted whenever the
// ring's DROPPED word changes) and `gap` events.

import fs from 'node:fs';
import path from 'node:path';

export const timeout = 900;

const scratch = process.env.S || (process.env.SESSION_PW ? path.dirname(process.env.SESSION_PW) : '');
const WINDOW_S = 60;

export default async ({ page, log }) => {
  const failures = [];
  const metrics = {};
  const metric = (name, value) => { metrics[name] = value; };
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
    return Boolean(cond);
  };
  const step = async (name, fn) => {
    const t0 = Date.now();
    try {
      await fn();
    } catch (e) {
      failures.push(`${name}: ${e?.stack ?? e}`);
    }
    log(`${name}: ${Date.now() - t0} ms`);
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

  await page.goto('/#play');
  await page.waitForFunction(() => window.__session?.ready, null, { timeout: 30000 });
  await page.evaluate(() => window.__session.ready);

  // ---- monitors ------------------------------------------------------------------------------------------------
  await page.evaluate(async () => {
    const S = window.__session;
    const { getWorker } = await import('/js/util/worker-pool.js');
    window.__mon = { overflow: 0, droppedWord: 0, gaps: 0, gapFrames: 0, updates: 0, states: {}, errors: [], imports: [] };
    getWorker('follower').on('fol/diag', (d) => {
      if (d?.kind === 'overflow') { window.__mon.overflow += Number(d.newly) || 0; window.__mon.droppedWord = d.dropped; }
      if (d?.kind === 'gap') { window.__mon.gaps++; window.__mon.gapFrames += d.n; }
    });
    S.bus.addEventListener('error', (e) => window.__mon.errors.push(e.detail?.message));
    // Where underruns happen: playbackStats is polled 4×/s and every increase is stamped with the context time and
    // what the import was doing then (the stats themselves update once a second).
    window.__mon.underrunAt = [];
    let lastU = null;
    setInterval(() => {
      const ac = S.services.session?.engine?.context;
      const u = ac?.playbackStats?.toJSON?.()?.underrunEvents;
      if (typeof u !== 'number') return;
      if (lastU !== null && u > lastU) {
        const j = S.services.importer.jobs()[0];
        window.__mon.underrunAt.push({ t: Number(ac.currentTime.toFixed(2)), wall: new Date().toISOString(), n: u - lastU, engine: S.services.session.engine.state, import: j ? `${j.stage}: ${j.label}` : null, take: S.services.takes?.status?.recording ?? null });
      }
      lastU = u;
    }, 250);
    S.bus.addEventListener('import-progress', (e) => {
      const d = e.detail;
      window.__mon.imports.push({ t: performance.now(), jobId: d.jobId, stage: d.stage, state: d.state, phase: d.phase ?? null, status: d.status });
    });
    S.bus.addEventListener('import-done', (e) => window.__mon.imports.push({ t: performance.now(), stage: 'done', state: 'done', jobId: e.detail?.jobId }));
    S.bus.addEventListener('import-failed', (e) => window.__mon.imports.push({ t: performance.now(), stage: 'failed', state: 'failed', error: e.detail?.error }));
  });

  // ---- seed `basic` (truth stems) and its follower reference; the live guitar; a calibration -----------------
  let songId = null;
  await step('seed basic, open it, inject the live guitar and a calibration, follow mode on', async () => {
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
      // A full run shares one origin (and OPFS) across specs: drop a `basic` an earlier spec left (integration round 3).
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
        analysis: { status: 'done', stageB: 'skipped' },
      });
      await S.services.importer.refreshLibrary?.();
      await S.services.importer.repair(id);
      await S.services.session.open(id);
      const ac = await S.getAudioContext();
      if (ac.state !== 'running') await ac.resume();
      const w = decodeWav(await (await fetch('/_testsongs/basic/live-guitar-drift.wav')).arrayBuffer());
      const buf = new AudioBuffer({ length: w.channels[0].length, sampleRate: w.sampleRate, numberOfChannels: w.channels.length });
      w.channels.forEach((c, i) => buf.getChannelData(i).set(c));
      window.__liveBuf = buf;
      window.__liveIn = new GainNode(ac, { gain: 1, channelCount: 1, channelCountMode: 'explicit' });
      S.services.input.setTestSource(window.__liveIn);
      S.settings.set('headphones', false);
      const { makeCalibration, saveCalibration } = await import('/js/audio/calibrate.js');
      const c = makeCalibration({
        method: 'cable', rttFrames: 0, sampleRate: ac.sampleRate, runs: 5, psr: 50, renderQuantumSize: ac.renderQuantumSize ?? 128,
        baseLatency: ac.baseLatency, outputLatency: ac.outputLatency, engineOffsetMs: 0, loopChannel: 1, headphones: false,
        inputLabel: S.store.get('input').label, sinkId: '',
      });
      c.biasMs = 0;
      saveCalibration(c);
      S.services.calibration.refresh();
      return { id, refs: (await songs.get(id)).followerRefs.length };
    });
    songId = r.id;
    check(r.refs === 1, `follower reference: ${JSON.stringify(r)}`);
    await until(() => {
      const s = window.__session.services.session;
      return s.loaded && !s.busy && window.__session.store.get('follow')?.available;
    }, null, 60000, 'the song to load and follow mode to be available');
    const on = await page.evaluate(() => window.__session.services.follow.enable());
    check(on === true, 'follow mode did not switch on');
    const eng = await page.evaluate(() => {
      const e = window.__session.services.session.engine;
      return { nodes: e.bank.size, loaded: e.bank.loadedStems, latencyS: e.latencyS, scheduler: e.scheduler?.mode ?? null };
    });
    metric('engine', eng);
    check(eng.nodes >= 6 && eng.loaded.length === 6, `six loaded stretchers: ${JSON.stringify(eng)}`);
  });

  // ---- the background import of `drift` ------------------------------------------------------------------------
  // ---- one window: a run from the start with a fresh live take ---------------------------------------------
  const stats = () => page.evaluate(() => {
    const ac = window.__session.services.session.engine.context;
    const s = ac.playbackStats?.toJSON?.() ?? null;
    return { t: ac.currentTime, underrunEvents: s?.underrunEvents ?? null, underrunDuration: s?.underrunDuration ?? null, averageLatency: s?.averageLatency ?? null, overflow: window.__mon.overflow, gaps: window.__mon.gaps, gapFrames: window.__mon.gapFrames };
  });
  const startRun = () => page.evaluate(async () => {
    const S = window.__session;
    const eng = S.services.session.engine;
    const src = new AudioBufferSourceNode(eng.context, { buffer: window.__liveBuf });
    src.connect(window.__liveIn);
    window.__src = src;
    eng.addEventListener('run-start', (e) => src.start(e.detail.tStart), { once: true });
    window.__runUpdates = 0;
    window.__unsubU?.();
    window.__unsubU = S.services.follow.onUpdate(() => { window.__runUpdates++; });
    await S.services.session.seek(0, { quantize: 'none' });
    await S.services.session.play({ countIn: false });
  });
  const stopRun = () => page.evaluate(() => {
    const S = window.__session;
    try { window.__src.stop(); } catch { /* not started */ }
    window.__src.disconnect();
    S.services.session.stop();
  });
  const jobState = () => page.evaluate(() => {
    const j = window.__session.services.importer.jobs()[0];
    return j ? { status: j.status, stage: j.stage, separate: j.stages.separate.state, analyzeA: j.stages['analyze-a'].state, label: j.label } : null;
  });

  /**
   * @param {string} name
   * @param {((t0: number) => Promise<any>)|null} [during] runs while the window plays (churn); default: wait `seconds`
   * @param {number} [seconds]
   */
  const runWindow = async (name, during, seconds = WINDOW_S) => {
    await sleep(1200);
    const before = await stats();
    const jobBefore = await jobState();
    const importsBefore = await page.evaluate(() => window.__mon.imports.length);
    await startRun();
    const t0 = await page.evaluate(() => window.__session.services.session.engine.context.currentTime);
    const extra = during ? await during(t0) : await (async () => {
      await until((t) => window.__session.services.session.engine.context.currentTime >= t, t0 + seconds, (seconds + 30) * 1000, `${name}: ${seconds} s`);
      return null;
    })();
    const runUpdates = await page.evaluate(() => window.__runUpdates);
    const follow = await page.evaluate(() => ({ ...window.__session.store.get('follow') }));
    const engState = await page.evaluate(() => window.__session.services.session.engine.state);
    await stopRun();
    await sleep(1200);
    const after = await stats();
    const jobAfter = await jobState();
    const imports = await page.evaluate((k) => window.__mon.imports.slice(k), importsBefore);
    const phases = [...new Set(imports.map((e) => `${e.stage}:${e.state}${e.phase ? `/${e.phase}` : ''}`))];
    const out = {
      underrunEvents: after.underrunEvents - before.underrunEvents,
      underrunDurationS: Number((after.underrunDuration - before.underrunDuration).toFixed(4)),
      averageLatencyS: after.averageLatency,
      dropped: after.overflow - before.overflow,
      gaps: after.gaps - before.gaps,
      gapFrames: after.gapFrames - before.gapFrames,
      contextSeconds: Number((after.t - before.t).toFixed(2)),
      followerUpdates: runUpdates,
      followerUpdatesPerS: Number((runUpdates / seconds).toFixed(1)),
      followEnabled: follow.enabled,
      engineStateAtEnd: engState,
      importBefore: jobBefore,
      importAfter: jobAfter,
      importEvents: phases.slice(0, 40),
      underrunsAt: await page.evaluate((t) => window.__mon.underrunAt.filter((u) => u.t >= t).map((u) => ({ ...u, tWin: Number((u.t - t).toFixed(2)) })), before.t),
      ...(extra ?? {}),
    };
    metric(`window${name}`, out);
    return out;
  };

  /** Import a test song's mix through the app (the Songs view's path). @param {string} song */
  const startImport = (song) => page.evaluate(async (name) => {
    const S = window.__session;
    const bytes = await (await fetch(`/_testsongs/${name}/mix.wav`)).arrayBuffer();
    const file = new File([bytes], `${name}.wav`, { type: 'audio/wav' });
    window.__importT0 = performance.now();
    window.__importJob = S.services.importer.importFile(file);
    return { jobId: window.__importJob, bytes: bytes.byteLength };
  }, song);

  // ---- A0: playback starts during the first-use GPU/CPU parity check (reported, not asserted) ---------------
  // The device's first import runs the parity check (5 GPU runs and one WASM reference run). `sep/throttle` holds the
  // separation only between runs (S3: at most one run late, ≈ 0.65 s on WebGPU, ≈ 2.6 s for the WASM run on four
  // CPU threads), and stage A's analysis is never throttled, so the first seconds of a play started during the
  // check can overlap a running inference. The first import (`short`) is used for this, then finishes.
  await step('window A0: 20 s started during the first import’s parity check (metrics only)', async () => {
    await page.evaluate(() => window.__session.settings.set('pauseSeparationWhilePlaying', true));
    // A full run shares one origin (and OPFS) across specs: earlier specs leave the device's parity verdict and
    // `short` behind. Remove both, so that this import is the device's first use again (integration round 3).
    await page.evaluate(async () => {
      const S = window.__session;
      const { remove } = await import('/js/storage/opfs.js');
      await remove(['selftest', 'gpu-parity.json']).catch(() => {});
      const bytes = await (await fetch('/_testsongs/short/mix.wav')).arrayBuffer();
      const id = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
      const r = await S.services.songs.delete(id);
      if (r.ok === false) throw new Error(`delete short: ${JSON.stringify(r)}`);
    });
    metric('import.short', await startImport('short'));
    await until(() => window.__mon.imports.some((e) => e.jobId === window.__importJob && e.phase === 'parity'), null, 60000, 'the parity check');
    const A0 = await runWindow('A0', null, 20);
    log(`window A0 (report only): ${A0.underrunEvents} underruns ${JSON.stringify(A0.underrunsAt)}`);
    await page.evaluate(() => Promise.race([window.__session.services.importer.whenIdle(), new Promise((r) => setTimeout(r, 120000))]));
  });

  // ---- the background import of `drift`: separation (paused while playing) and stage A, both under way ---------
  await step('start the import of drift; wait until it separates and analyses', async () => {
    metric('import.start', await startImport('drift'));
    await until(() => window.__mon.imports.some((e) => e.jobId === window.__importJob && e.phase === 'separate'), null, 120000, 'drift’s separation segments');
    metric('import.separatingBeforeA', await jobState());
  });

  // ---- A: pause on (asserted), with a follow-mode take recording --------------------------------------------
  let A = null;
  await step('window A: 60 s, pauseSeparationWhilePlaying on, follow-mode take recording', async () => {
    await page.evaluate(async (id) => {
      window.__takeRes = null;
      await window.__session.services.takes.record({ songId: id, mode: 'follow', play: false });
    }, songId);
    A = await runWindow('A', async (t0) => {
      await until((t) => window.__session.services.session.engine.context.currentTime >= t, t0 + WINDOW_S, (WINDOW_S + 30) * 1000, 'A: 60 s');
      const res = await page.evaluate(async () => {
        const ac = window.__session.services.session.engine.context;
        const tStop = ac.currentTime;
        const p0 = performance.now();
        const r = await window.__session.services.takes.stop();
        const stopMs = Math.round(performance.now() - p0);
        return {
          takeId: r.takeId, stopAtCtx: Number(tStop.toFixed(2)), stopMs, frames: r.meta.frames, files: r.files, controlLog: r.meta.controlLog, gtSource: r.score?.gtSource,
          medianMs: r.score?.alignment ? Number((r.score.alignment.median * 1000).toFixed(1)) : null, pct100: r.score?.alignment?.pct100,
          scoredFrames: r.score?.frames, error: r.score?.error ?? null, audio: r.meta.audio, controller: r.score?.controller ?? null,
          asyncMedianMs: r.score?.asynchrony ? Number((r.score.asynchrony.medianAbs * 1000).toFixed(1)) : null,
        };
      });
      return { take: res };
    });
    check(A.underrunEvents === 0, `window A: ${A.underrunEvents} underrun events`);
    check(A.dropped === 0, `window A: DROPPED ${A.dropped}`);
    check(A.gaps === 0, `window A: ${A.gaps} capture gaps`);
    check(A.followEnabled === true && A.followerUpdatesPerS > 40, `window A: follower ran (${A.followerUpdates} updates)`);
    check(Boolean(A.importBefore) && ['running'].includes(A.importBefore.status), `window A: import in progress at the start: ${JSON.stringify(A.importBefore)}`);
    check(A.take && A.take.files['mic.f32'] === 4 * A.take.frames && A.take.gtSource === 'silver', `follow-mode take: ${JSON.stringify(A.take)}`);
  });

  // The follow-mode take (packed control log) replays exactly.
  if (A?.take?.takeId) {
    await step('the follow-mode take replays exactly', async () => {
      const r = await page.evaluate(async (takeId) => {
        const { replayTake } = await import('/js/bench/replay.js');
        const a = await replayTake(takeId);
        return { identical: a.identical, compared: a.compared, firstDiff: a.firstDiff, ms: Math.round(a.ms), n: a.updates.length };
      }, A.take.takeId);
      metric('followTakeReplay', r);
      check(r.identical && r.n > 2000, `follow-mode take replay: ${JSON.stringify(r)}`);
    });
  }

  // ---- B: pause off (reported) ---------------------------------------------------------------------------------
  await step('window B: 60 s, pauseSeparationWhilePlaying off (metrics only)', async () => {
    await page.evaluate(() => window.__session.settings.set('pauseSeparationWhilePlaying', false));
    const B = await runWindow('B');
    log(`window B (report only): ${B.underrunEvents} underruns, DROPPED ${B.dropped}`);
  });

  // ---- C: audio-graph churn (asserted) -------------------------------------------------------------------------
  await step('window C: 60 s of transport, mixer and graph churn', async () => {
    const C = await runWindow('C', async (t0) => {
      await page.evaluate(async ({ t0, windowS }) => {
        const S = window.__session;
        const sess = S.services.session;
        const eng = sess.engine;
        const ac = eng.context;
        const ops = { mute: 0, solo: 0, seek: 0, loopOn: 0, loopOff: 0, pause: 0, play: 0, gainOps: 0, refused: 0 };
        // Main-thread Web Audio graph churn (moderate): GainNodes created, connected and disconnected every 10 ms.
        const sink = new GainNode(ac, { gain: 0 });
        sink.connect(ac.destination);
        const churn = setInterval(() => {
          for (let k = 0; k < 20; k++) {
            const g = new GainNode(ac, { gain: 0 });
            g.connect(sink);
            g.disconnect();
            ops.gainOps += 3;
          }
        }, 10);
        const stems = ['drums', 'bass', 'other', 'vocals', 'piano'];
        let k = 0;
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        while (ac.currentTime < t0 + windowS) {
          await sleep(1500);
          const stem = stems[k % stems.length];
          try {
            switch (k % 8) {
              case 0: sess.setStem(stem, { mute: true }); ops.mute++; break;
              case 1: sess.setStem(stem, { mute: false }); ops.mute++; break;
              case 2: sess.setStem(stem, { solo: true }); ops.solo++; break;
              case 3: sess.setStem(stem, { solo: false }); ops.solo++; break;
              case 4: { const r = await sess.seek(sess.grid.barStart(4 + ((k * 3) % 40)), { quantize: 'bar' }); if (r?.ok) ops.seek++; else ops.refused++; break; }
              case 5: await sess.setLoop({ enabled: true, fromSection: 1, toSection: 2 }); ops.loopOn++; break;
              case 6: await sess.setLoop({ enabled: false }); ops.loopOff++; break;
              case 7:
                sess.pause();
                ops.pause++;
                await sleep(400);
                if (eng.state !== 'playing') { await sess.play({ countIn: false }); ops.play++; }
                break;
              default: break;
            }
          } catch (e) {
            ops.refused++;
          }
          k++;
        }
        clearInterval(churn);
        sink.disconnect();
        for (const st of stems) sess.setStem(st, { mute: false, solo: false });
        await sess.setLoop({ enabled: false });
        window.__churnOps = ops;
      }, { t0, windowS: WINDOW_S });
      const ops = await page.evaluate(() => window.__churnOps);
      return { churn: ops };
    });
    check(C.underrunEvents === 0, `window C (churn): ${C.underrunEvents} underrun events`);
    check(C.dropped === 0, `window C (churn): DROPPED ${C.dropped}`);
    check(C.churn && C.churn.seek > 0 && C.churn.pause > 0 && C.churn.loopOn > 0 && C.churn.mute > 0, `churn ops ${JSON.stringify(C.churn)}`);
  });

  await step('the import finished; processor errors; no alerts or EV.ERROR', async () => {
    const r = await page.evaluate(async () => {
      const S = window.__session;
      await Promise.race([S.services.importer.whenIdle(), new Promise((res) => setTimeout(res, 120000))]);
      const done = window.__mon.imports.find((e) => e.stage === 'done' && e.jobId === window.__importJob);
      return {
        importMs: done ? Math.round(done.t - window.__importT0) : null,
        failed: window.__mon.imports.filter((e) => e.stage === 'failed'),
        processorErrors: S.services.session.engine.processorErrors,
        alerts: [...document.querySelectorAll('#alerts article')].map((a) => a.textContent.trim().slice(0, 200)),
        errors: window.__mon.errors,
        droppedWord: window.__mon.droppedWord,
      };
    });
    metric('import.endToEndMs', r.importMs);
    metric('processorErrors', r.processorErrors);
    metric('ringDroppedWord', r.droppedWord);
    check(r.failed.length === 0, `import failed: ${JSON.stringify(r.failed)}`);
    check(r.processorErrors === 0, `processor errors ${r.processorErrors}`);
    check(r.alerts.length === 0, `alerts: ${JSON.stringify(r.alerts)}`);
    check(r.errors.length === 0, `EV.ERROR: ${JSON.stringify(r.errors)}`);
    await page.evaluate(() => window.__session.services.follow.disable());
  });

  if (scratch) {
    fs.mkdirSync(path.join(scratch, 'results'), { recursive: true });
    fs.writeFileSync(path.join(scratch, 'results', 'soak-windows.json'), JSON.stringify(metrics, null, 1));
  }
  return { ok: failures.length === 0, failures, metrics };
};
