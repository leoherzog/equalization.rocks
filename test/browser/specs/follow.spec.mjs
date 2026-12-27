// follow spec (ARCHITECTURE.md §8.4–8.6, §13.1): Follow mode through the real app on `basic`.
//
//   node tools/run-browser-tests.mjs follow --profile r3-follow
//
// Setup (test hooks only, no getUserMedia, §13.1):
//   - `basic` is seeded into OPFS with its truth stems under the HTDemucs names (drums, bass, keys → other, vocals,
//     guitar; piano silent) and its truth analysis (stage B 'skipped'), then `importer.repair()` runs stage B, which
//     writes the follower reference from the guitar stem. (The separated guitar stem of the synthetic songs is
//     near silent, so a real import would give no usable reference.)
//   - The instrument is `$S/testsongs/basic/live-guitar-drift.wav` (the guitar re-rendered with another timbre at a
//     drifting tempo, §13.3) played by an AudioBufferSourceNode through `ctx.services.input.setTestSource`. It is
//     started exactly at the run's `tStart` (live time 0 = song position 0 emitted).
//   - Calibration injected for the test source's key: {method: 'cable', rttFrames: 0}; headphones off.
// Checks:
//   0. Before any input: `#input-device` (a wa-select) has no options and is disabled; with the test source it
//      offers exactly "Test source". The knob `#follow-lead` (a wa-slider) stores `followKnob` and speaks its value
//      through `valueFormatter`.
//   1. With no calibration the switch is disabled and `#follow-warning` explains why; the warning text is the
//      `aria-description` of the switch's inner control.
//   2. Run 1 (follow on from the start): TRACK within 3 s of the guitar's entry; no seek before the entry; mean
//      |x_engine − x_live| ≤ 80 ms over [entry + 8 s, end − 4 s]; |κ̂/κ_truth − 1| ≤ 10 % from entry + 16 s; the
//      guitar's mute box is checked and disabled while following without headphones.
//   3. Run 2: follow off at entry + 20 s (the rate returns to κ_ref), on again 5 s later (back to TRACK within 3 s).
//      Over the 10 s after that TRACK, mean |follower − player| ≤ 100 ms and
//      the band's mean |x_engine − x_live| ≤ 150 ms (the resumed run's catch-up seek, §8.5).
//   4. A follower reference of another FEATURE_VERSION (header version 1, listed under featureVersion 1) is
//      detected when the song is reopened and rebuilt at FEATURE_VERSION.
//   5. Leaving the Session Musician tab switches follow mode off; coming back restarts nothing.
//   6. An iPhone (fakes, a phone's window, fingers, a seeded song): from the switch to a running Follow mode inside the
//      card, by measuring through the air and by the estimate; a refusal; a microphone that goes silent, comes back
//      and ends; a restart of the audio. Its microphone hears what the page plays (`phoneMicrophone`), and nothing opens
//      the real one.
// The song is seeded straight into storage rather than imported through wa.mjs importSong: the follower needs the
// truth guitar stem as its reference (see above), which an import cannot give. It is opened from the library row
// with openSong, the way a user does.
// SESSION_FOLLOW_RECORD_REENABLE=<dir> also records the follower worker's input from the re-enable on (fol/record)
// and writes mic/back/state and the control log to <dir> (for an offline replay of run 2).
// Alignment is measured in song position at the same context time: with no navigation edge a = x for the engine
// (a0 = x0 = 0), and a controller seek moves the engine's x while a stays continuous, so x is the musically
// meaningful one; the a-based value is reported too.

import fs from 'node:fs';
import path from 'node:path';
import {
  openSession, wantStep, openSong, selectTab, setChecked, isChecked, setValue, valueOf, optionsOf, innerAttr,
} from '../wa.mjs';
import { noSidewaysScroll, tap } from '../touch.mjs';

export const timeout = 900;

const scratch = process.env.S || (process.env.SESSION_PW ? path.dirname(process.env.SESSION_PW) : '');
const SONGS = process.env.SESSION_TESTSONGS || path.join(scratch, 'testsongs');
const SHOTS = scratch ? path.join(scratch, 'r3', 'shots') : null;

/**
 * Give the page a microphone beside its loudspeaker: getUserMedia() answers with what the page plays (−20 dB) and noise
 * at −70 dBFS, with a second channel of zeros as Safari has it. Refuses as WebKit does while the audio session is for playing only, and with the
 * name in `__mic.refuse`. `__mic.tracks` are the tracks given out; `__mic.mute(on)` does what a call does to the last one.
 */
