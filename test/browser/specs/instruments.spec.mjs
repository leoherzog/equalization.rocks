// Instruments round spec (package P9; ARCHITECTURE.md §2.10, §8.6, §10.2 as built; §13.5 as built lists its checks):
// bass, keys, vocals and drums as "your instrument" through the real app, on the synthetic songs.
//
//   node tools/run-browser-tests.mjs instruments
//
// The name keeps the `follow` filter from selecting it. Setup (test hooks only, no getUserMedia), as in follow.spec:
//   - `basic` is seeded into OPFS under a song id of its own as an HTDemucs song made of its truth stems (drums,
//     bass, vocals and guitar; piano = the keys stem; other silent) and its truth analysis (stage B 'skipped').
//     `importer.repair()` then runs stage B with the instrument setting at Guitar: one stem-less guitar reference.
//   - The player is `$S/testsongs/basic/live-<inst>-drift.wav` (P7: the part re-synthesised with another timbre at the
//     drifting tempo), played by an AudioBufferSourceNode through `ctx.services.input.setTestSource` and started at
//     the run's tStart (live time 0 = song position 0), scored against `live-truth-<inst>-drift.json`.
//   - Calibration injected for the test source's key: {method: 'cable', rttFrames: 0, biasMs: 0}; headphones off.
// Steps (numbered as the step names below; step 0 only installs the recorders and sets Guitar and headphones off):
//   1. Seed and repair `basic`: one stem-less guitar entry.
//   2. Vocals at −6 dB, play, switch to Bass: playback stops at its position, store.song and the mixer follow the part
//      (bass row first, muted at −12 dB, "your part"; guitar unmuted at 0 dB; vocals keep −6 dB; the bass note),
//      "Your part is now Bass." is announced.
//   3. The repair adds the bass reference (entry, header with the bass profile and onsetRawF), intensity.parts.bass
//      (one value per bar, legacy pair unchanged) and hands nav the part's rates (D29); "Follow mode is ready …".
//   4.–7. A ~55 s Follow run per part (bass, drums, vocals, keys): TRACK within 3 s of the entry; the share of
//      gate-open updates after the entry within one click of the truth (≥ 0.95; keys report only) and, where the
//      profile shows, the error's 40th percentile (bass) or the share within 100 ms (drums); the part's mute box
//      checked and disabled; fol/load reports the part's profile; the 'bleed-unmeasured' warning for the mic parts on
//      speakers only, gone with headphones (vocals); each part's reference header; the legacy pair unchanged by each
//      repair.
//  4b. After the bass run, a fixed-rate bench take as Bass through `ctx.services.takes` (8 s from bar 4, the truth
//      bass stem in time with the band): every take file; the meta's settings.instrument and refStem 'bass'; fol/load
//      of the bass reference with the bass profile and follower-state.bin's profileId 'bass'; score.json with numbers
//      (median ≤ 100 ms, bench.spec's guitar floor) and the same from a re-score; a replay identical to follower.json;
//      the Results row's song cell 'basic (instruments) (Bass)'. The step deletes the take again.
//   8. Back to Guitar: no importer job, followerRefs unchanged, the mix swapped back, nav back on the legacy pair,
//      which is still the one from before any switch (central invariant).
//   9. `short` (HTDemucs, the follow.spec map: keys in Other, piano silent) as Keys: the empty-part note,
//      'part-missing' in Follow mode and on the bench (takes.record refuses), null rates for nav.
//  10. `short` re-seeded as SCNet (Other = keys + guitar): guitar → keys keeps the stem (no reopen, same refs, the
//      SCNet keys note), → bass adds the scnet4 bass reference. Deleting the open song clears session.instrument.
//  11. No alerts, no EV.ERROR (the runner fails on console errors).
// A full run shares one origin, localStorage and OPFS, and play, shell and soak run after this spec: the finally block
// switches Follow mode off, stops a bench take, closes the song, puts the instrument back to Guitar and headphones as
// they were, deletes the seeded songs (and any take of them) and puts the calibration store back as it was, also when
// a step failed; an EV.ERROR, import-failed or alert raised while it does so fails the spec too (the session reports
// errors with console.warn, which the runner lets pass). Nothing is changed before the try block. The runner closes
// the page when its timeout fires, so the steps stop CLEANUP_RESERVE_S before it (a step still running then is
// abandoned) and every cleanup action has a time limit; when the page itself is gone (closed or crashed), the cleanup
// runs again in a fresh page of the context.
// Known limitation (P4), not asserted otherwise: a switch while a regrid of the song runs leaves the new stem without
// a reference until the next open. This spec never regrids.
// Web Awesome (DESIGN F.6, I.4): the instrument is switched through the Settings dialog (#instrument with setValue,
// then Save), a seeded song is opened from its library row (wa.mjs openSong), the vocals volume is set on its
// wa-slider with setValue, the "your part" mark is the wa-badge #mix-part-mark, and the mute box's note is read
// as the aria-description of its inner input (innerAttr). Seeding stays a test hook: the songs are made of truth
// stems under ids of their own, which an import through #song-file cannot do.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { choose, dialogShown, innerAttr, openSession, openSong, setValue, wantStep } from '../wa.mjs';

export const timeout = 900;
/**
 * Seconds before the runner's timeout at which the steps stop, kept for the finally block: its actions are capped at
 * 220 s together (see `tryDo` there: nine at 15 s, the importer's idle 45 s, two deletes at 20 s) and it gives up
 * 10 s before the timeout, so 230 s cover them; a fresh page, when the spec's own page is gone, runs only while 90 s
 * remain. A normal run takes 260 s (step 4b's bench take about 8 s of it).
 */
const CLEANUP_RESERVE_S = 240;

const scratch = process.env.S || (process.env.SESSION_PW ? path.dirname(process.env.SESSION_PW) : '');
const SONGS = process.env.SESSION_TESTSONGS || path.join(scratch, 'testsongs');
const RESULTS = scratch ? path.join(scratch, 'results') : null;

/** Song ids of this spec's own seeded copies, so no other spec's `basic` or `short` is touched. */
const idOf = (name) => crypto.createHash('sha256').update(`session-instruments-spec-${name}`).digest('hex');
const ID = { basic: idOf('basic'), short: idOf('short') };
const MODEL = 'htdemucs6s';
const LIVE_RUN_S = 55;
/**
 * Floors fixed before any measurement and never loosened (ARCHITECTURE §13.5 as built records them): TRACK within
 * 3 s of the entry, as in follow.spec (§12 R3); within a click ≥ 0.95, the same as the real-song suite's bass
 * drift-take floor (§13.7 as built). The limits below were measured first and set with margin.
 */
const TRACK_WITHIN_S = 3;
const WITHIN_CLICK_MIN = 0.95;
/**
 * Gate-open updates scored after the entry per run, so the share above is never taken over a handful: 50 updates per
 * second, first measured 2,353 (vocals, gate open 86 % of the time) to 2,748 (drums, keys); about 25 % margin.
 */
const MIN_SCORED = 1750;
/**
 * The parts whose profile shows on these takes are pinned by a statistic that tells their profile from the default
 * one (a click is too coarse: every part stays 0.99–1.0 within a click with the default profile too), measured
 * against the same spec on a tree with FOLLOW_PROFILES emptied. Drums: within 100 ms 0.997–1.0 over 11 runs, default
 * 0.889–0.891 over 3. Bass: the 40th percentile of the error, 12.4–17.2 ms over 28 runs, default 25.2–35.4 ms over
 * 15; the limit sits halfway. Not the median: in about half the runs, with either profile, the follower slips one
 * eighth note (250 ms) behind for 1–10 s in the take's eighth-note bars (live 25–41 s), for how long varies from run
 * to run (identical runs recur), so the median spread to 16.0–28.7 ms over 37 runs against a default of
 * 33.7–49.6 ms over 22 (a limit of 27 ms failed correct code). A slip covered at most 19.6 % of the scored updates in
 * those 28 runs, so the 40th percentile is the median of the updates outside it. The median and the share within
 * 100 ms (0.804–0.971 against 0.717–0.903) are reported only. Vocals (0.983–0.985 within 100 ms against 0.974) and
 * keys (default either way) are reported only.
 */
const WITHIN_100MS_MIN = { drums: 0.95 };
const P40_MAX_MS = { bass: 21 };
/**
 * Step 4b, the bench take as Bass: fixed rate from bar 4 of `basic` (as bench.spec's guitar take) for TAKE_S of song
 * time, kept short because the take only has to show that the bench runs a non-guitar part end to end (bench.spec
 * measures the take itself). Its median error has bench.spec's guitar floor (§12 B2), fixed before any measurement.
 */
const TAKE_X0 = 8;
const TAKE_S = 8;
const TAKE_MEDIAN_MAX_S = 0.1;

/** The guide hint mixer-view.js puts first in the mute box's description while the guide is forced. */
const FORCED_HINT = 'Muted while following without headphones';
const NOUN = { guitar: 'guitar', bass: 'bass', keys: 'keys', vocals: 'vocal', drums: 'drum' };
const STEM = { guitar: 'guitar', bass: 'bass', keys: 'piano', vocals: 'vocals', drums: 'drums' };
const PROFILE = { guitar: 'default', bass: 'bass', keys: 'default', vocals: 'vocals', drums: 'drums' };
const NOTE = {
  bass: 'HTDemucs’s bass stem holds everything low it hears as bass (a synth bass too), so muting it takes that away as well.',
  scnetKeys: 'SCNet makes only 4 stems, so “Other” is your keys together with the guitars and every other instrument except drums, bass and vocals: muting it mutes all of them.',
  empty: /^This song’s Keys stem is almost silent \(your part reaches it in only \d+ % of bars\): your part is probably in another stem, so muting it changes little and Follow mode cannot follow you\.$/,
  // 'part-missing' for keys, anchored here as well as compared with followText/takeText, so the guitar wording (or
  // any other part's) cannot pass.
  followPartMissing: /^This song’s separated Keys stem holds almost none of your part, so Follow mode has nothing to follow\./,
  takePartMissing: /^This song’s separated Keys stem holds almost none of your part, so the follower has nothing to follow\./,
};

