// Real-time engine check (ARCHITECTURE.md §13.4): a real AudioContext (autoplay allowed by
// the runner's flag) from js/audio/context.js, six Signalsmith nodes, 30 s of playback with
// audibleState() checked against the wall clock and playbackStats underruns counted; then three song
// loads in a row (6-stem 20 s, 4-stem 30 s, 6-stem 10 s) reusing the same six nodes, and the third
// song's first seconds recorded to check its click times against the TimeMap. Audio goes to the
// device through a zero gain (the context runs on the real output clock, nothing is audible).
//
// Run: node tools/run-browser-tests.mjs engine-realtime --profile s6-engine-realtime

export const timeout = 300;

/**
 * Runs inside the page (serialized by Playwright; no closures over Node variables).
 * @param {{ playS: number }} args
 */
async function inPage({ playS }) {
  const failures = [];
  const metrics = {};
  const logs = [];
  const metric = (name, value, unit) => { metrics[name] = unit ? { value, unit } : { value }; };
  const check = (cond, msg) => { if (!cond) failures.push(msg); return cond; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const { PlaybackEngine } = await import('/js/engine/engine.js');
  const ctxMod = await import('/js/audio/context.js');
  const { Grid } = await import('/js/contracts/grid.js');
  const { createPcm, pcmViews } = await import('/js/contracts/sab-layouts.js');
  const { STEMS_6, STEMS_4 } = await import('/js/contracts/stems.js');
  const { quantizeS16 } = await import('/js/storage/pcm-file.js');
  const { ensureRunning } = await import('/shared/audio-session.js');

  const SR = 44100;
  const CLICK_HZ = { drums: 1800, bass: 700, other: 1000, vocals: 1300, guitar: 1550 };
  const BURST_S = 0.010;
  const clickX = (k) => k * 0.5 + 0.02 + ((k * 7) % 9) * 0.005;
  const burst = (hz, n, amp = 1, phase = 0) => {
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = amp * 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1))) * Math.sin(phase + (2 * Math.PI * hz * i) / SR);
    return out;
  };
  const makeSong = (durationS, stems) => {
    const frames = Math.round(durationS * SR);
    const n = Math.round(BURST_S * SR);
    const pcm = {};
    for (const stem of stems) {
      const p = createPcm(frames, 2, SR, { format: 's16' }); // as the app loads them
      const [L, R] = pcmViews(p);
      if (stem === 'piano') {
        for (let i = 0; i < frames; i++) L[i] = quantizeS16(0.4 * Math.sin((2 * Math.PI * 220 * i) / SR));
      } else {
        const b = Int16Array.from(burst(CLICK_HZ[stem] ?? 1200, n, 0.5), (v) => quantizeS16(v));
        for (let k = 0; clickX(k) * SR + n < frames; k++) L.set(b, Math.round(clickX(k) * SR));
      }
      R.set(L);
      pcm[stem] = p;
    }
    return pcm;
  };
  const analysisOf = (durationS) => {
    const beat = 0.5;
    const nBeats = Math.floor(durationS / beat + 1e-9);
    const beats = Array.from({ length: nBeats }, (_, j) => j * beat);
    const nBars = Math.ceil(nBeats / 4);
    const bars = Array.from({ length: nBars }, (_, i) => ({ start: i * 2, end: Math.min(durationS, (i + 1) * 2), firstBeat: i * 4, beatCount: Math.min(4, nBeats - i * 4) }));
    const sections = [{ i: 0, startBar: 0, endBar: nBars, start: 0, end: durationS, label: 'verse', group: 'A', name: 'Verse 1' }];
    return { beats, beatInBar: beats.map((_, j) => (j % 4) + 1), bars, meter: 4, durationS, sections };
  };
  const detectBurst = (y, hz, tLocal, winS = 0.015) => {
    const n = Math.round(BURST_S * SR);
    const ts = burst(hz, n, 1, 0);
    const tc = burst(hz, n, 1, Math.PI / 2);
    const c = Math.round(tLocal * SR);
    const lo = Math.max(0, c - Math.round(winS * SR));
    const hi = Math.min(y.length - n, c + Math.round(winS * SR));
    const env = [];
    let best = -1;
    let bi = 0;
    for (let l = lo; l <= hi; l++) {
      let s = 0;
      let q = 0;
      for (let i = 0; i < n; i++) {
        s += y[l + i] * ts[i];
        q += y[l + i] * tc[i];
      }
      const e = Math.hypot(s, q);
      env.push(e);
      if (e > best) { best = e; bi = l - lo; }
    }
    let frac = 0;
    if (bi > 0 && bi < env.length - 1) {
      const den = env[bi - 1] - 2 * env[bi] + env[bi + 1];
      if (den < 0) frac = 0.5 * (env[bi - 1] - env[bi + 1]) / den;
    }
    return { t: (lo + bi + frac) / SR, score: best };
  };
  const measureMemory = async () => {
    if (typeof performance.measureUserAgentSpecificMemory !== 'function') return null;
    try {
      const r = await Promise.race([performance.measureUserAgentSpecificMemory(), sleep(40000).then(() => null)]);
      return r ? r.bytes : null;
    } catch (e) {
      logs.push(`measureUserAgentSpecificMemory: ${e.message}`);
      return null;
    }
  };
  const stats = (ctx) => (ctx.playbackStats && typeof ctx.playbackStats.toJSON === 'function' ? ctx.playbackStats.toJSON() : null);

  // ---------------------------------------------------------------- context (js/audio/context.js)
  const ctx = await ctxMod.getSharedContext({ renderSize: 'default' });
  check((await ctxMod.getSharedContext()) === ctx, 'getSharedContext is a singleton');
  check(ctx.sampleRate === SR, `sampleRate ${ctx.sampleRate}`);
  const btEarly = ctxMod.outputLooksBluetooth(ctx);
  check(btEarly === null || ctx.currentTime >= 1, `outputLooksBluetooth before 1 s of audio: ${btEarly}`);
  await ensureRunning(ctx);
  check(ctx.state === 'running', `context state ${ctx.state}`);
  metric('ctx.baseLatency', ctx.baseLatency, 's');
  metric('ctx.renderQuantumSize', ctx.renderQuantumSize ?? 128);

  // ---------------------------------------------------------------- engine with six nodes
  const engine = await PlaybackEngine.create(ctx, { stems: STEMS_6, instrumentStem: 'guitar' });
  const procErrors = [];
  for (const stem of STEMS_6) engine.bank.node(stem).addEventListener('processorerror', () => procErrors.push(stem));
  engine.mixer.master.disconnect(ctx.destination);
  const silent = new GainNode(ctx, { gain: 0 });
  silent.connect(ctx.destination);
  engine.mixer.master.connect(silent);
  // Recorder (two mono channels: drums and other post-mix), frame-stamped.
  const recSrc = `class S6Rec extends AudioWorkletProcessor {
    constructor(o) { super(); this.n = o.processorOptions.frames; this.from = -1; this.done = false;
      this.port.onmessage = (e) => { this.from = e.data.fromFrame; this.done = false;
        this.buf = [new Float32Array(this.n), new Float32Array(this.n)]; }; }
    process(inputs) {
      if (this.from < 0 || this.done) return true;
      const inp = inputs[0] || []; const q = (inp[0] && inp[0].length) || 128;
      for (let i = 0; i < q; i++) { const k = currentFrame + i - this.from; if (k < 0) continue; if (k >= this.n) break;
        this.buf[0][k] = inp[0] ? inp[0][i] : 0; this.buf[1][k] = inp[1] ? inp[1][i] : 0;
        if (k === this.n - 1) { this.done = true; this.port.postMessage({ from: this.from, ch: this.buf }, [this.buf[0].buffer, this.buf[1].buffer]); break; } }
      return true; } }
  registerProcessor('s6-rec', S6Rec);`;
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([recSrc], { type: 'text/javascript' })));
  const REC_S = 4;
  const rec = new AudioWorkletNode(ctx, 's6-rec', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], processorOptions: { frames: REC_S * SR } });
  const recMerge = new ChannelMergerNode(ctx, { numberOfInputs: 2 });
  for (const [i, stem] of ['drums', 'other'].entries()) {
    const mono = new GainNode(ctx, { channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
    engine.mixer.stemOutput(stem).connect(mono).connect(recMerge, 0, i);
  }
  recMerge.connect(rec).connect(silent);
  /** Record REC_S seconds of [drums, other] from context frame `fromFrame`. */
  const record = (fromFrame) => {
    const p = new Promise((resolve) => { rec.port.onmessage = (e) => resolve(e.data); });
    rec.port.postMessage({ fromFrame });
    return Promise.race([p, sleep((REC_S + 3) * 1000).then(() => null)]);
  };
  /** Click errors (ms) of a recording against the planned x(t) of run `runId`. */
  const clickErrors = (recData, runId, songS) => {
    const t0 = recData.from / SR;
    const preds = [];
    for (const s of engine.timeMap.toXSegments(t0, t0 + REC_S - 0.05, { runId })) {
      if (!s.active) continue;
      const xHi = s.x0 + (s.t1 - s.t0) * s.rate;
      for (let k = 0; clickX(k) < Math.min(xHi, songS); k++) if (clickX(k) >= s.x0) preds.push({ k, t: s.t0 + (clickX(k) - s.x0) / s.rate });
    }
    const out = { preds };
    for (const [c, stem] of ['drums', 'other'].entries()) {
      out[stem] = preds.map((p) => (detectBurst(recData.ch[c], CLICK_HZ[stem], p.t - t0).t + t0 - p.t) * 1000);
    }
    return out;
  };

  const events = [];
  for (const name of ['run-start', 'transport', 'edge-committed', 'timemap', 'section', 'bar-ahead']) {
    engine.addEventListener(name, (e) => events.push({ name, detail: e.detail }));
  }

  // ---------------------------------------------------------------- 30 s of playback
  const songA = 40;
  const anA = analysisOf(songA);
  await engine.load({ pcm: makeSong(songA, STEMS_6), grid: new Grid(anA), analysis: anA, durationS: songA });
  engine.setStem('guitar', { mute: false, volDb: 0 });
  check(engine.bank.size === 6, `nodes ${engine.bank.size}`);
  metric('latencyS', engine.latencyS, 's');
  metric('latencyS.drums', engine.bank.latencyOf('drums'), 's');
  const statsBefore = stats(ctx);
  const ticksBefore = engine.scheduler?.ticks ?? 0;
  const run = await engine.play({ x0: 0, countIn: false });
  const samples = [];
  const levels = Object.fromEntries(STEMS_6.map((x) => [x, -Infinity]));
  const p0 = performance.now();
  while (performance.now() - p0 < playS * 1000) {
    await sleep(100);
    samples.push({ p: performance.now(), ...engine.audibleState(), ct: ctx.currentTime });
    for (const [x, db] of Object.entries(engine.mixer.levels())) levels[x] = Math.max(levels[x], db);
  }
  engine.pause();
  await sleep(400);
  const statsAfter = stats(ctx);
  metric('scheduler.mode', engine.scheduler?.mode ?? 'stopped');
  metric('scheduler.ticksPerS', +(((engine.scheduler?.ticks ?? 0) - ticksBefore) / (playS + 0.4)).toFixed(2));
  // x advances with the wall clock (rate 1) within 50 ms.
  const settled = samples.filter((s) => s.t > run.tStart + 0.3);
  check(settled.length > playS * 5, `too few position samples (${settled.length})`);
  const ref = settled[0];
  let maxDev = 0;
  for (const s of settled) {
    maxDev = Math.max(maxDev, Math.abs((s.x - ref.x) - (s.p - ref.p) / 1000));
    if (s.state !== 'playing') failures.push(`state ${s.state} while playing`);
    if (s.t > s.ct + 1e-6) failures.push(`audible time ${s.t} ahead of currentTime ${s.ct}`);
  }
  metric('position.maxDevMs', +(maxDev * 1000).toFixed(2), 'ms');
  metric('position.samples', settled.length);
  metric('position.xAtEnd', +settled[settled.length - 1].x.toFixed(3), 's');
  check(maxDev <= 0.05, `audibleState().x deviates ${(maxDev * 1000).toFixed(1)} ms from the wall clock`);
  check(settled[settled.length - 1].x > playS - 1, `played ${settled[settled.length - 1].x.toFixed(2)} s of the song`);
  if (statsBefore && statsAfter) {
    const under = statsAfter.underrunEvents - statsBefore.underrunEvents;
    metric('playbackStats.underrunEvents', under);
    metric('playbackStats.underrunDurationS', statsAfter.underrunDuration - statsBefore.underrunDuration, 's');
    metric('playbackStats.averageLatencyS', statsAfter.averageLatency, 's');
    check(under === 0, `${under} underrun events during ${playS} s`);
  } else {
    metric('playbackStats.underrunEvents', 'API not present');
  }
  for (const [stem, db] of Object.entries(levels)) {
    metric(`level.${stem}.maxDBFS`, Number.isFinite(db) ? +db.toFixed(1) : String(db));
    check(Number.isFinite(db) && db > -12, `${stem} was not playing (meter max ${db} dBFS)`);
  }
  const bt = ctxMod.outputLooksBluetooth(ctx);
  metric('outputLooksBluetooth', String(bt));
  metric('ctx.outputLatency', ctx.outputLatency, 's');
  check(bt === true || bt === false, `outputLooksBluetooth after ${ctx.currentTime.toFixed(1)} s: ${bt}`);
  check(events.some((e) => e.name === 'bar-ahead') && events.some((e) => e.name === 'run-start'), 'engine events');

  // ---------------------------------------------------------------- a tempo change and a jump, in real time
  await sleep(500);
  const runJ = await engine.play({ x0: 2, countIn: false });
  const recJ = record(Math.round((runJ.tStart - 0.05) * SR));
  await sleep(700);
  engine.setTempo(110);
  await sleep(300);
  const tReq = ctx.currentTime;
  const jr = await engine.requestEdge({ kind: 'again', cutBar: 2, landBar: 0 });
  check(jr.ok, `real-time jump request: ${JSON.stringify(jr)}`);
  const recDataJ = await recJ;
  engine.pause();
  engine.setTempo(100);
  check(recDataJ !== null, 'jump recording did not finish');
  const committed = events.filter((e) => e.name === 'edge-committed' && e.detail.edge.id === jr.edge?.id).map((e) => e.detail.edge);
  check(committed.length === 1, 'the real-time jump was committed once');
  if (recDataJ && committed.length) {
    const e = committed[0];
    const r = clickErrors(recDataJ, runJ.runId, songA);
    const after = r.preds.filter((p) => p.t > e.tBar).length;
    for (const stem of ['drums', 'other']) {
      const maxAbs = Math.max(...r[stem].map(Math.abs));
      metric(`rtJump.click.${stem}.maxAbsMs`, +maxAbs.toFixed(3), 'ms');
      check(maxAbs <= 3, `real-time jump: ${stem} click error ${maxAbs.toFixed(2)} ms (${r[stem].map((x) => x.toFixed(2)).join(' ')})`);
    }
    metric('rtJump.clicksAfterLanding', after);
    metric('rtJump.requestLeadS', +(e.tIn - tReq).toFixed(3), 's');
    check(after >= 2, `only ${after} recorded clicks after the landing`);
    check(Math.abs(engine.xAtT(e.tBar) - 0) < 1e-6, `x(tBar) = ${engine.xAtT(e.tBar)}`);
  }

  // ---------------------------------------------------------------- three song loads
  const memBefore = await measureMemory();
  metric('memory.beforeSwitchesBytes', memBefore);
  const songs = [
    { name: 'six-20', durationS: 20, stems: STEMS_6 },
    { name: 'four-30', durationS: 30, stems: STEMS_4 },
    { name: 'six-10', durationS: 10, stems: STEMS_6 },
  ];
  let last = null;
  for (const song of songs) {
    const an = analysisOf(song.durationS);
    const report = await engine.load({ pcm: makeSong(song.durationS, song.stems), grid: new Grid(an), analysis: an, durationS: song.durationS });
    const want = song.durationS + 0.5;
    check(engine.bank.size === 6, `${song.name}: ${engine.bank.size} nodes`);
    for (const stem of STEMS_6) {
      const d = report.drops[stem];
      check(d && d.start === 0 && d.end === 0, `${song.name}: dropBuffers(${stem}) replied ${JSON.stringify(d)}`);
      const range = await engine.bank.bufferedRange(stem);
      if (song.stems.includes(stem)) {
        check(Math.abs(report.ends[stem] - want) < 1e-6, `${song.name}: ${stem} end ${report.ends[stem]} ≠ ${want}`);
        check(range && Math.abs(range.end - want) < 1e-6 && range.start === 0, `${song.name}: ${stem} buffered ${JSON.stringify(range)}`);
      } else {
        check(range && range.end === 0, `${song.name}: inactive ${stem} holds ${JSON.stringify(range)}`);
      }
    }
    const inactive = STEMS_6.filter((s) => !song.stems.includes(s));
    check(JSON.stringify([...report.inactive].sort()) === JSON.stringify([...inactive].sort()), `${song.name}: inactive ${report.inactive}`);
    check(engine.bank.loadedStems.length === song.stems.length, `${song.name}: loaded ${engine.bank.loadedStems}`);
    metric(`load.${song.name}.inactive`, report.inactive.join(',') || 'none');
    if (song !== songs[2]) {
      // A short run on each song; the 4-stem song's two extra nodes must stay silent.
      await engine.play({ countIn: false });
      // Click stems are mostly silence between bursts: keep the loudest meter reading of each stem.
      const lv = Object.fromEntries(STEMS_6.map((x) => [x, -Infinity]));
      const pStart = performance.now();
      while (performance.now() - pStart < 1500) {
        await sleep(5);
        for (const [x, db] of Object.entries(engine.mixer.levels())) lv[x] = Math.max(lv[x], db);
      }
      engine.pause();
      // A stopped stretcher's output tail lasts ≈ 0.2 s after its inactive segment (the master is
      // already faded); let it end before the next song is metered.
      await sleep(700);
      for (const s of inactive) check(lv[s] === -Infinity, `${song.name}: inactive ${s} at ${lv[s]} dBFS`);
      check(Number.isFinite(lv.drums), `${song.name}: drums silent`);
    }
    last = song;
  }

  // ---------------------------------------------------------------- the third song from x = 0, recorded
  check(engine.audibleState().x === 0, `x after load ${engine.audibleState().x}`);
  const run3 = await engine.play({ countIn: false });
  check(run3.x0 === 0, `third song starts at x0 = ${run3.x0}`);
  const recData = await record(Math.round((run3.tStart - 0.1) * SR));
  const xHeard = engine.audibleState();
  engine.pause();
  check(recData !== null, 'recording did not finish');
  if (recData) {
    const segs = engine.timeMap.toXSegments(recData.from / SR, Infinity, { runId: run3.runId });
    check(Math.abs(segs.find((s) => s.active).x0) < 1e-9, 'the run starts at x = 0');
    const r = clickErrors(recData, run3.runId, last.durationS);
    check(r.preds.length >= 6, `predicted clicks ${r.preds.length}`);
    for (const stem of ['drums', 'other']) {
      const maxAbs = Math.max(...r[stem].map(Math.abs));
      metric(`song3.click.${stem}.maxAbsMs`, +maxAbs.toFixed(3), 'ms');
      check(maxAbs <= 3, `song 3 ${stem} click error ${maxAbs.toFixed(2)} ms (${r[stem].map((e) => e.toFixed(2)).join(' ')})`);
    }
    metric('song3.firstClickT', +(r.preds[0].t - run3.tStart).toFixed(4), 's after tStart');
    metric('song3.xHeardAfterRecording', +xHeard.x.toFixed(3), 's');
  }
  const memAfter = await measureMemory();
  metric('memory.afterSwitchesBytes', memAfter);
  if (memBefore !== null && memAfter !== null) metric('memory.deltaBytes', memAfter - memBefore);
  check(procErrors.length === 0 && engine.processorErrors === 0, `processorerror on ${procErrors.join(',')}`);
  metric('processorErrors', engine.processorErrors);
  await engine.dispose();
  return { failures, metrics, logs };
}

export default async ({ page, baseURL, log }) => {
  page.on('console', (m) => { if (m.type() === 'warning') log(`page warning: ${m.text()}`); });
  await page.goto(new URL('test/browser/engine-offline.html?host=1', baseURL).href, { waitUntil: 'load' });
  const ok = await page.evaluate(() => globalThis.crossOriginIsolated === true);
  if (!ok) return { ok: false, failures: ['page is not cross-origin isolated'] };
  const r = await page.evaluate(inPage, { playS: 30 });
  for (const l of r.logs) log(l);
  return { ok: r.failures.length === 0, failures: r.failures, metrics: r.metrics };
};