function phoneMicrophone() {
  if (!navigator.mediaDevices) return; // the blank page before the app
  const mic = { tracks: [], refuse: null, mute: null, types: [] };
  globalThis.__mic = mic;
  const { connect } = AudioNode.prototype;
  const rooms = new WeakMap();
  /** The air of a context: what goes to its destination comes in here too. */
  const room = (ac) => {
    if (!rooms.has(ac)) rooms.set(ac, new GainNode(ac, { gain: 0.1 }));
    return rooms.get(ac);
  };
  AudioNode.prototype.connect = function (to, ...rest) {
    if (to instanceof AudioDestinationNode && this.context instanceof AudioContext) connect.call(this, room(this.context));
    return connect.call(this, to, ...rest);
  };
  navigator.mediaDevices.enumerateDevices = async () => [{ kind: 'audioinput', deviceId: 'mic', label: mic.tracks.length ? 'iPhone Microphone' : '', groupId: '' }];
  navigator.mediaDevices.getUserMedia = async () => {
    const { type } = navigator.audioSession;
    if (type !== 'auto' && type !== 'play-and-record') throw new DOMException('AudioSession category is not compatible with audio capture.', 'InvalidStateError');
    if (mic.refuse) throw new DOMException('Permission denied', mic.refuse);
    const ac = await globalThis.__session.getAudioContext();
    const out = new MediaStreamAudioDestinationNode(ac, { channelCount: 2 });
    const first = new ChannelMergerNode(ac, { numberOfInputs: 2 });
    connect.call(first, out);
    const hiss = new AudioBuffer({ length: ac.sampleRate, sampleRate: ac.sampleRate });
    const samples = hiss.getChannelData(0);
    for (let i = 0; i < samples.length; i++) samples[i] = (Math.random() - 0.5) * 0.001;
    const noise = new AudioBufferSourceNode(ac, { buffer: hiss, loop: true });
    connect.call(noise, first, 0, 0);
    noise.start();
    connect.call(room(ac), first, 0, 0);
    const [track] = out.stream.getAudioTracks();
    let muted = false;
    Object.defineProperties(track, {
      label: { value: 'iPhone Microphone' }, muted: { get: () => muted },
      getSettings: { value: () => ({ deviceId: 'mic', sampleRate: ac.sampleRate }) }, // Safari tells no channelCount
    });
    mic.mute = (on) => {
      muted = on;
      track.dispatchEvent(new Event(on ? 'mute' : 'unmute'));
    };
    mic.tracks.push(track);
    return out.stream;
  };
}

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

  const liveFile = path.join(SONGS, 'basic', 'live-truth-drift.json');
  if (!fs.existsSync(liveFile)) return { ok: false, failures: [`test song missing: ${liveFile} (run tools/make-test-song.py)`], metrics };
  const live = JSON.parse(fs.readFileSync(liveFile, 'utf8'));
  const entry = live.entry;
  const liveEnd = live.durationS;
  /** Song position of the live player at live time τ (truth, 100 Hz, linear). */
  const xLive = (tau) => {
    const i = Math.max(0, Math.min(live.t.length - 2, Math.floor(tau * live.fps)));
    const f = (tau - live.t[i]) / (live.t[i + 1] - live.t[i]);
    return live.x[i] + f * (live.x[i + 1] - live.x[i]);
  };
  const kLive = (tau) => live.ratio[Math.max(0, Math.min(live.ratio.length - 1, Math.round(tau * live.fps)))];

  // ---- page helpers ---------------------------------------------------------------------------------------
  const ready = async () => {
    await page.waitForFunction(() => window.__session?.ready, null, { timeout: 30000 });
    await page.evaluate(() => window.__session.ready);
  };
  /** Poll a page expression (sync) until truthy. */
  const until = async (fn, arg, timeoutMs, what) => {
    const t0 = Date.now();
    for (;;) {
      const v = await page.evaluate(fn, arg);
      if (v) return v;
      if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
      await sleep(50);
    }
  };
  const followStore = () => page.evaluate(() => window.__session.store.get('follow'));
  const ui = () => page.evaluate(() => {
    const $ = (id) => document.getElementById(id);
    const g = $('mix-mute-guitar');
    // `disabled` and `checked` of a wa-switch are read as properties (`checked` is not reflected).
    return {
      toggleDisabled: $('follow-toggle').disabled, toggleChecked: $('follow-toggle').checked,
      warningHidden: $('follow-warning').hidden, warning: $('follow-warning-text').textContent,
      // What the page draws: the callout's computed display and height, not only its hidden property.
      warningShown: getComputedStyle($('follow-warning')).display !== 'none' && $('follow-warning').getBoundingClientRect().height > 0,
      state: $('follow-state').textContent, tempo: $('follow-tempo').textContent, position: $('follow-position').textContent,
      confidence: $('follow-confidence').value, level: $('input-level').value, cardHidden: $('follow').hidden,
      // Drawn widths of the two meters: the Confidence one sits in a row of the readout list.
      meterWidths: [$('follow-confidence').getBoundingClientRect().width, $('input-level').getBoundingClientRect().width],
      allowHidden: $('allow-input').hidden, deviceDisabled: $('input-device').disabled,
      guide: g ? { checked: g.checked, disabled: g.disabled } : null,
    };
  });
  /** The switch's description as the inner control carries it (an id reference cannot cross the shadow root). */
  const toggleDescription = () => innerAttr(page, '#follow-toggle', 'aria-description');

  await openSession(page, baseURL, 'play');
  await page.evaluate(() => {
    window.__ev = [];
    for (const type of ['follow-state', 'error', 'transport', 'edge-committed']) {
      window.__session.bus.addEventListener(type, (e) => {
        const d = e.detail ?? {};
        window.__ev.push({ t: performance.now(), type, state: d.state, display: d.display, enabled: d.enabled, message: d.message, kind: d.edge?.kind });
      });
    }
  });

  // ---- seed `basic` with its truth stems; stage B through importer.repair --------------------------------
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
      const mixRes = await fetch('/_testsongs/basic/mix.wav');
      const mixBytes = await mixRes.arrayBuffer();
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
      await songs.refreshLibrary?.();
      const t0 = performance.now();
      const rep = await S.services.importer.repair(id);
      const m = await songs.get(id);
      return { id, rep, ms: Math.round(performance.now() - t0), followerRefs: m.followerRefs, stageB: m.analysis.stageB };
    });
    songId = r.id;
    metric('seed.repair', { ran: r.rep.ran, stageB: r.stageB, followerRefs: r.followerRefs.length, ms: r.ms });
    check(r.stageB === 'done' && r.followerRefs.length === 1, `repair: ${JSON.stringify(r)}`);
  });

  await step('open the song', async () => {
    // The seeded song's library row has an enabled Play button (separation and analysis are 'done').
    await openSong(page, songId);
    await until(() => {
      const s = window.__session.services.session;
      return s.loaded && !s.busy && window.__session.store.get('song')?.songId;
    }, null, 60000, 'the song to load');
    const s = await page.evaluate(() => ({ stageB: window.__session.services.session.analysis?.stageB, stems: window.__session.store.get('song').stems }));
    check(s.stageB === 'done', `analysis.stageB ${s.stageB}`);
    metric('song.stems', s.stems.join(','));
  });

  // ---- 0. the input controls and the knob -----------------------------------------------------------------
  await step('input controls: device select before and with the test source, channel select', async () => {
    const st = await page.evaluate(() => window.__session.store.get('input'));
    const opts = await optionsOf(page, '#input-device');
    const disabled = await page.evaluate(() => document.getElementById('input-device').disabled);
    metric('input.beforeTestSource', { granted: st?.granted, test: st?.test, options: opts, disabled });
    // The test browser (--use-fake-ui-for-media-stream) may already report microphone permission (Z2 saw it
    // granted); both branches are checked against the store's own state.
    if (!st?.granted) {
      check(opts.length === 0, `#input-device options before permission: ${JSON.stringify(opts)}`);
      check(disabled === true, '#input-device is enabled before permission');
      check(await page.evaluate(() => document.getElementById('input-device').placeholder) === 'Allow audio input first',
        '#input-device placeholder');
      check(await page.evaluate(() => document.getElementById('allow-input').hidden) === false, '#allow-input is hidden before permission');
    } else {
      check(opts.length >= 1 && disabled === false, `#input-device with permission: ${JSON.stringify({ opts, disabled })}`);
    }
    const channelOpts = await optionsOf(page, '#input-channel');
    check(JSON.stringify(channelOpts) === JSON.stringify([['0', 'Input 1'], ['1', 'Input 2'], ['sum', 'Both']]),
      `#input-channel options ${JSON.stringify(channelOpts)}`);
    check(['0', '1', 'sum'].includes(await valueOf(page, '#input-channel')), '#input-channel has no value');
  });

  await step('the band knob: setting, value text', async () => {
    const before = await page.evaluate(() => window.__session.settings.get('followKnob'));
    const shown = await valueOf(page, '#follow-lead');
    check(typeof shown === 'number' && Math.abs(shown - Number(before ?? 0.6)) < 0.026, `#follow-lead ${shown} vs followKnob ${before}`);
    await setValue(page, '#follow-lead', 0.3);
    const stored = await page.evaluate(() => window.__session.settings.get('followKnob'));
    check(Math.abs(stored - 0.3) < 1e-9, `followKnob after the slider moved: ${stored}`);
    const text = await innerAttr(page, '#follow-lead', 'aria-valuetext');
    metric('knob.valueText', text);
    // The kit writes valueFormatter's result to aria-valuetext of the inner [role="slider"].
    check(text === 'The band mostly leads (30 percent)', `#follow-lead value text ${JSON.stringify(text)}`);
    // Put the knob back: the runs below are tuned for the stored value.
    await setValue(page, '#follow-lead', Number(before ?? 0.6));
    check(await page.evaluate(() => window.__session.settings.get('followKnob')) === Number(before ?? 0.6), 'followKnob not restored');
  });

  await step('a refused or failed input shows on the card; the bench link shows only when measuring helps', async () => {
    const read = () => page.evaluate(() => ({
      code: window.__session.store.get('follow').code, shown: !document.getElementById('follow-warning').hidden,
      text: document.getElementById('follow-warning-text').textContent, link: !document.getElementById('follow-bench-link').hidden,
    }));
    await page.evaluate(() => {
      const { input } = window.__session.services;
      window.__realInput = { allow: input.allow, select: input.select };
      input.allow = async () => { throw new DOMException('Permission denied', 'NotAllowedError'); };
      input.select = async () => { throw new Error('Device in use'); };
      document.getElementById('allow-input').click();
    });
    await until(() => /^Audio input was blocked/.test(document.getElementById('follow-warning-text').textContent), null, 5000, 'the blocked-input message');
    const blocked = await read();
    metric('inputError.blocked', blocked);
    check(blocked.shown, 'the callout is hidden after a refused permission');
    if (blocked.code === 'no-permission') check(!blocked.link && !/Allow audio input first/.test(blocked.text), `with no permission: ${JSON.stringify(blocked)}`);
    await page.evaluate(() => document.getElementById('input-channel').dispatchEvent(new Event('change')));
    await until(() => /^That channel could not be chosen: Device in use/.test(document.getElementById('follow-warning-text').textContent), null, 5000, 'the failed-channel message');
    await page.evaluate(() => {
      Object.assign(window.__session.services.input, window.__realInput);
      document.getElementById('input-channel').dispatchEvent(new Event('change'));
    });
    await until(() => !/could not be chosen/.test(document.getElementById('follow-warning-text').textContent), null, 5000, 'the message to clear after a successful choice');
  });

  // ---- 1. preconditions: input, then calibration ---------------------------------------------------------
  await step('no calibration: the switch is disabled and #follow-warning says why', async () => {
    const before = await followStore();
    metric('precondition.beforeTestSource', before.code);
    // The instrument: a stable GainNode fed by one AudioBufferSourceNode per run.
    await page.evaluate(async () => {
      const S = window.__session;
      const ac = await S.getAudioContext();
      if (ac.state !== 'running') await ac.resume();
      const { decodeWav } = await import('/js/dsp/wav.js');
      const w = decodeWav(await (await fetch('/_testsongs/basic/live-guitar-drift.wav')).arrayBuffer());
      const buf = new AudioBuffer({ length: w.channels[0].length, sampleRate: w.sampleRate, numberOfChannels: w.channels.length });
      w.channels.forEach((c, i) => buf.getChannelData(i).set(c));
      window.__liveBuf = buf;
      window.__liveIn = new GainNode(ac, { gain: 1 });
      // Keep the test instrument rendered while Follow mode is off. Chrome renders only what a
      // destination or an automatically pulled node reaches: with the capture gone, the AudioBufferSourceNode's
      // playhead stalled, so after re-enabling the "player" was as far behind the live truth as Follow had been off
      // (5.0 s for a 5.1 s pause, measured from a fol/record of run 2). A real input does not stall. An AnalyserNode
      // is pulled without being connected to anything.
      window.__liveIn.connect(new AnalyserNode(ac));
      // A full run shares one origin: an earlier spec may have saved a calibration for "Test source".
      localStorage.removeItem('session.latency.v1');
      S.services.calibration.refresh();
      S.services.input.setTestSource(window.__liveIn);
      S.settings.set('headphones', false);
    });
    await until(() => window.__session.store.get('follow')?.code === 'no-calibration', null, 10000, 'the no-calibration state');
    // The device select is refilled asynchronously (setOptions waits for the select to render).
    await until(() => Boolean(document.querySelector('#input-device wa-option[value="test-source"]')), null, 5000, 'the test source option');
    await sleep(100);
    const u = await ui();
    metric('precondition.noCalibration', u);
    check(u.toggleDisabled === true, 'the switch is enabled without a calibration');
    check(u.warningHidden === false && /latency/i.test(u.warning) && /test bench/i.test(u.warning), `#follow-warning: ${JSON.stringify(u.warning)} hidden ${u.warningHidden}`);
    check(u.warningShown === true, '#follow-warning is not drawn while follow mode is unavailable');
    check(await page.evaluate(() => document.getElementById('follow-bench-link').checkVisibility()), 'no link to the Test bench without a calibration');
    const desc = await toggleDescription();
    check(desc === u.warning, `switch aria-description ${JSON.stringify(desc)} vs the warning ${JSON.stringify(u.warning)}`);
    check(u.cardHidden === false, '#follow is hidden with a song open');
    check(u.meterWidths[0] >= 100 && u.meterWidths[0] >= u.meterWidths[1] / 3, `the Confidence meter is not drawn wide enough: ${JSON.stringify(u.meterWidths)}`);
    const devOpts = await optionsOf(page, '#input-device');
    check(JSON.stringify(devOpts) === JSON.stringify([['test-source', 'Test source']]), `#input-device with the test source: ${JSON.stringify(devOpts)}`);
    check(await valueOf(page, '#input-device') === 'test-source', '#input-device does not select the test source');
    check(u.deviceDisabled === true, '#input-device is enabled while the test source is set');
    check(u.allowHidden === true, '#allow-input still shows with the test source');
    await shot('01-no-calibration');
    // Inject the calibration for the test source's key.
    const cal = await page.evaluate(async () => {
      const S = window.__session;
      const ac = await S.getAudioContext();
      const { makeCalibration, saveCalibration } = await import('/js/audio/calibrate.js');
      const c = makeCalibration({
        method: 'cable', rttFrames: 0, sampleRate: ac.sampleRate, runs: 5, psr: 50, renderQuantumSize: ac.renderQuantumSize ?? 128,
        baseLatency: ac.baseLatency, outputLatency: ac.outputLatency, engineOffsetMs: 0, loopChannel: 1, headphones: false,
        inputLabel: S.store.get('input').label, sinkId: '',
      });
      saveCalibration(c);
      return S.services.calibration.refresh();
    });
    check(cal && cal.rttFrames === 0 && cal.method === 'cable', `calibration ${JSON.stringify(cal)}`);
    await until(() => window.__session.store.get('follow')?.available === true, null, 10000, 'follow mode to become available');
    await sleep(100);
    const v = await ui();
    metric('precondition.calibrated', { toggleDisabled: v.toggleDisabled, warningHidden: v.warningHidden });
    check(v.toggleDisabled === false && v.warningHidden === true, `after calibrating: ${JSON.stringify(v)}`);
    check(v.warningShown === false, '#follow-warning is still drawn after calibrating');
    await shot('02-calibrated');
    const descAfter = await toggleDescription();
    check(descAfter === null, `switch aria-description after calibrating: ${JSON.stringify(descAfter)}`);
  });

  /** Start a run with the live take starting at its tStart; recorders on. */
  const startRun = () => page.evaluate(async () => {
    const S = window.__session;
    const eng = S.services.session.engine;
    const ac = eng.context;
    const follow = S.services.follow;
    const rec = { updates: [], diags: [], samples: [], run: null };
    window.__rec = rec;
    const src = new AudioBufferSourceNode(ac, { buffer: window.__liveBuf });
    src.connect(window.__liveIn);
    window.__src = src;
    eng.addEventListener('run-start', (e) => {
      rec.run = { ...e.detail };
      src.start(e.detail.tStart);
    }, { once: true });
    window.__unsub?.forEach((u) => u());
    window.__unsub = [
      follow.onUpdate((u) => rec.updates.push([u.tCap, u.state, u.refSec, u.arrSec, u.conf, u.remapSec, u.runId])),
      follow.onControl((d) => rec.diags.push([d.t, d.kappaHat, d.e, d.b, d.rate, d.seek ? d.seek.deltaS : null, d.mode, d.bandLeads, d.c])),
    ];
    clearInterval(window.__sampler);
    window.__sampler = setInterval(() => {
      const t = ac.currentTime;
      const p = eng.timeMap.at(t);
      rec.samples.push([t, p.x, p.a, p.rate, eng.state, S.store.get('follow').enabled ? 1 : 0]);
    }, 50);
    await S.services.session.play({ countIn: false });
    return rec.run;
  });
  const stopRun = () => page.evaluate(async () => {
    const S = window.__session;
    clearInterval(window.__sampler);
    try { window.__src.stop(); } catch { /* not started */ }
    window.__src.disconnect();
    S.services.session.stop();
  });
  const fetchRec = () => page.evaluate(() => window.__rec);

  // ---- 2. run 1: follow on from the start ----------------------------------------------------------------
  let run1 = null;
  await step('run 1: follow the drifting take through the song', async () => {
    await setChecked(page, '#follow-toggle', true);
    await until(() => window.__session.store.get('follow')?.phase === 'on', null, 20000, 'follow mode on');
    await sleep(150);
    const g = await ui();
    metric('run1.guideWhileFollowing', g.guide);
    check(g.guide?.checked === true && g.guide?.disabled === true, `guitar mute box while following: ${JSON.stringify(g.guide)}`);
    check(g.toggleChecked === true, 'the switch is not checked');
    const run = await startRun();
    check(run && Number.isFinite(run.tStart), `run-start ${JSON.stringify(run)}`);
    // Mid-run UI snapshot in the second verse.
    await until((t) => window.__session.services.session.engine.context.currentTime > t, run.tStart + 60, 90000, 'live time 60 s');
    const mid = await ui();
    metric('run1.uiAt60s', mid);
    check(['Locked on', 'Listening', 'Waiting for you', 'Lost you: holding tempo'].includes(mid.state), `#follow-state ${mid.state}`);
    check(/BPM$/.test(mid.tempo), `#follow-tempo ${mid.tempo}`);
    await shot('02-following');
    await until(() => window.__session.services.session.engine.state === 'stopped', null, 120000, 'the song to end');
    await stopRun();
    run1 = await fetchRec();
  });

  if (run1?.run && scratch) {
    // The raw run (updates, controller ticks, engine samples) for later analysis.
    fs.mkdirSync(path.join(scratch, 'results'), { recursive: true });
    fs.writeFileSync(path.join(scratch, 'results', 'follow-run1.json'), JSON.stringify({ entry, liveEnd, ...run1 }));
  }
  if (run1?.run) {
    await step('run 1 metrics', async () => {
      const t0 = run1.run.tStart;
      const tEntry = t0 + entry;
      const ups = run1.updates.filter((u) => u[6] === run1.run.runId);
      // TRACK within 3 s of the entry.
      const firstTrack = ups.find((u) => u[0] >= tEntry - 0.02 && u[1] === 'TRACK');
      const trackAfter = firstTrack ? firstTrack[0] - tEntry : null;
      const preStates = [...new Set(ups.filter((u) => u[0] < tEntry).map((u) => u[1]))];
      metric('run1.trackAfterEntryS', trackAfter === null ? null : Number(trackAfter.toFixed(3)));
      metric('run1.statesBeforeEntry', preStates.join(','));
      check(trackAfter !== null && trackAfter <= 3, `TRACK ${trackAfter} s after the entry`);
      // No seek before the entry; all seeks.
      const seeks = run1.diags.filter((d) => d[5] !== null);
      metric('run1.seeks', seeks.map((d) => ({ tLive: Number((d[0] - t0).toFixed(2)), deltaS: Number(d[5].toFixed(3)) })));
      check(seeks.filter((d) => d[0] < tEntry).length === 0, `seeks before the entry: ${JSON.stringify(seeks.filter((d) => d[0] < tEntry))}`);
      // Alignment over [entry + 8, end − 4] (live time).
      const win = run1.samples.filter((s) => s[0] - t0 >= entry + 8 && s[0] - t0 <= liveEnd - 4 && s[4] === 'playing');
      const errX = win.map((s) => s[1] - xLive(s[0] - t0));
      const errA = win.map((s) => s[2] - xLive(s[0] - t0));
      const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
      const absX = errX.map(Math.abs);
      const sorted = [...absX].sort((a, b) => a - b);
      metric('run1.alignment', {
        samples: win.length, meanAbsMs: Number((mean(absX) * 1000).toFixed(1)), medianAbsMs: Number((sorted[Math.floor(sorted.length / 2)] * 1000).toFixed(1)),
        p95AbsMs: Number((sorted[Math.floor(sorted.length * 0.95)] * 1000).toFixed(1)), maxAbsMs: Number((sorted[sorted.length - 1] * 1000).toFixed(1)),
        meanSignedMs: Number((mean(errX) * 1000).toFixed(1)), meanAbsAMs: Number((mean(errA.map(Math.abs)) * 1000).toFixed(1)),
      });
      check(win.length > 1500, `only ${win.length} alignment samples`);
      check(mean(absX) <= 0.080, `mean |x_engine − x_live| ${(mean(absX) * 1000).toFixed(1)} ms > 80 ms`);
      // Per 10 s of live time.
      const per = [];
      for (let a = Math.ceil(entry + 8); a < liveEnd - 4; a += 10) {
        const w = win.filter((s) => s[0] - t0 >= a && s[0] - t0 < a + 10).map((s) => Math.abs(s[1] - xLive(s[0] - t0)));
        if (w.length) per.push([a, Number((mean(w) * 1000).toFixed(0))]);
      }
      metric('run1.alignmentPer10s', per);
      // κ̂ against the truth from entry + 16 s.
      const kd = run1.diags.filter((d) => d[0] - t0 >= entry + 16 && d[0] - t0 <= liveEnd);
      const kErr = kd.map((d) => Math.abs(d[1] / kLive(d[0] - t0) - 1));
      const kMax = Math.max(...kErr);
      metric('run1.kappa', { ticks: kd.length, maxRelErrPct: Number((kMax * 100).toFixed(2)), meanRelErrPct: Number((mean(kErr) * 100).toFixed(2)) });
      check(kd.length > 1000 && kMax <= 0.10, `max |κ̂/κ_truth − 1| ${(kMax * 100).toFixed(2)} %`);
      // States, confidence and the controller per section (confidence is low early in chorus 2).
      const sections = [['verse 1', 8, 24], ['chorus 1', 24, 40], ['verse 2', 40, 56], ['chorus 2', 56, 72], ['solo', 72, 88], ['chorus 3', 88, 104], ['outro', 104, 112]];
      const bySection = sections.map(([name, xa, xb]) => {
        const u = ups.filter((v) => v[2] >= xa && v[2] < xb);
        const tr = u.filter((v) => v[1] === 'TRACK');
        const d = run1.diags.filter((v) => { const x = xLive(v[0] - t0); return x >= xa && x < xb; });
        const modes = {};
        for (const v of d) modes[v[6]] = (modes[v[6]] ?? 0) + 1;
        return { name, updates: u.length, trackPct: u.length ? Math.round((100 * tr.length) / u.length) : null, confGe05Pct: tr.length ? Math.round((100 * tr.filter((v) => v[4] >= 0.5).length) / tr.length) : null, modes };
      });
      metric('run1.bySection', bySection);
      const b = run1.diags[run1.diags.length - 1];
      metric('run1.final', { kappaHat: b[1], biasMs: Number((b[3] * 1000).toFixed(1)) });
    });
  }

  // ---- 3. run 2: off at entry + 20 s, on again 5 s later ------------------------------------------------
  await step('run 2: switch off mid-song (rate back to κ_ref), on again (TRACK within 3 s)', async () => {
    const run = await startRun();
    const t0 = run.tStart;
    await until((t) => window.__session.services.session.engine.context.currentTime > t, t0 + entry + 20, 60000, 'entry + 20 s');
    const offAt = await page.evaluate(() => window.__session.services.session.engine.context.currentTime);
    await setChecked(page, '#follow-toggle', false);
    await until(() => window.__session.store.get('follow')?.enabled === false, null, 10000, 'follow mode off');
    // The rate returns to κ_ref (planner slew 0.2/s); the next segments carry it.
    const back = await until(() => {
      const e = window.__session.services.session.engine;
      const ac = e.context;
      const r = e.timeMap.at(ac.currentTime + e.planner.lSched + 0.05).rate;
      return Math.abs(r - e.tempoPct / 100) < 1e-4 ? { t: ac.currentTime, r, ref: e.tempoPct / 100 } : null;
    }, null, 10000, 'the rate to return to κ_ref');
    metric('run2.rateBackToKappaRefS', Number((back.t - offAt).toFixed(3)));
    const off = await ui();
    metric('run2.uiOff', { state: off.state, guide: off.guide, toggleChecked: off.toggleChecked });
    check(off.toggleChecked === false && off.state === 'Off', `UI after switching off: ${JSON.stringify(off)}`);
    check(off.guide?.disabled === false, `guitar mute box still disabled after follow off: ${JSON.stringify(off.guide)}`);
    const rate = await page.evaluate(() => window.__session.services.session.engine.audibleState().rate);
    await until((t) => window.__session.services.session.engine.context.currentTime > t, t0 + entry + 25, 30000, 'entry + 25 s');
    await setChecked(page, '#follow-toggle', true);
    await until(() => window.__session.store.get('follow')?.phase === 'on', null, 20000, 'follow mode on again');
    const onAt = await page.evaluate(() => window.__session.services.session.engine.context.currentTime);
    if (process.env.SESSION_FOLLOW_RECORD_REENABLE) {
      await page.evaluate(async () => {
        const { getWorker } = await import('/js/util/worker-pool.js');
        await getWorker('follower').call('fol/record', { takeId: 't3dbg', paths: { dir: ['t3dbg'] } });
      });
    }
    const tr = await until((t) => {
      const u = window.__rec.updates.find((v) => v[0] >= t && v[1] === 'TRACK');
      return u ? { tCap: u[0] } : null;
    }, onAt, 10000, 'TRACK after re-enabling');
    // The synthetic fol/start: where it seeded the follower against the live truth (RT = 0: the player's position
    // at capture time tStart).
    const ls = await page.evaluate(() => window.__session.services.follow.lastStart);
    const seedErrMs = ls?.synthetic ? Number(((ls.x0 - xLive(ls.tStart - t0)) * 1000).toFixed(1)) : null;
    metric('run2.reenable', { onAtLive: Number((onAt - t0).toFixed(2)), trackAfterS: Number((tr.tCap - onAt).toFixed(3)), audibleRateWhileOff: rate, seed: ls ? { synthetic: ls.synthetic, x0: Number(ls.x0.toFixed(3)), kappa: Number(ls.kappa.toFixed(4)), errMs: seedErrMs } : null });
    check(ls?.synthetic === true, `re-enabling while playing did not send a synthetic fol/start: ${JSON.stringify(ls)}`);
    check(tr.tCap - onAt <= 3, `TRACK ${tr.tCap - onAt} s after re-enabling`);
    const g = await ui();
    check(g.guide?.checked === true && g.guide?.disabled === true, `guitar mute box after re-enabling: ${JSON.stringify(g.guide)}`);
    // Ten more seconds after the TRACK, then stop and switch off (the learned bias is saved to the calibration).
    await until((t) => window.__session.services.session.engine.context.currentTime > t, tr.tCap + 10.3, 20000, '10 s after TRACK');
    const rec = await fetchRec();
    if (scratch) {
      fs.mkdirSync(path.join(scratch, 'results'), { recursive: true });
      fs.writeFileSync(path.join(scratch, 'results', 'follow-run2.json'), JSON.stringify({ entry, liveEnd, offAt, onAt, ...rec }));
    }
    if (process.env.SESSION_FOLLOW_RECORD_REENABLE) {
      const dump = await page.evaluate(async () => {
        const { getWorker } = await import('/js/util/worker-pool.js');
        const res = await getWorker('follower').call('fol/record', { takeId: null });
        const { readFile } = await import('/js/storage/opfs.js');
        const b64 = (buf) => {
          const u8 = new Uint8Array(buf);
          let s = '';
          for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
          return btoa(s);
        };
        return { res, mic: b64(await readFile(['t3dbg', 'mic.f32'])), back: b64(await readFile(['t3dbg', 'back.f32'])), state: b64(await readFile(['t3dbg', 'follower-state.bin'])), lastStart: window.__session.services.follow.lastStart };
      });
      const dir = process.env.SESSION_FOLLOW_RECORD_REENABLE;
      fs.mkdirSync(dir, { recursive: true });
      for (const k of ['mic', 'back', 'state']) fs.writeFileSync(path.join(dir, `${k}.bin`), Buffer.from(dump[k], 'base64'));
      fs.writeFileSync(path.join(dir, 'record.json'), JSON.stringify({ res: dump.res, lastStart: dump.lastStart, onAt, t0 }));
    }
    const after = rec.updates.filter((u) => u[0] >= onAt && u[0] <= onAt + 10);
    const err = after.filter((u) => u[1] === 'TRACK').map((u) => Math.abs(u[2] - xLive(u[0] - t0)));
    const eng = rec.samples.filter((v) => v[0] >= onAt && v[0] <= onAt + 10).map((v) => Math.abs(v[1] - xLive(v[0] - t0)));
    const avg = (a) => (a.length ? Number(((a.reduce((x, y) => x + y, 0) / a.length) * 1000).toFixed(1)) : null);
    metric('run2.afterReenable', { updates: after.length, trackPct: Math.round((100 * err.length) / Math.max(1, after.length)), followerMeanErrMs: avg(err), engineMeanErrMs: avg(eng), engineMaxErrMs: eng.length ? Number((Math.max(...eng) * 1000).toFixed(1)) : null });
    // The 10 s after the follower is back in TRACK.
    const afterT = rec.updates.filter((u) => u[0] >= tr.tCap && u[0] <= tr.tCap + 10);
    const errT = afterT.filter((u) => u[1] === 'TRACK').map((u) => Math.abs(u[2] - xLive(u[0] - t0)));
    const errAll = afterT.map((u) => Math.abs(u[2] - xLive(u[0] - t0)));
    const engT = rec.samples.filter((v) => v[0] >= tr.tCap && v[0] <= tr.tCap + 10).map((v) => Math.abs(v[1] - xLive(v[0] - t0)));
    metric('run2.afterTrack', { updates: afterT.length, trackPct: Math.round((100 * errT.length) / Math.max(1, afterT.length)), followerMeanErrMs: avg(errT), followerAllMeanErrMs: avg(errAll), engineMeanErrMs: avg(engT), engineMaxErrMs: engT.length ? Number((Math.max(...engT) * 1000).toFixed(1)) : null, states: [...new Set(afterT.map((u) => u[1]))].join(',') });
    check(errT.length > 300 && /** @type {number} */ (avg(errT)) <= 100, `follower after re-enabling: mean ${avg(errT)} ms over ${errT.length} TRACK updates (> 100 ms)`);
    // The band's error: it played at κ_ref, ≈ 0.23 s behind the accelerating player, while follow was off. The run is a
    // resumed one (seeded at the player's extrapolated position), so the controller closes that lag with one catch-up
    // seek once the first lock has held 1 s (§8.5); without it the probation's ramp leaves the
    // band 152–169 ms off over these 10 s.
    const catchUp = rec.diags.filter((d) => d[0] >= onAt && d[5] !== null).map((d) => ({ afterTrackS: Number((d[0] - tr.tCap).toFixed(2)), deltaS: Number(d[5].toFixed(3)) }));
    metric('run2.seeksAfterReenable', catchUp);
    metric('run2.resume', ls?.resume ?? null);
    check(ls?.resume === true, `the synthetic start after a recent lock is not a resumed run: ${JSON.stringify(ls)}`);
    check(engT.length > 150 && /** @type {number} */ (avg(engT)) <= 150, `band after re-enabling: mean ${avg(engT)} ms over ${engT.length} samples (> 150 ms)`);
    await stopRun();
    await setChecked(page, '#follow-toggle', false);
    await until(() => window.__session.store.get('follow')?.enabled === false, null, 10000, 'follow mode off at the end');
    const cal = await page.evaluate(() => window.__session.services.calibration.current);
    const biasMs = cal?.parts.guitar?.biasMs ?? 0;
    metric('run2.savedBiasMs', biasMs);
    check(cal && Number.isFinite(biasMs), `calibration after switching off: ${JSON.stringify(cal)}`);
  });

  // ---- 4. a reference of another FEATURE_VERSION is rebuilt on open ------------------------------
  await step('an old-version follower reference is detected on reopening and rebuilt at FEATURE_VERSION', async () => {
    const r = await page.evaluate(async (id) => {
      const S = window.__session;
      const songs = S.services.songs;
      const { FEATURE_VERSION } = await import('/js/contracts/constants.js');
      const { readFile, writeFile, remove, exists } = await import('/js/storage/opfs.js');
      const { decodeRef, encodeRef } = await import('/js/follow/reference.js');
      const m0 = await songs.get(id);
      const model = m0.separation.modelId;
      const cur = songs.paths(id).followerRef(44100, model, 'guitar');
      const ref = decodeRef(await readFile(cur));
      // Header version 1, under the version-1 name and entry.
      const old = { ...ref, meta: { ...ref.meta, version: 1 } };
      const oldName = cur[cur.length - 1].replace(`-f${FEATURE_VERSION}-`, '-f1-');
      const oldPath = [...cur.slice(0, -1), oldName];
      S.services.session.close();
      await writeFile(oldPath, encodeRef(old));
      await remove(cur);
      const rel = m0.followerRefs.find((x) => x.featureVersion === FEATURE_VERSION).file.replace(/[^/]+$/, oldName);
      await songs.patch(id, () => ({ followerRefs: [{ sr: 44100, featureVersion: 1, modelId: model, stem: 'guitar', file: rel }] }));
      const before = S.store.get('follow');
      await S.services.session.open(id);
      const t0 = performance.now();
      let m = null;
      while (performance.now() - t0 < 60000) {
        m = await songs.get(id);
        if (m.followerRefs.some((x) => x.featureVersion === FEATURE_VERSION && x.modelId === model)) break;
        await new Promise((res) => setTimeout(res, 100));
      }
      const ok = m.followerRefs.some((x) => x.featureVersion === FEATURE_VERSION && x.modelId === model);
      const rebuilt = ok && (await exists(cur)) ? decodeRef(await readFile(cur)).meta : null;
      return {
        featureVersion: FEATURE_VERSION, ms: Math.round(performance.now() - t0), refs: m.followerRefs, oldKept: await exists(oldPath),
        rebuilt: rebuilt && { version: rebuilt.version, onsetScaleFloor: rebuilt.onsetScaleFloor, nRef: rebuilt.nRef },
        availableAfter: S.store.get('follow').available, codeBefore: before.code,
      };
    }, songId);
    metric('oldReference.rebuild', r);
    check(r.featureVersion >= 2, `FEATURE_VERSION ${r.featureVersion}`);
    check(r.rebuilt && r.rebuilt.version === r.featureVersion && Number.isFinite(r.rebuilt.onsetScaleFloor), `rebuilt reference: ${JSON.stringify(r)}`);
    await until(() => window.__session.store.get('follow')?.available === true, null, 20000, 'follow mode available with the rebuilt reference');
  });

  // ---- 5. leaving the tab -----------------------------------------------------------------
  await step('leaving the tab switches follow mode off; returning restarts nothing', async () => {
    await setChecked(page, '#follow-toggle', true);
    await until(() => window.__session.store.get('follow')?.phase === 'on', null, 20000, 'follow mode on before leaving');
    await selectTab(page, 'mixer');
    await until(() => window.__session.store.get('follow')?.enabled === false, null, 10000, 'follow mode off after leaving');
    await selectTab(page, 'session');
    await page.waitForFunction(() => !document.getElementById('play').hidden, null, { timeout: 10000 });
    await sleep(300);
    const u = await ui();
    metric('leave.afterReturn', { toggleChecked: u.toggleChecked, state: u.state, enabled: (await followStore()).enabled });
    check(u.toggleChecked === false && !(await isChecked(page, '#follow-toggle')), 'the switch is checked again after returning');
    check(u.state === 'Off', `#follow-state after returning: ${u.state}`);
    check((await followStore()).enabled === false, 'follow mode restarted by itself after returning');
  });

  // ---- 6. an iPhone ------------------------------------------------------------------------
  /** The page of the phone, opened by the first of its steps. @type {any} */
  let phone = null;
  const onPhone = async () => {
    if (phone) return;
    const context = await launch({ device: 'phone', fakes: 'ios', contextOptions: { baseURL } });
    await context.addInitScript(phoneMicrophone);
    phone = await context.newPage();
    await openSession(phone, baseURL, 'play');
    await phone.evaluate(async () => {
      const S = window.__session;
      const { seedSong } = await import('/test/browser/seed.js');
      await S.services.session.open(await seedSong(S));
      S.settings.set('headphones', false);
    });
    await phone.waitForFunction(() => window.__session.store.get('follow')?.startable, null, { timeout: 20000 });
  };
  const card = () => phone.evaluate(() => {
    const seen = (el) => el.checkVisibility();
    const setup = document.getElementById('follow-setup');
    const warning = document.getElementById('follow-warning');
    const f = window.__session.store.get('follow');
    return {
      on: f.enabled, state: document.getElementById('follow-state').textContent, display: f.display, step: f.setup?.step ?? null, codes: f.warningCodes, checked: document.getElementById('follow-toggle').checked,
      setup: seen(setup) ? setup.querySelector('[data-field="text"]').textContent : null, error: setup.querySelector('[data-field="error"]').textContent,
      buttons: [...setup.querySelectorAll('wa-button')].filter(seen).map((b) => b.textContent),
      warning: seen(warning) ? document.getElementById('follow-warning-text').textContent : null,
      measure: seen(warning.querySelector('[data-setup="open"]')), bench: seen(document.getElementById('follow-bench-link')),
      session: navigator.audioSession.type, live: window.__mic.tracks.filter((t) => t.readyState === 'live').length, asked: window.__mic.tracks.length,
      view: location.hash, channel: window.__session.store.get('input').channel, channels: window.__session.store.get('input').channels,
      channelChoice: !document.getElementById('input-channel').disabled,
    };
  });
  const phoneUntil = (fn, what, timeoutMs = 10000) => phone.waitForFunction(fn, null, { timeout: timeoutMs, polling: 20 })
    .catch(async () => { throw new Error(`timed out waiting for ${what}: ${JSON.stringify(await card())}`); });
  const press = (action) => tap(phone, `#follow-setup [data-setup="${action}"]`);
  const focusIs = async (selector, what) => {
    const on = await phone.evaluate(() => document.activeElement?.id || document.activeElement?.dataset.setup || document.activeElement?.localName);
    check(await phone.evaluate((s) => document.activeElement?.matches(s), selector), `${what}: the focus is on ${on}`);
  };
  const same = (got, want, what) => check(Object.entries(want).every(([k, v]) => JSON.stringify(got[k]) === JSON.stringify(v)), `${what}: ${JSON.stringify(got)}`);
  const phoneShot = async (name) => {
    if (SHOTS) await phone.locator('#follow').screenshot({ path: path.join(SHOTS, `follow-phone-${name}.png`) }).catch(() => {});
  };

  await step('phone: a refusal switches back with one sentence', async () => {
    await onPhone();
    same(await card(), { on: false, warning: null, setup: null, asked: 0 }, 'before the first tap');
    await phone.evaluate(() => { window.__mic.refuse = 'NotAllowedError'; });
    await tap(phone, '#follow-toggle');
    await phoneUntil(() => !document.getElementById('follow-warning').hidden, 'the refusal');
    same(await card(), {
      on: false, checked: false, setup: null, session: 'playback', bench: false,
      warning: 'The microphone is blocked: allow it for this website in the browser’s page menu or in the Settings app, then try again.',
    }, 'after a refusal');
    await phone.evaluate(() => { window.__mic.refuse = null; });
  });

  await step('phone: from the switch to Follow mode in the card, through the air', async () => {
    await onPhone();
    const before = await card();
    await tap(phone, '#follow-toggle');
    await phoneUntil(() => window.__session.store.get('follow').setup, 'the setup');
    const steps = [await card()];
    await focusIs('[data-setup="step"]', 'the setup that opens');
    await phoneShot('headphones');
    await press('step');
    await phoneUntil(() => window.__session.store.get('follow').setup?.step === 'listen', 'the silence step');
    steps.push(await card());
    await press('step');
    await phoneUntil(() => window.__session.store.get('follow').setup?.step === 'measure', 'the measuring step');
    steps.push(await card());
    await phoneShot('measure');
    check(await noSidewaysScroll(phone), 'the setup makes the page wider than the phone');
    await press('step');
    await phoneUntil(() => window.__session.store.get('follow').phase === 'on', 'Follow mode after measuring', 60000);
    const on = await card();
    const cal = await phone.evaluate(() => window.__session.store.get('calibration'));
    metric('phone.measured', { steps, on, rttMs: cal.rttMs, psr: cal.psr, method: cal.method, loopChannel: cal.loopChannel, route: cal.route, guitar: cal.parts.guitar });
    same(before, { session: 'playback' }, 'before');
    same(steps[0], {
      setup: 'Use headphones. With the speaker the device hears the band and loses you.', checked: true, warning: null, session: 'play-and-record',
      buttons: ['I use headphones', 'Go on without headphones', 'Use the estimate', 'Not now'],
    }, 'the first step');
    same(steps[1], { setup: 'Press Listen, then stay quiet for 2 seconds.', buttons: ['Listen', 'Use the estimate', 'Not now'] }, 'the second step');
    same(steps[2], { setup: 'Hold one earpiece to the microphone, then press Measure.', buttons: ['Measure', 'Use the estimate', 'Not now'] }, 'the third step');
    same(on, { on: true, setup: null, warning: null, session: 'play-and-record', asked: 1, live: 1, view: '#session/play' }, 'Follow mode after measuring');
    same(on, { channel: 0, channels: 1, channelChoice: false }, 'the input with a silent second channel');
    check(cal.method === 'acoustic' && cal.loopChannel === 0 && cal.rttMs > 0 && cal.rttMs < 200, `the measurement: ${JSON.stringify(cal)}`);
    check(cal.parts.guitar.noiseFloorDb > -120 && cal.parts.guitar.noiseFloorDb < -20, `the noise floor: ${cal.parts.guitar.noiseFloorDb}`);
    await phoneShot('on');
  });

  await step('phone: a silent microphone holds the follower; Play goes on; an ended track is opened again', async () => {
    await phone.evaluate(async () => {
      const S = window.__session;
      window.__updates = 0;
      S.services.follow.onUpdate(() => { window.__updates++; });
      await S.services.session.play();
    });
    await phoneUntil(() => window.__session.services.session.engine.state === 'playing' && window.__updates > 10, 'the follower to run', 15000);
    const muted = await phone.evaluate(async () => {
      const S = window.__session;
      const t0 = performance.now();
      const { currentTime } = S.services.session.engine.context;
      window.__mic.mute(true);
      while (S.store.get('follow').display !== 'waiting' && performance.now() - t0 < 5000) await new Promise((r) => { setTimeout(r, 5); });
      const heldMs = performance.now() - t0;
      await new Promise((r) => { setTimeout(r, 300); });
      const at = window.__updates;
      const x = S.services.session.engine.xAtT(S.services.session.engine.context.currentTime);
      await new Promise((r) => { setTimeout(r, 1000); });
      const ac = S.services.session.engine.context;
      return { heldMs, late: window.__updates - at, rate: S.services.session.engine.xAtT(ac.currentTime) - x, playing: S.services.session.engine.state, t: ac.currentTime - currentTime };
    });
    const waiting = await card();
    await phoneShot('waiting');
    metric('phone.muted', { ...muted, waiting });
    check(muted.heldMs <= 500 && muted.late === 0 && muted.playing === 'playing', `the hold: ${JSON.stringify(muted)}`);
    check(Math.abs(muted.rate - 1) < 0.1, `the band went on at ${muted.rate} s in a second`);
    same(waiting, { on: true, warning: 'Follow mode is waiting for the microphone.' }, 'while it is silent');

    // The call is over: the user presses Play.
    const again = await phone.evaluate(async () => {
      const S = window.__session;
      const { session, follow } = S.services;
      const first = follow.lastStart.runId;
      session.pause();
      window.__mic.mute(false);
      await new Promise((r) => { setTimeout(r, 300); });
      window.__updates = 0;
      await session.play();
      return first;
    });
    await phoneUntil(() => window.__updates > 10, 'the follower after unmute');
    const run = await phone.evaluate(() => window.__session.services.follow.lastStart);
    check(run.runId !== again && run.synthetic === false, `the run after Play: ${JSON.stringify({ first: again, run })}`);
    same(await card(), { on: true, warning: null, asked: 1 }, 'after unmute and Play');

    // A call that ended the track: Play opens it again.
    await phone.evaluate(async () => {
      const S = window.__session;
      const track = window.__mic.tracks.at(-1);
      track.stop();
      track.dispatchEvent(new Event('ended'));
      S.services.session.pause();
      await new Promise((r) => { setTimeout(r, 300); });
      window.__ended = navigator.audioSession.type;
      window.__updates = 0;
      await S.services.session.play();
    });
    await phoneUntil(() => window.__updates > 10, 'the follower on the new track');
    const back = await card();
    metric('phone.ended', back);
    check(await phone.evaluate(() => window.__ended) === 'playback', 'the ended track kept the audio session');
    same(back, { on: true, warning: null, asked: 2, live: 1, session: 'play-and-record' }, 'after the track has ended');
    await tap(phone, '#follow-toggle');
    await phoneUntil(() => window.__session.store.get('follow').phase === 'off', 'Follow mode off');
    same(await card(), { live: 0, session: 'playback' }, 'after switching off');
    await phone.evaluate(() => window.__session.services.session.pause());

    // With the measurement one tap is enough. Switching off twice releases the microphone once.
    await tap(phone, '#follow-toggle');
    await phoneUntil(() => window.__session.store.get('follow').phase === 'on', 'Follow mode after one tap');
    same(await card(), { on: true, setup: null, warning: null, state: 'Listening', live: 1, session: 'play-and-record' }, 'after one tap');
    await phone.evaluate(async () => {
      const { follow } = window.__session.services;
      await Promise.all([follow.disable(), follow.disable()]);
    });
    same(await card(), { live: 0, session: 'playback' }, 'after switching off twice');
  });

  await step('phone: after a restart of the audio the measurement counts no more; the estimate leads there too', async () => {
    const said = 'The audio was restarted. Measure the latency again.';
    await phone.evaluate(async () => {
      const { EV, emit } = await import('/js/contracts/events.js');
      emit(window.__session.bus, EV.AUDIO_LIFE, { state: 'running', restarted: true });
    });
    await phoneUntil(() => window.__session.store.get('follow').warningCodes?.includes('restarted'), 'the warning');
    same(await card(), { warning: said, measure: true, bench: false }, 'after the restart');
    await phoneShot('restarted');
    const size = phone.viewportSize();
    await phone.setViewportSize({ width: 195, height: 422 });
    const cut = await phone.evaluate(() => [...document.querySelectorAll('#follow-warning-text, #follow-warning wa-button')].concat(document.getElementById('follow-warning').shadowRoot.querySelector('[part~="message"]'))
      .filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => `${el.localName} ${el.scrollWidth} in ${el.clientWidth}`));
    check(cut.length === 0, `the warning at 200%: ${cut}`);
    await phoneShot('restarted-200');
    await phone.setViewportSize(size);
    await tap(phone, '#follow-warning [data-setup="open"]');
    await phoneUntil(() => window.__session.store.get('follow').setup, 'the setup from the warning');
    same(await card(), { step: 'listen', warning: null, live: 1 }, 'the setup from the warning');
    await focusIs('[data-setup="step"]', 'the setup from the warning');
    await press('close');
    await phoneUntil(() => !window.__session.store.get('follow').setup, 'the end of the setup');
    same(await card(), { live: 0, session: 'playback', checked: false }, 'after Not now');
    await focusIs('#follow-title', 'after Not now');

    await phone.evaluate(() => {
      localStorage.removeItem('session.latency.v1');
      window.__session.services.calibration.refresh();
      window.__session.settings.set('headphones', false);
    });
    await tap(phone, '#follow-toggle');
    await phoneUntil(() => window.__session.store.get('follow').setup, 'the setup without a calibration');
    await press('speaker');
    await phoneUntil(() => window.__session.store.get('follow').setup?.step === 'listen', 'the step after the headphones');
    await focusIs('[data-setup="step"]', 'after Go on without headphones');
    await phone.evaluate(() => { window.__session.settings.set('headphones', true); });
    await press('estimate');
    await phoneUntil(() => window.__session.store.get('follow').phase === 'on', 'Follow mode with the estimate');
    const on = await card();
    metric('phone.estimate', on);
    same(on, { on: true, codes: ['estimate'], view: '#session/play', measure: true }, 'with the estimate');
    await tap(phone, '#follow-toggle');
    await phoneUntil(() => window.__session.store.get('follow').phase === 'off', 'Follow mode off');
  });

  await step('no alerts and no error events', async () => {
    const r = await page.evaluate(() => ({
      alerts: [...document.querySelectorAll('#alerts wa-callout')].map((a) => a.textContent.trim().slice(0, 200)),
      errors: window.__ev.filter((e) => e.type === 'error').map((e) => e.message),
      states: window.__ev.filter((e) => e.type === 'follow-state').map((e) => e.display),
    }));
    metric('followStates', r.states.join(' → ').slice(0, 600));
    check(r.alerts.length === 0, `alerts: ${JSON.stringify(r.alerts)}`);
    check(r.errors.length === 0, `EV.ERROR: ${JSON.stringify(r.errors)}`);
  });

  return { ok: failures.length === 0, failures, metrics };
};