export default async ({ page, context, baseURL, log }) => {
  const specT0 = Date.now();
  const stepsEnd = specT0 + (timeout - CLEANUP_RESERVE_S) * 1000;
  const failures = [];
  const metrics = {};
  const metric = (name, value) => { metrics[name] = value; };
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
    return Boolean(cond);
  };
  /** Why the remaining steps are not run (out of time, or an essential step failed); null while they run. */
  let skipRest = null;
  const step = async (name, fn, { essential = false } = {}) => {
    if (!wantStep(name)) return;
    const t0 = Date.now();
    if (!skipRest && t0 >= stepsEnd) skipRest = `the ${timeout - CLEANUP_RESERVE_S} s for steps are used up`;
    if (skipRest) {
      failures.push(`${name}: not run (${skipRest})`);
      log(`${name}: not run`);
      return;
    }
    // A step still running when the time for steps ends is abandoned (its helpers throw at their next page call),
    // so the finally block runs while the runner still keeps the page open.
    let timer;
    const cut = new Promise((_, reject) => {
      timer = setTimeout(() => {
        skipRest = `the ${timeout - CLEANUP_RESERVE_S} s for steps are used up`;
        reject(new Error(`abandoned after ${Math.round((Date.now() - t0) / 1000)} s: ${skipRest}`));
      }, stepsEnd - t0);
    });
    try {
      await Promise.race([fn(), cut]);
    } catch (e) {
      failures.push(`${name}: ${e?.stack ?? e}`);
      if (essential) skipRest ??= `${name.split(' ')[0]} failed`;
    } finally {
      clearTimeout(timer);
    }
    log(`${name}: ${Date.now() - t0} ms`);
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const r3 = (v) => (Number.isFinite(v) ? Number(v.toFixed(3)) : v);
  const r1 = (v) => (Number.isFinite(v) ? Number(v.toFixed(1)) : v);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  for (const f of ['truth-analysis.json', ...['bass', 'keys', 'vocals', 'drums'].flatMap((i) => [`live-${i}-drift.wav`, `live-truth-${i}-drift.json`])]) {
    const file = path.join(SONGS, 'basic', f);
    if (!fs.existsSync(file)) return { ok: false, failures: [`test song missing: ${file} (run tools/make-test-song.py)`], metrics };
  }
  // One click is the song's mean beat (0.5 s on `basic`), as in the gated Node test and the real-song suite.
  const beats = JSON.parse(fs.readFileSync(path.join(SONGS, 'basic', 'truth-analysis.json'), 'utf8')).beats;
  const clickS = (beats[beats.length - 1] - beats[0]) / (beats.length - 1);
  metric('clickS', clickS);

  // ---- page helpers ---------------------------------------------------------------------------------------
  const ready = async () => {
    await page.waitForFunction(() => window.__session?.ready, null, { timeout: 30000 });
    await page.evaluate(() => window.__session.ready);
  };
  /** Poll a page expression (sync) until truthy; gives up at once in an abandoned step. */
  const until = async (fn, arg, timeoutMs, what) => {
    const t0 = Date.now();
    for (;;) {
      if (skipRest) throw new Error(`gave up waiting for ${what}: ${skipRest}`);
      const v = await page.evaluate(fn, arg);
      if (v) return v;
      if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
      await sleep(50);
    }
  };
  /** A screenshot of one element into $S/shots for review (nothing is asserted on it); skipped without $S. */
  const shot = async (name, selector) => {
    if (!process.env.S) return;
    const dir = path.join(process.env.S, 'shots');
    fs.mkdirSync(dir, { recursive: true });
    await page.locator(selector).screenshot({ path: path.join(dir, `${name}.png`) }).catch(() => {});
  };
  const now = () => page.evaluate(() => performance.now());
  const saidSince = (t) => page.evaluate((s) => window.__said.filter((x) => x.t >= s).map((x) => x.text), t);
  const manifestOf = (id) => page.evaluate((songId) => window.__session.services.songs.get(songId), id);
  const analysisOf = (id) => page.evaluate(async (songId) => {
    const { readJson } = await import('/js/storage/opfs.js');
    return readJson(window.__session.services.songs.paths(songId).analysis);
  }, id);
  /** The decoded header of a song's reference for a stem, the lengths of its arrays and its per-bar rates. */
  const refOf = (id, model, stem) => page.evaluate(async ([songId, m, s]) => {
    const { readFile } = await import('/js/storage/opfs.js');
    const { decodeRef } = await import('/js/follow/reference.js');
    const ref = decodeRef(await readFile(window.__session.services.songs.paths(songId).followerRef(44100, m, s)));
    return {
      meta: ref.meta, nRef: ref.nRef, onsetRawF: ref.onsetRawF ? ref.onsetRawF.length : null,
      rates: { onsetRate: ref.instrumentOnsetRate ?? null, activeFrac: ref.instrumentActiveFrac ?? null },
    };
  }, [id, model, stem]);
  /** The mixer as shown, and the note partNote gives for the open song. */
  const mixerState = () => page.evaluate(async () => {
    const S = window.__session;
    const { partNote } = await import('/js/ui/mixer-view.js');
    const { partPresence } = await import('/js/contracts/instruments.js');
    const song = S.store.get('song');
    const rows = [...document.querySelectorAll('#mixer-rows tr')].map((tr) => {
      const stem = tr.dataset.stem;
      const box = document.getElementById(`mix-mute-${stem}`);
      return { stem, mute: box?.checked ?? null, disabled: box?.disabled ?? null, vol: Number(document.getElementById(`mix-vol-${stem}`)?.value), mark: tr.querySelector('wa-badge#mix-part-mark')?.textContent.trim() ?? null };
    });
    const p = partPresence(S.services.session.analysis?.intensity, song?.instrumentStem);
    return {
      rows, note: document.querySelector('wa-tooltip[for="mix-part-mark"]')?.textContent ?? null, presence: p, mix: S.store.get('mix'), song,
      want: song ? partNote(song.modelId, song.instrumentStem, song.instrument, { present: p.present !== false, share: p.share }) : null,
    };
  });
  const followUi = () => page.evaluate(() => {
    const $ = (id) => document.getElementById(id);
    const f = window.__session.store.get('follow');
    return {
      available: f.available, code: f.code, enabled: f.enabled, phase: f.phase, warning: f.warning, reason: f.reason,
      toggleDisabled: $('follow-toggle').disabled, warningHidden: $('follow-warning').hidden, warningText: $('follow-warning-text').textContent,
    };
  });
  const followTextOf = (code, inst) => page.evaluate(async ([c, i]) => (await import('/js/follow/follow-service.js')).followText(c, i), [code, inst]);
  /** What nav reads (session.analysis, D29) against the song's analysis.json. */
  const navRates = (id) => page.evaluate(async (songId) => {
    const S = window.__session;
    const { readJson } = await import('/js/storage/opfs.js');
    const raw = await readJson(S.services.songs.paths(songId).analysis);
    const it = S.services.session.analysis?.intensity ?? null;
    return { session: { onsetRate: it?.instrumentOnsetRate ?? null, activeFrac: it?.instrumentActiveFrac ?? null }, raw: raw.intensity };
  }, id);
  /** The legacy pair in analysis.json, as `pairBefore` holds it, for the central invariant. */
  const legacyPair = (intensity) => ({ onsetRate: intensity?.instrumentOnsetRate ?? null, activeFrac: intensity?.instrumentActiveFrac ?? null });
  /**
   * Pick the instrument the way a user does: open Settings, choose it in #instrument, Save. `beforeSave` runs with
   * the dialog open and the value chosen, right before Save (step 2 reads the playback position there).
   */
  const pickInstrument = async (inst, beforeSave = async () => {}) => {
    await page.click('#open-settings');
    await dialogShown(page, 'settings');
    await setValue(page, '#instrument', inst);
    const out = await beforeSave();
    const choice = await choose(page, 'settings', 'save');
    if (choice !== 'save') throw new Error(`Settings closed with ${JSON.stringify(choice)}, not "save"`);
    // The dialog saves as it closes; wait until the setting holds the pick.
    await until((i) => window.__session.settings.get('instrument') === i, inst, 10000, `the instrument setting ${inst}`);
    return out;
  };
  /** The aria-description of a mute box's inner input, once it equals `want` (setInnerAria is asynchronous). */
  const muteDescription = async (stem, want, timeoutMs = 3000) => {
    const t0 = Date.now();
    let d = await innerAttr(page, `#mix-mute-${stem}`, 'aria-description');
    while (d !== want && Date.now() - t0 < timeoutMs) {
      await sleep(100);
      d = await innerAttr(page, `#mix-mute-${stem}`, 'aria-description');
    }
    return d;
  };
  /** Switch the instrument setting and wait until the open song carries it. @returns page time before the switch */
  const switchTo = async (inst) => {
    const since = await now();
    await pickInstrument(inst);
    await until((i) => {
      const S = window.__session;
      const s = S.services.session;
      const song = S.store.get('song');
      return s.loaded && song?.songId === s.songId && song.instrument === i;
    }, inst, 60000, `the song open as ${inst}`);
    return since;
  };
  /** Wait for the part's follower-ref repair: its announcement, then the session idle. */
  const partReady = async (inst, since) => {
    const text = `Follow mode is ready for your ${NOUN[inst]} part.`;
    await until(([s, t]) => window.__said.some((x) => x.t >= s && x.text === t) && !window.__session.services.session.busy, [since, text], 60000, `"${text}"`);
    return page.evaluate((s) => ({
      jobs: window.__jobs.filter((j) => j.t >= s).map((j) => `${j.kind}:${j.stem}`),
      done: window.__ev.filter((e) => e.t >= s && e.type === 'import-done').map((e) => `${e.kind}:${e.ran}`),
    }), since);
  };
  /** Wait until no repair or regrid runs (the session asks for one asynchronously after a reopen). */
  const settle = async () => {
    await sleep(500);
    await until(() => !window.__session.services.session.busy
      && !window.__session.services.importer.jobs().some((j) => j.status === 'queued' || j.status === 'running'), null, 60000, 'the repair to finish');
    await page.evaluate(() => window.__session.services.importer.whenIdle());
  };
  const announced = (said, text) => check(said.includes(text), `announcement "${text}" missing: ${JSON.stringify(said)}`);

  /**
   * Seed a test song under `id`: `map` gives, per stem of `model`, the truth stems summed into it (none = silence).
   * Then `importer.repair()` (stage B with the instrument setting's stem).
   */
  const seed = (o) => page.evaluate(async ({ id, name, model, map, title }) => {
    const S = window.__session;
    const { decodeWav } = await import('/js/dsp/wav.js');
    const { encodeS16 } = await import('/js/storage/pcm-file.js');
    const { writeFile, writeJson } = await import('/js/storage/opfs.js');
    const { MODELS } = await import('/js/contracts/models.js');
    const { stemsForModel } = await import('/js/contracts/stems.js');
    const songs = S.services.songs;
    await S.services.importer.whenIdle();
    const del = await songs.delete(id);
    if (del.ok === false) throw new Error(`delete ${name}: ${JSON.stringify(del)}`);
    const base = `/_testsongs/${name}`;
    const mixBytes = await (await fetch(`${base}/mix.wav`)).arrayBuffer();
    const mix = decodeWav(mixBytes);
    const frames = mix.channels[0].length;
    const p = songs.paths(id);
    await writeFile(p.mix, encodeS16(mix.channels));
    const cache = {};
    const truthStem = async (n) => (cache[n] ??= decodeWav(await (await fetch(`${base}/stems/${n}.wav`)).arrayBuffer()).channels);
    const stems = [];
    for (const stem of stemsForModel(model)) {
      const ch = [new Float32Array(frames), new Float32Array(frames)];
      for (const n of map[stem] ?? []) {
        const src = await truthStem(n);
        for (let c = 0; c < 2; c++) {
          const s = src[Math.min(c, src.length - 1)];
          const n2 = Math.min(frames, s.length);
          for (let k = 0; k < n2; k++) ch[c][k] += s[k];
        }
      }
      await writeFile(p.stem(model, stem), encodeS16(ch));
      stems.push({ name: stem, file: `stems/${model}/${stem}.s16` });
    }
    const analysis = await (await fetch(`${base}/truth-analysis.json`)).json();
    analysis.songId = id;
    await writeJson(p.analysis, analysis);
    await songs.create({
      songId: id, fileName: `${title}.wav`, fileSize: mixBytes.byteLength, fileType: 'audio/wav', frames, title,
      source: { sampleRate: 44100, channels: 2 },
      separation: { status: 'done', modelId: model, modelSha256: MODELS[model].sha256, backend: 'webgpu', stems, segmentsDone: 1, segments: 1, seconds: 1, rtf: 0.01 },
      analysis: { status: 'done', stageB: 'skipped' },
    });
    await S.services.importer.refreshLibrary?.();
    const t0 = performance.now();
    const rep = await S.services.importer.repair(id);
    const m = await songs.get(id);
    return { ran: rep.ran, stageB: m.analysis.stageB, followerRefs: m.followerRefs, ms: Math.round(performance.now() - t0) };
  }, o);
  /** Open a seeded song from its library row, as a user does; ends on the Play view (#follow-toggle is there). */
  const openSeeded = (id) => openSong(page, id);

  await openSession(page, baseURL, 'play');
  // Read only: everything this spec changes is changed inside the try block, so its finally block covers it.
  const original = await page.evaluate(() => {
    const S = window.__session;
    return { headphones: S.settings.get('headphones'), instrument: S.settings.get('instrument'), latency: localStorage.getItem('session.latency.v1') };
  });

  // ---- recorders ------------------------------------------------------------------------------------------
  const installRecorders = () => page.evaluate(async () => {
    const S = window.__session;
    window.__ev = [];
    for (const type of ['error', 'song-opened', 'song-closed', 'import-done', 'import-failed', 'follow-state']) {
      S.bus.addEventListener(type, (e) => {
        const d = e.detail ?? {};
        window.__ev.push({
          t: performance.now(), type, songId: d.songId ?? null, kind: d.kind ?? null, display: d.display ?? null,
          message: d.message ?? (typeof d.error === 'string' ? d.error : null), ran: Array.isArray(d.ran) ? d.ran.join('+') : null,
        });
      });
    }
    window.__said = [];
    const out = document.getElementById('announcer');
    // Read every text written, not the text at callback time: Save in Settings announces "Your part is now …"
    // (the instrument subscriber) and then "Settings saved." in the same task, so one callback sees both writes.
    new MutationObserver((muts) => {
      const t = performance.now();
      for (const m of muts) {
        const texts = m.type === 'characterData' ? [m.target.data] : [...m.addedNodes].map((n) => n.textContent);
        for (const text of texts) if (text) window.__said.push({ t, text });
      }
    }).observe(out, { childList: true, characterData: true, subtree: true });
    window.__sessionEv = [];
    for (const type of ['loading', 'loaded', 'closed', 'analysis']) {
      S.services.session.addEventListener(type, (e) => window.__sessionEv.push({ t: performance.now(), type, songId: e.detail?.songId ?? null }));
    }
    // Every importer job the app asks for: a switch to a part without a reference queues a repair, switching back
    // to one that has it must not.
    window.__jobs = [];
    const imp = S.services.importer;
    for (const k of ['repair', 'regrid']) {
      const orig = imp[k];
      imp[k] = function (songId, o) {
        window.__jobs.push({ t: performance.now(), kind: k, songId, stem: o?.stem ?? null });
        return orig.call(this, songId, o);
      };
    }
    // The profile reaching the follower: fol/load answers with the profile id of the reference it loaded (P2).
    window.__folLoads = [];
    const { getWorker } = await import('/js/util/worker-pool.js');
    const client = getWorker('follower');
    const call = client.call;
    window.__folCall = { client, call };
    client.call = function (op, args, opts) {
      const p = call.call(this, op, args, opts);
      if (op === 'fol/load') p.then((r) => window.__folLoads.push({ t: performance.now(), refPath: args?.refPath?.join('/') ?? null, ...r }), () => {});
      return p;
    };
    S.settings.set('instrument', 'guitar');
    S.settings.set('headphones', false);
  });

  /**
   * One Follow run with the part's drifting take, from song position 0 for `entry + 55 s` of live time.
   * @returns {Promise<object|null>} the run's figures (also in metrics as follow.<inst>)
   */
  const followRun = async (inst) => {
    const lt = JSON.parse(fs.readFileSync(path.join(SONGS, 'basic', `live-truth-${inst}-drift.json`), 'utf8'));
    const runS = lt.entry + LIVE_RUN_S;
    /** Song position of the live player at live time τ (truth, 100 Hz, linear). */
    const xLive = (tau) => {
      const i = Math.max(0, Math.min(lt.t.length - 2, Math.floor(tau * lt.fps)));
      const f = (tau - lt.t[i]) / (lt.t[i + 1] - lt.t[i]);
      return lt.x[i] + f * (lt.x[i + 1] - lt.x[i]);
    };
    const buf = await page.evaluate(async (i) => {
      const S = window.__session;
      const { decodeWav } = await import('/js/dsp/wav.js');
      const w = decodeWav(await (await fetch(`/_testsongs/basic/live-${i}-drift.wav`)).arrayBuffer());
      const b = new AudioBuffer({ length: w.channels[0].length, sampleRate: w.sampleRate, numberOfChannels: w.channels.length });
      w.channels.forEach((c, k) => b.getChannelData(k).set(c));
      window.__liveBuf = b;
      const s = S.services.session;
      s.stop();
      await s.seek(0, { quantize: 'none' });
      return { frames: b.length, sr: b.sampleRate, x: s.position()?.x ?? null };
    }, inst);
    check(Number.isFinite(buf.x) && Math.abs(buf.x) < 1e-6, `${inst}: song position ${buf.x} before the run (expected 0)`);
    await until(() => window.__session.store.get('follow')?.available === true, null, 20000, `Follow mode available for ${inst}`);
    const loads0 = await page.evaluate(() => window.__folLoads.length);
    await page.click('#follow-toggle');
    await until(() => window.__session.store.get('follow')?.phase === 'on', null, 20000, 'follow mode on');
    await sleep(150);
    const on = await page.evaluate(([stem, n0]) => {
      const box = document.getElementById(`mix-mute-${stem}`);
      return { guide: box ? { checked: box.checked, disabled: box.disabled } : null, loads: window.__folLoads.slice(n0), warning: window.__session.store.get('follow').warning };
    }, [STEM[inst], loads0]);
    check(on.guide?.checked === true && on.guide?.disabled === true, `${inst}: the ${STEM[inst]} mute box while following: ${JSON.stringify(on.guide)}`);
    // The forced mute puts the guide hint first in the box's description, the part note after it.
    const note = await page.evaluate(() => document.querySelector('wa-tooltip[for="mix-part-mark"]')?.textContent ?? '');
    const wantDesc = [FORCED_HINT, note].filter(Boolean).join(' ');
    const desc = await muteDescription(STEM[inst], wantDesc);
    check(desc === wantDesc, `${inst}: the ${STEM[inst]} mute box description while following: ${JSON.stringify(desc)}`);
    const load = on.loads[on.loads.length - 1] ?? null;
    check(on.loads.length === 1 && load.profile === PROFILE[inst], `${inst}: fol/load ${JSON.stringify(on.loads)} (profile ${PROFILE[inst]} expected)`);
    const wantRef = inst === 'guitar' ? `follower-44100-f2-${MODEL}.bin` : `follower-44100-f2-${MODEL}-${STEM[inst]}.bin`;
    check(load?.refPath?.endsWith(`/${wantRef}`), `${inst}: fol/load refPath ${load?.refPath} (…/${wantRef} expected)`);

    const run = await page.evaluate(async () => {
      const S = window.__session;
      const eng = S.services.session.engine;
      const ac = eng.context;
      const follow = S.services.follow;
      const rec = { updates: [], diags: [], samples: [], warnings: new Set(), run: null };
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
        follow.onUpdate((u) => rec.updates.push([u.tCap, u.state, u.refSec, u.arrSec, u.conf, u.remapSec, u.runId, u.gateOpen ? 1 : 0])),
        follow.onControl((d) => rec.diags.push([d.t, d.kappaHat, d.seek ? d.seek.deltaS : null, d.mode])),
      ];
      clearInterval(window.__sampler);
      window.__sampler = setInterval(() => {
        const t = ac.currentTime;
        const p = eng.timeMap.at(t);
        rec.samples.push([t, p.x, eng.state]);
        rec.warnings.add(S.store.get('follow').warning ?? '');
      }, 50);
      await S.services.session.play({ countIn: false });
      return rec.run;
    });
    check(run && Number.isFinite(run.tStart), `${inst}: run-start ${JSON.stringify(run)}`);
    if (!run) return null;
    await until((t) => window.__session.services.session.engine.context.currentTime > t, run.tStart + runS, (runS + 30) * 1000, `live time ${runS} s`);
    const rec = await page.evaluate(() => {
      const S = window.__session;
      clearInterval(window.__sampler);
      try { window.__src.stop(); } catch { /* not started */ }
      window.__src.disconnect();
      S.services.session.stop();
      window.__unsub?.forEach((u) => u());
      window.__unsub = null;
      window.__liveBuf = null;
      const r = window.__rec;
      return { ...r, warnings: [...r.warnings] };
    });
    const off = await page.evaluate(() => window.__session.store.get('follow').enabled);
    if (off) {
      await page.click('#follow-toggle');
      await until(() => window.__session.store.get('follow')?.enabled === false, null, 10000, 'follow mode off');
    }

    // Scoring (as test/realsongs/follow-eval.mjs scoreUpdates): every gate-open update after the entry.
    const t0 = run.tStart;
    const tEntry = t0 + lt.entry;
    const tEnd = t0 + runS;
    const ups = rec.updates.filter((u) => u[6] === run.runId && u[0] <= tEnd);
    const firstTrack = ups.find((u) => u[0] >= tEntry - 0.02 && u[1] === 'TRACK');
    const trackAfter = firstTrack ? firstTrack[0] - tEntry : null;
    const after = ups.filter((u) => u[0] >= tEntry);
    const open = after.filter((u) => u[7] === 1);
    const err = open.map((u) => Math.abs(u[2] - xLive(u[0] - t0))).sort((a, b) => a - b);
    const q = (p) => (err.length ? err[Math.min(err.length - 1, Math.floor(p * err.length))] : NaN);
    const share = (lim) => (err.length ? err.filter((v) => v <= lim).length / err.length : 0);
    let longest = 0;
    let ep = null;
    for (const u of after) {
      const bad = (u[1] === 'TRACK' || u[1] === 'SETTLE') && Math.abs(u[2] - xLive(u[0] - t0)) > clickS;
      if (bad) ep = ep ?? u[0];
      else if (ep !== null) {
        longest = Math.max(longest, u[0] - ep);
        ep = null;
      }
    }
    if (ep !== null && after.length) longest = Math.max(longest, after[after.length - 1][0] - ep);
    const states = {};
    for (const u of after) states[u[1]] = (states[u[1]] ?? 0) + 1;
    // The band (report only): |x_engine − x_live| over [entry + 8 s, end].
    const win = rec.samples.filter((s) => s[0] - t0 >= lt.entry + 8 && s[0] <= tEnd && s[2] === 'playing');
    const band = win.map((s) => Math.abs(s[1] - xLive(s[0] - t0)));
    const out = {
      runS: r3(runS), entryS: r3(lt.entry), trackAfterEntryS: trackAfter === null ? null : r3(trackAfter),
      updates: ups.length, afterEntry: after.length, scored: err.length, gateOpenShare: r3(after.length ? open.length / after.length : 0),
      withinClick: Number(share(clickS).toFixed(4)), within100ms: Number(share(0.1).toFixed(4)), p40Ms: r1(1000 * q(0.4)), medianMs: r1(1000 * q(0.5)), p95Ms: r1(1000 * q(0.95)),
      maxMs: r1(1000 * q(1)), longestOffClickS: r3(longest), states, seeks: rec.diags.filter((d) => d[2] !== null).length,
      bandMeanAbsMs: band.length ? r1((1000 * band.reduce((a, b) => a + b, 0)) / band.length) : null,
      profile: load?.profile ?? null, refPath: load?.refPath ?? null, guide: on.guide, warningsWhileOn: rec.warnings.filter(Boolean),
    };
    metric(`follow.${inst}`, out);
    if (RESULTS) {
      fs.mkdirSync(RESULTS, { recursive: true });
      fs.writeFileSync(path.join(RESULTS, `instruments-follow-${inst}.json`), JSON.stringify({ inst, entry: lt.entry, runS, clickS, run, ...rec }));
    }
    check(trackAfter !== null && trackAfter <= TRACK_WITHIN_S, `${inst}: TRACK ${trackAfter} s after the entry (≤ ${TRACK_WITHIN_S} s)`);
    check(err.length >= MIN_SCORED, `${inst}: only ${err.length} gate-open updates scored after the entry (≥ ${MIN_SCORED})`);
    if (inst !== 'keys') {
      check(out.withinClick >= WITHIN_CLICK_MIN, `${inst}: ${(100 * out.withinClick).toFixed(2)} % of the gate-open updates within one click (${clickS} s) of the truth (≥ ${100 * WITHIN_CLICK_MIN} %)`);
    }
    const min100 = WITHIN_100MS_MIN[inst];
    if (min100 !== undefined) {
      check(out.within100ms >= min100, `${inst}: ${(100 * out.within100ms).toFixed(2)} % of the gate-open updates within 100 ms of the truth (≥ ${100 * min100} %)`);
    }
    const maxP40 = P40_MAX_MS[inst];
    if (maxP40 !== undefined) {
      check(out.p40Ms <= maxP40, `${inst}: 40th percentile of the error ${out.p40Ms} ms over the gate-open updates after the entry (≤ ${maxP40} ms)`);
    }
    return out;
  };

  try {
    await step('0. recorders, instrument Guitar, headphones off', async () => {
      await installRecorders();
      let calibrations = 0;
      try {
        calibrations = original.latency ? Object.keys(JSON.parse(original.latency)).length : 0;
      } catch {
        calibrations = 'unreadable';
      }
      metric('originalSettings', { headphones: original.headphones, instrument: original.instrument, calibrations });
    }, { essential: true });

    // ---- 1. seed `basic` (HTDemucs, truth stems, piano = keys, other silent) and repair ----------------------
    let legacyEntry = null;
    let pairBefore = null;
    await step('1. seed basic as HTDemucs and repair: one stem-less guitar entry', async () => {
      const r = await seed({
        id: ID.basic, name: 'basic', model: MODEL, title: 'basic (instruments)',
        map: { drums: ['drums'], bass: ['bass'], other: [], vocals: ['vocals'], guitar: ['guitar'], piano: ['keys'] },
      });
      metric('seed.basic', { ran: r.ran, stageB: r.stageB, followerRefs: r.followerRefs, ms: r.ms });
      legacyEntry = r.followerRefs[0] ?? null;
      check(r.stageB === 'done' && r.followerRefs.length === 1, `repair: ${JSON.stringify(r)}`);
      check(same(legacyEntry, { sr: 44100, featureVersion: 2, modelId: MODEL, file: `analysis/a1/follower-44100-f2-${MODEL}.bin` }), `the guitar entry: ${JSON.stringify(legacyEntry)}`);
      const a = await analysisOf(ID.basic);
      pairBefore = legacyPair(a.intensity);
      metric('seed.basic.intensity', { bars: a.bars.length, pairLength: pairBefore.onsetRate?.length ?? null, parts: a.intensity?.parts === undefined ? 'absent' : Object.keys(a.intensity.parts) });
      check(Array.isArray(pairBefore.onsetRate) && pairBefore.onsetRate.length === a.bars.length && a.intensity.parts === undefined, `the guitar rates: ${JSON.stringify(metrics['seed.basic.intensity'])}`);
    });

    // ---- 2. open, vocals at −6 dB, play, switch to Bass -----------------------------------------------------
    let since2 = 0;
    await step('2. switch to Bass while playing: stop at the position, the part and the mix follow', async () => {
      await openSeeded(ID.basic);
      const m0 = await mixerState();
      check(m0.rows[0]?.stem === 'guitar' && m0.song.instrument === 'guitar', `opened as: ${JSON.stringify({ rows: m0.rows.map((x) => x.stem), song: m0.song })}`);
      await setValue(page, '#mix-vol-vocals', -6);
      check((await page.evaluate(() => window.__session.store.get('mix').vocals?.volDb)) === -6, 'vocals not at −6 dB after the slider');
      await page.evaluate(() => window.__session.services.session.play({ countIn: false }));
      await until(() => {
        const s = window.__session.services.session;
        return s.engine.state === 'playing' && s.engine.audibleState().x > 2;
      }, null, 15000, 'playback past 2 s');
      // The position is read with Bass already chosen in the open dialog, right before Save.
      // The Save click and the dialog's hide animation fit in the ±0.5 s check below (seen in Z4: 0.25 s apart).
      const xBefore = await pickInstrument('bass', async () => {
        since2 = await now();
        return page.evaluate(() => window.__session.services.session.engine.audibleState().x);
      });
      await until(() => {
        const S = window.__session;
        const s = S.services.session;
        return s.loaded && S.store.get('song')?.instrument === 'bass';
      }, null, 60000, 'the song reopened as bass');
      await sleep(200);
      const st = await page.evaluate(() => {
        const S = window.__session;
        const s = S.services.session;
        return { engine: s.engine.state, transport: S.store.get('transport').state, x: s.position()?.x ?? null, song: S.store.get('song'), instrument: s.instrument, stem: s.instrumentStem };
      });
      metric('switch.bass', { xBefore: r3(xBefore), xAfter: r3(st.x), engine: st.engine, transport: st.transport });
      check(st.engine !== 'playing' && st.engine !== 'count-in' && st.transport !== 'playing', `playback not stopped: ${JSON.stringify(st)}`);
      check(Number.isFinite(st.x) && Math.abs(st.x - xBefore) <= 0.5, `position ${st.x} after the switch, ${xBefore} before (±0.5 s)`);
      check(st.song.instrument === 'bass' && st.song.instrumentStem === 'bass' && st.instrument === 'bass' && st.stem === 'bass', `store.song / session: ${JSON.stringify(st)}`);
      const m = await mixerState();
      metric('switch.bass.mixer', { rows: m.rows, note: m.note });
      const byStem = Object.fromEntries(m.rows.map((x) => [x.stem, x]));
      check(m.rows[0]?.stem === 'bass' && m.rows[0].mark === 'your part' && m.rows.filter((x) => x.mark).length === 1, `first row: ${JSON.stringify(m.rows[0])}`);
      check(m.rows[0]?.mute === true && m.rows[0].vol === -12 && m.mix.bass?.mute === true && m.mix.bass.volDb === -12, `bass row not muted at −12 dB: ${JSON.stringify([m.rows[0], m.mix.bass])}`);
      check(byStem.guitar?.mute === false && byStem.guitar.vol === 0 && m.mix.guitar?.mute === false && m.mix.guitar.volDb === 0, `guitar row: ${JSON.stringify([byStem.guitar, m.mix.guitar])}`);
      check(byStem.vocals?.vol === -6 && m.mix.vocals?.volDb === -6 && byStem.vocals.mute === false, `vocals row: ${JSON.stringify([byStem.vocals, m.mix.vocals])}`);
      check(m.note === m.want && m.note === NOTE.bass, `bass note: ${JSON.stringify({ note: m.note, want: m.want })}`);
      // The note reaches the mute box as the description of its inner input (Follow mode is off: no guide hint).
      const desc = await muteDescription('bass', NOTE.bass);
      check(desc === NOTE.bass, `bass mute box aria-description: ${JSON.stringify(desc)}`);
      announced(await saidSince(since2), 'Your part is now Bass.');
    });

    // ---- 3. the bass repair: reference, header, rates, nav ---------------------------------------------------
    await step('3. the bass repair: entry, header with the bass profile, parts.bass, nav rates', async () => {
      const r = await partReady('bass', since2);
      metric('repair.bass', r);
      check(same(r.jobs, ['repair:bass']) && same(r.done, ['repair:follower-ref']), `jobs after the switch: ${JSON.stringify(r)}`);
      const m = await manifestOf(ID.basic);
      const want = [legacyEntry, { sr: 44100, featureVersion: 2, modelId: MODEL, file: `analysis/a1/follower-44100-f2-${MODEL}-bass.bin`, stem: 'bass' }];
      metric('repair.bass.followerRefs', m.followerRefs);
      check(same(m.followerRefs, want), `followerRefs: ${JSON.stringify(m.followerRefs)}`);
      const ref = await refOf(ID.basic, MODEL, 'bass');
      metric('repair.bass.header', { stem: ref.meta.stem, profile: ref.meta.profile, nRef: ref.nRef, onsetRawF: ref.onsetRawF, gate: ref.meta.gate });
      check(ref.meta.stem === 'bass' && ref.meta.profile?.id === 'bass' && ref.meta.onsetRawF === true, `bass header: ${JSON.stringify(ref.meta)}`);
      check(ref.onsetRawF === ref.nRef && ref.nRef > 0, `onsetRawF ${ref.onsetRawF} values, nRef ${ref.nRef}`);
      const a = await analysisOf(ID.basic);
      const parts = a.intensity?.parts ?? {};
      metric('repair.bass.parts', { keys: Object.keys(parts), bars: a.bars.length, onsetRate: parts.bass?.onsetRate?.length ?? null, activeFrac: parts.bass?.activeFrac?.length ?? null });
      check(same(Object.keys(parts), ['bass']) && parts.bass.onsetRate.length === a.bars.length && parts.bass.activeFrac.length === a.bars.length, `intensity.parts: ${JSON.stringify(metrics['repair.bass.parts'])}`);
      check(same(legacyPair(a.intensity), pairBefore), 'the legacy pair changed with the bass repair');
      // D29: nav reads the part's rates through the session's analysis.
      const nav = await navRates(ID.basic);
      check(same(nav.session.activeFrac, nav.raw.parts?.bass?.activeFrac) && same(nav.session.onsetRate, nav.raw.parts?.bass?.onsetRate),
        `session.analysis rates are not intensity.parts.bass: ${JSON.stringify(nav.session).slice(0, 200)}`);
      check(!same(nav.session.activeFrac, pairBefore.activeFrac), 'session.analysis still holds the guitar rates');
      // The worker merges the rates the reference was built with (P3): the .bin header and parts.bass agree.
      check(same(ref.rates, parts.bass), `parts.bass differs from the bass header's rates: ${JSON.stringify(ref.rates).slice(0, 120)}`);
    });

    // ---- 3b. the Stems card as the converted markup draws it (DESIGN F.5, F.6, L rows 10 and 14) ------------
    await step('3b. Stems card: control names, slider length, meters, the your-part tooltip, the footer slot', async () => {
      const vp0 = page.viewportSize();
      await page.setViewportSize({ width: 1280, height: 900 });
      try {
        await page.locator('#mixer-card').scrollIntoViewIfNeeded();
        // Names as the accessibility tree has them (the checkboxes' slot text, the slider's label, the meter's aria-label).
        const snap = await page.locator('#mixer-card').ariaSnapshot();
        for (const want of ['checkbox "Mute Drums"', 'checkbox "Solo Drums"', 'slider "Volume Drums"', 'meter "Level Drums"']) {
          check(snap.includes(want), `Stems accessibility tree lacks ${want}`);
        }
        // L row 10: the volume track is at least 6rem long at 1280 px.
        const geo = await page.evaluate(() => {
          const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
          const track = document.querySelector('#mix-vol-drums')?.shadowRoot?.querySelector('[part~="track"]');
          const level = document.getElementById('mix-level-drums');
          const out = document.querySelector('#mix-vol-drums + output');
          const lb = level.getBoundingClientRect();
          // A meter.level outside the Stems card keeps the host Mixer's vertical rule (styles.css is unchanged for it).
          const probe = document.createElement('meter');
          probe.className = 'level';
          document.querySelector('wa-tab-panel[name="mixer"]').append(probe);
          const hostMode = getComputedStyle(probe).writingMode;
          probe.remove();
          const scroller = document.querySelector('#stems wa-scroller');
          const table = scroller?.querySelector('table');
          return {
            rem, track: track ? track.getBoundingClientRect().width : null,
            slider: document.getElementById('mix-vol-drums').getBoundingClientRect().width,
            // The table must still fit the card: a sideways scroll would hide the Level column.
            overflowX: table && scroller ? Math.round(table.getBoundingClientRect().width - scroller.getBoundingClientRect().width) : null,
            level: { w: lb.width, h: lb.height, mode: getComputedStyle(level).writingMode },
            hostMode,
            outputLines: out ? Math.round(out.getBoundingClientRect().height / parseFloat(getComputedStyle(out).lineHeight || '20')) : null,
          };
        });
        metric('stems.look', geo);
        check(geo.slider >= 6 * geo.rem, `Stems volume slider ${geo.slider} px, under 6rem (${6 * geo.rem} px) at 1280 px`);
        check(geo.overflowX !== null && geo.overflowX <= 0, `the Stems table is ${geo.overflowX} px wider than its scroller at 1280 px`);
        check(geo.level.mode === 'horizontal-tb' && geo.level.w > geo.level.h, `Stems level meter not horizontal: ${JSON.stringify(geo.level)}`);
        check(geo.hostMode === 'vertical-lr', `host Mixer meter.level is not vertical any more: ${geo.hostMode}`);
        await shot('z4-stems', '#mixer-card');
        // Paused, every meter sits at the floor; set three levels (low, high, over) to see the shared meter.level colours.
        await page.evaluate(() => {
          for (const [stem, db] of [['drums', -30], ['other', -10], ['vocals', -2]]) document.getElementById(`mix-level-${stem}`).value = db;
        });
        await shot('z4-stems-meters', '#mixer-card');

        // The "your part" badge shows its note in a tooltip on hover.
        await page.hover('#mix-part-mark');
        const tip = await until(() => {
          const t = document.querySelector('wa-tooltip[for="mix-part-mark"]');
          return t?.open ? t.textContent.trim() : null;
        }, null, 3000, 'the your-part tooltip to open');
        check(tip === NOTE.bass, `your-part tooltip text: ${JSON.stringify(tip)}`);
        await shot('z4-stems-tooltip', '#mixer-card');
        await page.mouse.move(0, 0);

        // L row 14: the card draws its footer only while #mixer-footer holds slot="footer" (improviser.js sets it).
        const footer = () => page.evaluate(async () => {
          const card = document.getElementById('mixer-card');
          await card.updateComplete;
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const part = card.shadowRoot.querySelector('[part~="footer"]');
          const f = document.getElementById('mixer-footer');
          return { slot: f.getAttribute('slot'), hidden: f.hidden, withFooter: card.withFooter, height: part ? part.getBoundingClientRect().height : 0 };
        });
        const on = await footer();
        await shot('z4-stems-footer-on', '#mixer-card');
        // As before improviser.js mounts: the wrapper hidden and without the slot.
        await page.evaluate(() => { const f = document.getElementById('mixer-footer'); f.hidden = true; f.removeAttribute('slot'); });
        const off = await footer();
        await shot('z4-stems-footer-off', '#mixer-card');
        await page.evaluate(() => { const f = document.getElementById('mixer-footer'); f.slot = 'footer'; f.hidden = false; });
        const back = await footer();
        metric('stems.footer', { on, off, back });
        check(on.slot === 'footer' && !on.hidden && on.withFooter && on.height > 0, `footer after mount: ${JSON.stringify(on)}`);
        check(!off.withFooter && off.height === 0, `an empty footer bar shows without the slot: ${JSON.stringify(off)}`);
        check(back.withFooter && back.height > 0, `footer not drawn again once the slot is set late: ${JSON.stringify(back)}`);
      } finally {
        await page.mouse.move(0, 0).catch(() => {});
        if (vp0) await page.setViewportSize(vp0).catch(() => {});
      }
    });

    // ---- 4. Follow run: bass --------------------------------------------------------------------------------
    await step('4. Follow run, bass (cable calibration, headphones off)', async () => {
      // The instrument: a stable GainNode fed by one AudioBufferSourceNode per run (follow.spec).
      await page.evaluate(async () => {
        const S = window.__session;
        const ac = await S.getAudioContext();
        if (ac.state !== 'running') await ac.resume();
        window.__liveIn = new GainNode(ac, { gain: 1 });
        // Keep the test instrument rendered while Follow mode is off (follow.spec, fix round 4).
        window.__liveIn.connect(new AnalyserNode(ac));
        S.services.input.setTestSource(window.__liveIn);
        S.settings.set('headphones', false);
      });
      await until(() => window.__session.store.get('input')?.granted === true, null, 10000, 'the test source');
      const cal = await page.evaluate(async () => {
        const S = window.__session;
        const ac = await S.getAudioContext();
        const { makeCalibration, saveCalibration } = await import('/js/audio/calibrate.js');
        const c = makeCalibration({
          method: 'cable', rttFrames: 0, sampleRate: ac.sampleRate, runs: 5, psr: 50, renderQuantumSize: ac.renderQuantumSize ?? 128,
          baseLatency: ac.baseLatency, outputLatency: ac.outputLatency, engineOffsetMs: 0, loopChannel: 1, headphones: false,
          inputLabel: S.store.get('input').label, sinkId: '',
        });
        c.biasMs = 0;
        saveCalibration(c);
        return S.services.calibration.refresh();
      });
      check(cal && cal.rttFrames === 0 && cal.method === 'cable' && cal.biasMs === 0 && cal.parts === undefined, `calibration ${JSON.stringify(cal)}`);
      await until(() => window.__session.store.get('follow')?.available === true, null, 20000, 'follow mode to become available');
      const u = await followUi();
      metric('bass.followBefore', u);
      check(u.warning === null && u.warningHidden === true && u.toggleDisabled === false, `bass, headphones off: ${JSON.stringify(u)}`);
      const out = await followRun('bass');
      check(out && out.warningsWhileOn.length === 0, `bass: warnings while following: ${JSON.stringify(out?.warningsWhileOn)}`);
    });

    // ---- 4b. a fixed-rate bench take as Bass: meta, reference and profile, score, replay, Results row --------
    await step(`4b. bench take as Bass (fixed rate, ${TAKE_S} s from bar 4): meta, bass reference and profile, score, replay, Results row`, async () => {
      let takeId = null;
      try {
        // The player: the truth bass stem from bar 4, started at the run's tStart. With the cable calibration (no
        // round trip) it plays in time with the band, so the fixed-rate truth g(tCap) = a_engine(tCap) holds by
        // construction, as for bench.spec's guitar. The take goes through the app's takes service (the bench view is
        // hidden on #play), which picks the reference and the follower profile from the session's part.
        const n0 = await page.evaluate(async ([x0, s]) => {
          const S = window.__session;
          const eng = S.services.session.engine;
          const { decodeWav } = await import('/js/dsp/wav.js');
          const w = decodeWav(await (await fetch('/_testsongs/basic/stems/bass.wav')).arrayBuffer());
          const from = Math.round(x0 * w.sampleRate);
          const n = Math.min(w.channels[0].length - from, Math.round((s + 4) * w.sampleRate));
          const b = new AudioBuffer({ length: n, sampleRate: w.sampleRate, numberOfChannels: w.channels.length });
          w.channels.forEach((c, k) => b.getChannelData(k).set(c.subarray(from, from + n)));
          window.__liveBuf = b;
          window.__takeRun = null;
          // Removed in the finally block if no run started, so a later Follow run cannot start this player too.
          const onRun = (e) => {
            window.__takeRun = { ...e.detail };
            const src = new AudioBufferSourceNode(eng.context, { buffer: window.__liveBuf });
            src.connect(window.__liveIn);
            src.start(e.detail.tStart, Math.max(0, e.detail.x0 - x0));
            window.__src = src;
          };
          eng.addEventListener('run-start', onRun, { once: true });
          window.__takeOnRun = { eng, onRun };
          return window.__folLoads.length;
        }, [TAKE_X0, TAKE_S]);
        const started = await page.evaluate(async ([songId, x0]) => {
          const S = window.__session;
          const r = await S.services.takes.record({ songId, mode: 'fixed', rate0: 1, x0, countIn: false });
          return { takeId: r.takeId, follow: S.store.get('follow').enabled, status: S.services.takes.status };
        }, [ID.basic, TAKE_X0]);
        takeId = started.takeId;
        check(started.follow === false && started.status.recording === true && started.status.mode === 'fixed', `bass take start: ${JSON.stringify(started)}`);
        const run = await until(() => window.__takeRun, null, 30000, 'the bass take\'s run');
        check(Math.abs(run.x0 - TAKE_X0) < 1e-6, `the bass take's run starts at x0 = ${run.x0} (${TAKE_X0} expected)`);
        // Live time first: until the run's tStart the engine's time map still gives the position the bass Follow run
        // stopped at (about 55 s), past TAKE_X0 + TAKE_S, so a position test alone would stop the take at once.
        await until(([t1, x1]) => {
          const e = window.__session.services.session.engine;
          const t = e.context.currentTime;
          return t >= t1 && e.xAtT(t) >= x1;
        }, [run.tStart + TAKE_S, TAKE_X0 + TAKE_S], (TAKE_S + 30) * 1000, `the bass take to cover ${TAKE_S} s`);
        const res = await page.evaluate(async () => {
          const S = window.__session;
          const out = await S.services.takes.stop();
          try { window.__src.stop(); } catch { /* ended */ }
          window.__src.disconnect();
          const m = out.meta;
          return {
            takeId: out.takeId, files: out.files, score: out.score,
            meta: {
              complete: m.complete, mode: m.mode, rate0: m.rate0, songId: m.songId, refModelId: m.refModelId, refStem: m.refStem ?? null,
              instrument: m.settings?.instrument ?? null, stateFile: m.stateFile, frames: m.frames, sampleRate: m.sampleRate,
            },
          };
        });
        check(res.takeId === takeId, `takes.stop() stopped ${res.takeId}, not ${takeId}`);
        const missing = Object.entries(res.files).filter(([, size]) => size === null).map(([name]) => name);
        check(missing.length === 0, `bass take files missing: ${missing.join(', ')}`);
        const m = res.meta;
        const durS = m.frames / m.sampleRate;
        check(m.complete === true && m.mode === 'fixed' && m.rate0 === 1 && m.songId === ID.basic && durS >= TAKE_S, `bass take meta: ${JSON.stringify(m)}`);
        // The part the take ran with: the instrument in its settings, the bass stem's reference named in the meta.
        check(m.instrument === 'bass' && m.refStem === 'bass' && m.refModelId === MODEL && Boolean(m.stateFile), `bass take meta part: ${JSON.stringify(m)}`);
        const d = await page.evaluate(async ([id, from]) => {
          const S = window.__session;
          const { readFile } = await import('/js/storage/opfs.js');
          const { decodeSnapshot } = await import('/js/follow/follower.js');
          const { TAKE_FILES, takeDir } = await import('/js/bench/takes.js');
          const snap = decodeSnapshot(await readFile([...takeDir(id), TAKE_FILES.state]));
          const parts = await S.services.takes.load(id);
          // A re-score through the Results card's path (Show): the stored score again, from the stored take.
          const again = await S.services.takes.score(id, { write: false });
          return {
            loads: window.__folLoads.slice(from), profileId: snap.profileId ?? null, updates: parts.follower.length,
            rescore: { median: again.score.alignment?.median ?? null, frames: again.score.frames ?? null, plotPoints: again.plot.t.length },
          };
        }, [takeId, n0]);
        // The follower ran the bass reference with the bass profile: what fol/load answered, and the state snapshot
        // the take starts from (a guitar take's says 'default').
        const wantRef = `/follower-44100-f2-${MODEL}-bass.bin`;
        check(d.loads.length === 1 && d.loads[0].profile === 'bass' && d.loads[0].refPath?.endsWith(wantRef), `bass take fol/load ${JSON.stringify(d.loads)} (…${wantRef}, profile bass expected)`);
        check(d.profileId === 'bass', `bass take follower-state.bin profileId ${d.profileId} (bass expected)`);
        const s = res.score ?? {};
        const a = s.alignment ?? {};
        const scored = {
          error: s.error ?? null, gtSource: s.gtSource ?? null, frames: s.frames ?? null, medianMs: r1(1000 * a.median), p95Ms: r1(1000 * a.p95),
          pct100: a.pct100 ?? null, updates: d.updates, rescore: d.rescore,
        };
        check(s.error === undefined && s.gtSource === 'fixed' && s.frames > 0 && [a.median, a.p95, a.pct100].every(Number.isFinite), `bass take score: ${JSON.stringify(scored)}`);
        check(a.median <= TAKE_MEDIAN_MAX_S, `bass take median error ${scored.medianMs} ms (≤ ${1000 * TAKE_MEDIAN_MAX_S} ms)`);
        check(d.rescore.median === a.median && d.rescore.frames === s.frames && d.rescore.plotPoints > 0, `bass take re-score differs from score.json: ${JSON.stringify(scored)}`);
        check(d.updates >= 25 * TAKE_S, `bass take: ${d.updates} follower updates (≥ ${25 * TAKE_S}, half the follower's 50 per second)`);
        // A replay (bench.spec's path) restores follower-state.bin into a follower on the meta's reference: it must
        // reproduce follower.json exactly.
        const rep = await page.evaluate(async (id) => {
          const { replayTake } = await import('/js/bench/replay.js');
          const r = await replayTake(id);
          return { identical: r.identical, compared: r.compared, firstDiff: r.firstDiff, n: r.updates.length, ms: Math.round(r.ms), medianMs: Number((r.metrics.alignment.median * 1000).toFixed(1)) };
        }, takeId);
        check(rep.identical && rep.compared === d.updates && rep.n === d.updates, `bass take replay vs follower.json: ${JSON.stringify(rep)}`);
        // The Results table (bench-view, rendered after the take's last change): the song cell names the part.
        const row = await until((id) => {
          const tr = document.querySelector(`#results-rows tr[data-take="${id}"]`);
          const f = (k) => tr?.querySelector(`[data-field="${k}"]`)?.textContent ?? '';
          return tr && /ms$/.test(f('median')) ? { song: f('song'), median: f('median'), p95: f('p95'), take: f('take') } : null;
        }, takeId, 10000, 'the bass take\'s Results row');
        check(row.song === 'basic (instruments) (Bass)', `bass take Results song cell ${JSON.stringify(row.song)} ('basic (instruments) (Bass)' expected)`);
        metric('take.bass', { takeId, durationS: r3(durS), meta: m, loads: d.loads, profileId: d.profileId, score: scored, replay: rep, row });
      } finally {
        // The take goes again here (the spec's cleanup deletes any take of the seeded songs too, if this does not run).
        const fin = await page.evaluate(async (id) => {
          const S = window.__session;
          const takes = S.services.takes;
          const h = window.__takeOnRun;
          if (h) h.eng.removeEventListener('run-start', h.onRun);
          window.__takeOnRun = null;
          if (window.__takeRun) {
            try { window.__src?.stop(); } catch { /* ended */ }
            window.__src?.disconnect();
          }
          window.__liveBuf = null;
          if (takes.status.recording) await takes.stop();
          if (id) await takes.delete(id);
          return { left: id ? (await takes.list()).filter((t) => t.takeId === id).length : 0, recording: takes.status.recording };
        }, takeId);
        check(fin.left === 0 && fin.recording === false, `the bass take after its delete: ${JSON.stringify({ takeId, ...fin })}`);
      }
    });

    // ---- 5. drums: switch, repair, header, the drum bleed warning, Follow run --------------------------------
    await step('5. drums: repair, header (gate hold 0.5 s), the drum bleed-unmeasured warning, Follow run', async () => {
      const since = await switchTo('drums');
      announced(await saidSince(since), 'Your part is now Drums.');
      const r = await partReady('drums', since);
      metric('repair.drums', r);
      check(same(r.jobs, ['repair:drums']) && same(r.done, ['repair:follower-ref']), `jobs after the switch: ${JSON.stringify(r)}`);
      check(same(legacyPair((await analysisOf(ID.basic)).intensity), pairBefore), 'the legacy pair changed with the drums repair');
      const m = await manifestOf(ID.basic);
      check(m.followerRefs.length === 3 && same(m.followerRefs[2], { sr: 44100, featureVersion: 2, modelId: MODEL, file: `analysis/a1/follower-44100-f2-${MODEL}-drums.bin`, stem: 'drums' }),
        `followerRefs: ${JSON.stringify(m.followerRefs)}`);
      const ref = await refOf(ID.basic, MODEL, 'drums');
      metric('repair.drums.header', { stem: ref.meta.stem, profile: ref.meta.profile, gate: ref.meta.gate, onsetRawF: ref.onsetRawF });
      check(ref.meta.stem === 'drums' && ref.meta.profile?.id === 'drums' && ref.meta.profile.gateHoldS === 0.5 && ref.onsetRawF === null, `drums header: ${JSON.stringify(ref.meta)}`);
      await until(() => window.__session.store.get('follow')?.available === true, null, 20000, 'follow mode available for drums');
      const want = await followTextOf('bleed-unmeasured', 'drums');
      const u = await followUi();
      metric('drums.followBefore', u);
      check(/^Your drum mics also hear the band from the speakers/.test(want) && u.warningHidden === false && u.warningText.includes(want) && u.warning?.includes(want),
        `#follow-warning for drums on speakers: ${JSON.stringify(u)}`);
      check(u.available === true && u.toggleDisabled === false, `Follow mode not available with the warning: ${JSON.stringify(u)}`);
      await followRun('drums');
    });

    // ---- 6. vocals: header (wide gate, live floor), the warning with and without headphones, Follow run ------
    await step('6. vocals: header (gate −30/−36 dB, live floor −30 dB), warning off/on with headphones, Follow run', async () => {
      const since = await switchTo('vocals');
      announced(await saidSince(since), 'Your part is now Vocals.');
      const r = await partReady('vocals', since);
      metric('repair.vocals', r);
      check(same(r.jobs, ['repair:vocals']) && same(r.done, ['repair:follower-ref']), `jobs after the switch: ${JSON.stringify(r)}`);
      check(same(legacyPair((await analysisOf(ID.basic)).intensity), pairBefore), 'the legacy pair changed with the vocals repair');
      const ref = await refOf(ID.basic, MODEL, 'vocals');
      metric('repair.vocals.header', { stem: ref.meta.stem, profile: ref.meta.profile, gate: ref.meta.gate });
      check(ref.meta.stem === 'vocals' && ref.meta.gate?.openDb === -30 && ref.meta.gate?.closeDb === -36, `vocals header gate: ${JSON.stringify(ref.meta.gate)}`);
      check(ref.meta.profile?.id === 'vocals' && ref.meta.profile.liveLpFloorDb === -30, `vocals header profile: ${JSON.stringify(ref.meta.profile)}`);
      await until(() => window.__session.store.get('follow')?.available === true, null, 20000, 'follow mode available for vocals');
      const want = await followTextOf('bleed-unmeasured', 'vocals');
      const off = await followUi();
      check(/^Your vocal mic also hears the band from the speakers/.test(want) && off.warningHidden === false && off.warningText.includes(want), `#follow-warning for vocals on speakers: ${JSON.stringify(off)}`);
      await page.evaluate(() => window.__session.settings.set('headphones', true));
      await until(() => window.__session.store.get('follow')?.warning === null, null, 10000, 'the warning to go with headphones');
      await sleep(100);
      const hp = await followUi();
      check(hp.warningHidden === true && hp.available === true, `with headphones: ${JSON.stringify(hp)}`);
      await page.evaluate(() => window.__session.settings.set('headphones', false));
      await until((w) => window.__session.store.get('follow')?.warning?.includes(w), want, 10000, 'the warning back on speakers');
      metric('vocals.warning', { speakers: off.warning, headphones: hp.warning, hiddenWithHeadphones: hp.warningHidden });
      await followRun('vocals');
    });

    // ---- 7. keys (the piano stem, default profile): Follow run, report only ----------------------------------
    await step('7. keys: header without a profile, Follow run (TRACK checked; within a click reported)', async () => {
      const since = await switchTo('keys');
      announced(await saidSince(since), 'Your part is now Keys.');
      const r = await partReady('keys', since);
      metric('repair.keys', r);
      check(same(r.jobs, ['repair:piano']) && same(r.done, ['repair:follower-ref']), `jobs after the switch: ${JSON.stringify(r)}`);
      check(same(legacyPair((await analysisOf(ID.basic)).intensity), pairBefore), 'the legacy pair changed with the piano repair');
      const ref = await refOf(ID.basic, MODEL, 'piano');
      metric('repair.keys.header', { stem: ref.meta.stem, profile: ref.meta.profile ?? null, gate: ref.meta.gate });
      check(ref.meta.stem === 'piano' && ref.meta.profile === undefined && ref.onsetRawF === null, `keys header: ${JSON.stringify(ref.meta)}`);
      const mx = await mixerState();
      metric('keys.presence', mx.presence);
      check(mx.presence.present === true && mx.note === mx.want && /^HTDemucs’s keys stem holds mostly acoustic piano/.test(mx.note ?? ''), `keys note: ${JSON.stringify({ note: mx.note, presence: mx.presence })}`);
      await followRun('keys');
    });

    // ---- 8. back to guitar: no job, same refs, the mix swapped back ------------------------------------------
    await step('8. back to Guitar: no importer job, followerRefs unchanged, the mix back, Follow available', async () => {
      const before = await manifestOf(ID.basic);
      metric('basic.followerRefs', before.followerRefs.map((e) => e.stem ?? '(legacy)'));
      const since = await switchTo('guitar');
      // The reopen's repair decision (#maybeRepair, after its module probes) is part of the open the session queued:
      // `settled` resolves after it, so a repair it asks for is recorded by then. 1.5 s more as a margin.
      await page.evaluate(() => window.__session.services.session.settled);
      await sleep(1500);
      await page.evaluate(() => window.__session.services.importer.whenIdle());
      const r = await page.evaluate((s) => ({
        reopened: window.__sessionEv.filter((e) => e.t >= s && e.type === 'loaded').length,
        jobs: window.__jobs.filter((j) => j.t >= s), done: window.__ev.filter((e) => e.t >= s && e.type === 'import-done').length,
        queued: window.__session.services.importer.jobs().length, busy: window.__session.services.session.busy,
      }), since);
      metric('guitar.jobs', r);
      // Keys (piano) → guitar is a reopen: without its 'loaded' event `settled` would not have covered a repair.
      check(r.reopened >= 1, `the switch back to guitar recorded no reopen ('loaded' ${r.reopened})`);
      check(r.jobs.length === 0 && r.done === 0 && r.queued === 0 && r.busy === false, `switching back to guitar started a job: ${JSON.stringify(r)}`);
      const after = await manifestOf(ID.basic);
      check(same(after.followerRefs, before.followerRefs), `followerRefs changed: ${JSON.stringify(after.followerRefs)}`);
      announced(await saidSince(since), 'Your part is now Guitar.');
      const m = await mixerState();
      metric('guitar.mixer', m.rows);
      const byStem = Object.fromEntries(m.rows.map((x) => [x.stem, x]));
      check(m.rows[0]?.stem === 'guitar' && m.rows[0].mark === 'your part' && m.rows[0].mute === true && m.rows[0].vol === -12, `first row: ${JSON.stringify(m.rows[0])}`);
      check(byStem.bass?.mute === false && byStem.bass.vol === 0, `bass row: ${JSON.stringify(byStem.bass)}`);
      check(byStem.vocals?.vol === -6, `vocals row: ${JSON.stringify(byStem.vocals)}`);
      check(m.song.instrument === 'guitar' && m.song.instrumentStem === 'guitar', `store.song: ${JSON.stringify(m.song)}`);
      // D29: nav back on the legacy pair (the same object for the legacy stem), and that pair, both halves, still the
      // one from before any switch after the bass, drums, vocals and piano repairs (central invariant).
      const nav = await navRates(ID.basic);
      check(same(legacyPair(nav.raw), pairBefore), 'the legacy pair in analysis.json is not the one from before any switch');
      check(same(nav.session, pairBefore), 'session.analysis does not hold the legacy pair from before any switch after switching back to guitar');
      metric('basic.parts', Object.keys(nav.raw.parts ?? {}));
      check(same(Object.keys(nav.raw.parts ?? {}).sort(), ['bass', 'drums', 'piano', 'vocals']), `intensity.parts: ${JSON.stringify(Object.keys(nav.raw.parts ?? {}))}`);
      await until(() => window.__session.store.get('follow')?.available === true, null, 20000, 'follow mode available for guitar');
      const u = await followUi();
      check(u.available === true && u.toggleDisabled === false && u.warning === null, `guitar Follow: ${JSON.stringify(u)}`);
      // The legacy reference reaches the follower with the default profile (no run).
      const n0 = await page.evaluate(() => window.__folLoads.length);
      await page.click('#follow-toggle');
      await until(() => window.__session.store.get('follow')?.phase === 'on', null, 20000, 'follow mode on (guitar)');
      const loads = await page.evaluate((n) => window.__folLoads.slice(n), n0);
      await page.click('#follow-toggle');
      await until(() => window.__session.store.get('follow')?.enabled === false, null, 10000, 'follow mode off (guitar)');
      metric('guitar.folLoad', loads);
      check(loads.length === 1 && loads[0].profile === 'default' && loads[0].refPath?.endsWith(`/follower-44100-f2-${MODEL}.bin`), `guitar fol/load: ${JSON.stringify(loads)}`);
    });

    // ---- 9. short (HTDemucs; keys in Other, piano silent) as keys: part-missing ------------------------------
    await step('9. short as Keys with a silent piano stem: empty-part note, part-missing in Follow mode and on the bench', async () => {
      const r = await seed({
        id: ID.short, name: 'short', model: MODEL, title: 'short (instruments)',
        map: { drums: ['drums'], bass: ['bass'], other: ['keys'], vocals: ['vocals'], guitar: ['guitar'], piano: [] },
      });
      metric('seed.short', { ran: r.ran, stageB: r.stageB, followerRefs: r.followerRefs, ms: r.ms });
      check(r.stageB === 'done' && r.followerRefs.length === 1 && r.followerRefs[0].stem === undefined, `repair: ${JSON.stringify(r)}`);
      await openSeeded(ID.short);
      const since = await switchTo('keys');
      await settle();
      const done = await page.evaluate((s) => ({
        jobs: window.__jobs.filter((j) => j.t >= s).map((j) => `${j.kind}:${j.stem}`),
        done: window.__ev.filter((e) => e.t >= s && (e.type === 'import-done' || e.type === 'import-failed')).map((e) => `${e.type}:${e.kind}:${e.ran ?? e.message}`),
      }), since);
      metric('short.keys.jobs', done);
      const m = await mixerState();
      metric('short.keys', { presence: m.presence, note: m.note, rows: m.rows.map((x) => x.stem) });
      check(m.song.instrumentStem === 'piano' && m.rows[0]?.stem === 'piano' && m.presence.present === false, `short as keys: ${JSON.stringify({ song: m.song, presence: m.presence })}`);
      check(m.note === m.want && NOTE.empty.test(m.note ?? ''), `the empty-part note: ${JSON.stringify(m.note)}`);
      const want = await followTextOf('part-missing', 'keys');
      await until(() => window.__session.store.get('follow')?.code === 'part-missing', null, 10000, "store.follow code 'part-missing'");
      await sleep(100);
      const u = await followUi();
      metric('short.keys.follow', u);
      check(u.code === 'part-missing' && u.available === false && u.toggleDisabled === true, `Follow mode for a missing part: ${JSON.stringify(u)}`);
      check(NOTE.followPartMissing.test(want ?? '') && u.reason === want && u.warningHidden === false && u.warningText === want, `#follow-warning: ${JSON.stringify(u)}`);
      const nav = await navRates(ID.short);
      check(nav.session.onsetRate === null && nav.session.activeFrac === null, `nav rates for a missing part: ${JSON.stringify(nav.session).slice(0, 120)}`);
      const take = await page.evaluate(async (songId) => {
        const S = window.__session;
        const { takeText } = await import('/js/bench/takes.js');
        let res;
        try {
          await S.services.takes.record({ songId, mode: 'fixed', play: false });
          res = { refused: false };
        } catch (e) {
          res = { refused: true, name: e?.name, code: e?.code ?? null, message: e?.message };
        }
        const rows = (await S.services.takes.list()).filter((t) => t.songId === songId).length;
        return { ...res, want: takeText('part-missing', 'keys'), busy: S.services.takes.status.busy, rows };
      }, ID.short);
      metric('short.keys.take', take);
      check(take.refused && take.name === 'TakeError' && take.code === 'part-missing' && take.message === take.want && NOTE.takePartMissing.test(take.message ?? ''),
        `bench take: ${JSON.stringify(take)}`);
      check(take.busy === false && take.rows === 0, `bench after the refusal: ${JSON.stringify(take)}`);
    });

    // ---- 10. short re-seeded as SCNet: keys share Other, bass gets its own reference -------------------------
    await step('10. short as SCNet: guitar → keys keeps the Other stem, → bass adds the scnet4 bass reference', async () => {
      await settle();
      // Delete the open song: the session closes it and forgets its part (P4 polish).
      const del = await page.evaluate((songId) => window.__session.services.songs.delete(songId), ID.short);
      check(del.ok === true, `delete the open short: ${JSON.stringify(del)}`);
      await until(() => window.__session.store.get('song') === null && window.__session.services.session.songId === null, null, 10000, 'the deleted song to close');
      const closed = await page.evaluate(() => ({ instrument: window.__session.services.session.instrument, stem: window.__session.services.session.instrumentStem }));
      metric('deleteOpen.session', closed);
      check(closed.instrument === null && closed.stem === null, `session after deleting the open song: ${JSON.stringify(closed)}`);
      await pickInstrument('guitar');
      const r = await seed({
        id: ID.short, name: 'short', model: 'scnet4', title: 'short (instruments, SCNet)',
        map: { drums: ['drums'], bass: ['bass'], other: ['keys', 'guitar'], vocals: ['vocals'] },
      });
      metric('seed.shortScnet', { ran: r.ran, stageB: r.stageB, followerRefs: r.followerRefs, ms: r.ms });
      check(r.stageB === 'done' && same(r.followerRefs, [{ sr: 44100, featureVersion: 2, modelId: 'scnet4', file: 'analysis/a1/follower-44100-f2-scnet4.bin' }]), `SCNet repair: ${JSON.stringify(r)}`);
      await openSeeded(ID.short);
      await settle();
      const g = await mixerState();
      check(g.song.instrument === 'guitar' && g.song.instrumentStem === 'other', `SCNet as guitar: ${JSON.stringify(g.song)}`);
      const refs0 = (await manifestOf(ID.short)).followerRefs;
      const since = await now();
      await pickInstrument('keys');
      await until(() => window.__session.store.get('song')?.instrument === 'keys', null, 10000, 'store.song.instrument keys');
      await sleep(1000);
      // A reopen would have been queued at the switch: once the queue is through, its 'loading' event is recorded.
      await page.evaluate(() => window.__session.services.session.settled);
      const k = await page.evaluate((s) => ({
        loading: window.__sessionEv.filter((e) => e.t >= s && e.type === 'loading').length,
        jobs: window.__jobs.filter((j) => j.t >= s).length,
        session: { instrument: window.__session.services.session.instrument, stem: window.__session.services.session.instrumentStem, loaded: window.__session.services.session.loaded },
      }), since);
      const m = await mixerState();
      metric('scnet.keys', { ...k, note: m.note, rows: m.rows.map((x) => x.stem) });
      check(k.loading === 0 && k.jobs === 0, `guitar → keys on SCNet reopened or queued a job: ${JSON.stringify(k)}`);
      check(k.session.instrument === 'keys' && k.session.stem === 'other' && k.session.loaded && m.song.instrumentStem === 'other' && m.rows[0]?.stem === 'other',
        `SCNet keys: ${JSON.stringify({ k, song: m.song })}`);
      check(m.note === NOTE.scnetKeys && m.note === m.want, `SCNet keys note: ${JSON.stringify(m.note)}`);
      check(same((await manifestOf(ID.short)).followerRefs, refs0), 'followerRefs changed on guitar → keys');
      announced(await saidSince(since), 'Your part is now Keys.');
      // The legacy stem is exempt from part-missing: keys on SCNet follow the Other reference as guitar does.
      await until(() => window.__session.store.get('follow')?.available === true, null, 10000, 'follow mode available for SCNet keys');
      const sinceBass = await switchTo('bass');
      // The recorder's positive control: this switch does reopen, so a 'loading' event must be there (else the
      // "no 'loading' event" check above passes on a recorder that hears nothing).
      const loadingBass = await page.evaluate((s) => window.__sessionEv.filter((e) => e.t >= s && e.type === 'loading').length, sinceBass);
      metric('scnet.bass.loading', loadingBass);
      check(loadingBass >= 1, `→ bass on SCNet recorded no session 'loading' event (${loadingBass})`);
      const rb = await partReady('bass', sinceBass);
      metric('scnet.bass.repair', rb);
      check(same(rb.jobs, ['repair:bass']) && same(rb.done, ['repair:follower-ref']), `jobs after → bass: ${JSON.stringify(rb)}`);
      const mb = await manifestOf(ID.short);
      metric('scnet.bass.followerRefs', mb.followerRefs);
      check(same(mb.followerRefs, [...refs0, { sr: 44100, featureVersion: 2, modelId: 'scnet4', file: 'analysis/a1/follower-44100-f2-scnet4-bass.bin', stem: 'bass' }]),
        `SCNet followerRefs after → bass: ${JSON.stringify(mb.followerRefs)}`);
    });

    // ---- 11. no alerts, no error events ---------------------------------------------------------------------
    await step('11. no alerts and no error events', async () => {
      const r = await page.evaluate(() => ({
        alerts: [...document.querySelectorAll('#alerts wa-callout[role="alert"]')].map((a) => a.textContent.trim().slice(0, 200)),
        errors: window.__ev.filter((e) => e.type === 'error' || e.type === 'import-failed').map((e) => `${e.type}: ${e.message}`),
        said: window.__said.map((x) => x.text),
      }));
      metric('announcements', r.said.join(' | ').slice(0, 2000));
      check(r.alerts.length === 0, `alerts: ${JSON.stringify(r.alerts)}`);
      check(r.errors.length === 0, `EV.ERROR: ${JSON.stringify(r.errors)}`);
    });
  } finally {
    // ---- cleanup: the next specs share this origin ----------------------------------------------------------
    // Each action has its own limit (220 s together), so one that hangs cannot keep the rest from running.
    const cleanupIn = (p) => p.evaluate(async ([ids, orig]) => {
      const S = window.__session;
      const out = [];
      // What the app reports while the cleanup runs (step 11 read everything before it). Its own listeners, so that
      // a fresh page, which has no recorders, counts too; an alert is new, or its count went up.
      const raised = [];
      const onRaised = (e) => raised.push(`${e.type}: ${e.detail?.message ?? (typeof e.detail?.error === 'string' ? e.detail.error : '')}`);
      for (const type of ['error', 'import-failed']) S.bus.addEventListener(type, onRaised);
      const alertsNow = () => new Map([...document.querySelectorAll('#alerts wa-callout[role="alert"]')].map((a) => [a.dataset.message, a.dataset.count ?? '1']));
      const alerts0 = alertsNow();
      const tryDo = async (what, fn, ms = 15000) => {
        let timer;
        try {
          await Promise.race([fn(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms / 1000} s`)), ms); })]);
        } catch (e) {
          out.push(`${what}: ${e?.message ?? e}`);
        } finally {
          clearTimeout(timer);
        }
      };
      await tryDo('stop the take source', () => {
        clearInterval(window.__sampler);
        try { window.__src?.stop(); } catch { /* not started */ }
        window.__src?.disconnect();
        window.__unsub?.forEach((u) => u());
      });
      // A bench take only records here if step 4b was cut off before its own finally block or step 9's refusal broke:
      // stop it, and delete any take of the seeded songs (step 4b's too, when its own delete did not run).
      await tryDo('bench take', async () => {
        const takes = S.services.takes;
        if (!takes) return;
        if (takes.status?.recording) await takes.stop();
        for (const row of await takes.list()) if (ids.includes(row.songId)) await takes.delete(row.takeId);
      });
      await tryDo('follow off', async () => { if (S.services.follow?.enabled) await S.services.follow.disable(); });
      await tryDo('stop', () => S.services.session.stop());
      await tryDo('importer idle', () => S.services.importer.whenIdle(), 45000);
      await tryDo('close', () => S.services.session.close());
      await tryDo('settings', () => {
        S.settings.set('instrument', 'guitar');
        S.settings.set('headphones', orig.headphones);
      });
      for (const id of ids) {
        await tryDo(`delete ${id.slice(0, 8)}`, async () => {
          const r = await S.services.songs.delete(id);
          if (r.ok === false) throw new Error(JSON.stringify(r));
        }, 20000);
      }
      await tryDo('library', () => S.services.importer.refreshLibrary?.());
      await tryDo('calibration', () => {
        if (orig.latency === null) localStorage.removeItem('session.latency.v1');
        else localStorage.setItem('session.latency.v1', orig.latency);
        return S.services.calibration.refresh();
      });
      await tryDo('hooks', () => {
        delete S.services.importer.repair;
        delete S.services.importer.regrid;
        if (window.__folCall) window.__folCall.client.call = window.__folCall.call;
      });
      const songsLeft = (await Promise.all(ids.map((id) => S.services.songs.get(id)))).filter(Boolean).length;
      for (const type of ['error', 'import-failed']) S.bus.removeEventListener(type, onRaised);
      return {
        errors: out, instrument: S.settings.get('instrument'), headphones: S.settings.get('headphones'),
        latencyRestored: localStorage.getItem('session.latency.v1') === orig.latency, songsLeft,
        raised, alerts: [...alertsNow()].filter(([m, n]) => alerts0.get(m) !== n).map(([m]) => String(m).slice(0, 200)),
      };
    }, [[ID.basic, ID.short], original]);
    /** The cleanup in page `p`, given up 10 s before the runner's timeout (the runner then closes the page anyway). */
    const cleanupBefore = (p) => {
      let timer;
      const left = Math.max(1000, specT0 + (timeout - 10) * 1000 - Date.now());
      return Promise.race([
        cleanupIn(p),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('no answer before the runner\'s timeout')), left); }),
      ]).catch((e) => ({ errors: [`cleanup: ${e?.message ?? e}`] })).finally(() => clearTimeout(timer));
    };
    let cleanup = await cleanupBefore(page);
    // The page itself is gone (closed, or crashed): the same cleanup in a fresh page of this context, while the
    // runner's timeout is still far off (the runner closes every page this spec opened once the spec returns).
    if (cleanup.instrument === undefined && (page.isClosed() || /closed|crash/i.test(String(cleanup.errors))) && Date.now() < specT0 + (timeout - 90) * 1000) {
      const first = cleanup.errors;
      try {
        const fresh = await context.newPage();
        await openSession(fresh, baseURL, 'play');
        cleanup = { ...(await cleanupBefore(fresh)), freshPage: true, firstAttempt: first };
        await fresh.close().catch(() => {});
      } catch (e) {
        cleanup = { errors: [...first, `cleanup in a fresh page: ${e?.message ?? e}`] };
      }
    }
    metric('cleanup', cleanup);
    check(cleanup.errors?.length === 0, `cleanup: ${JSON.stringify(cleanup.errors)}`);
    check(cleanup.instrument === 'guitar' && cleanup.headphones === original.headphones && cleanup.latencyRestored === true && cleanup.songsLeft === 0,
      `state left for the next specs: ${JSON.stringify(cleanup)}`);
    // A cleanup that gave up has already failed above; one that ran says what the app reported meanwhile.
    if (Array.isArray(cleanup.raised)) {
      check(cleanup.raised.length === 0 && cleanup.alerts.length === 0, `errors during the cleanup: ${JSON.stringify({ raised: cleanup.raised, alerts: cleanup.alerts })}`);
    }
  }

  return { ok: failures.length === 0, failures, metrics };
};
