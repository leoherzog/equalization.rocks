// play spec (ARCHITECTURE.md §2.10, §7.5–7.7, §9.1, §11): the Play view through the real UI.
//
//   node tools/run-browser-tests.mjs play --profile s8-play
//
// Imports `short` (and later `waltz`) itself: every run is a new origin with an empty OPFS.
//  1. Open `short` from the library: section buttons with names; mixer controls named "Mute Drums",
//     "Volume Guitar", … (accessibility snapshot); guitar first, muted and marked "your part".
//  2. Space with the focus on the body starts with a count-in (transport count-in → playing).
//  3. The position advances 3 s ± 0.1 s in 3 s; at tempo 80 % it advances at 0.8× ± 3 %.
//  4. Muting drums drops its level (engine analyser and `<meter>`) below −50 dBFS within 200 ms.
//  5. Loop on section 2: the position wraps at least once and stays inside the loop.
//  6. Mouse-clicked Play, then Space: pauses exactly once (no shortcut command, one button click).
//  7. A synthetic EV.CUE {cue: 'start-stop'} toggles play exactly once (each way).
//  8. "To start" resets to 0 (paused and while playing).
//  9. Count-in: the per-song override wins over the Settings default and store.countIn shows the effective
//     value; the click count follows it; `C` toggles it.
// 10. Grid tools ×2 doubles the beat count (2n − 1) and re-renders the sections; ÷2 restores it.
// 11. Repair on open: stageB set to 'failed' → reopening shows "Finishing analysis…" and ends with stageB
//     'done' (stage-b.js answers 200), while playback continues.
// 12. manifest.user.tempoPct persists across a reload.
// 13. A second song (`waltz`, 3/4) and back again: both play.
// 14. The instrument row's note on what muting "your part" also mutes, per separation model: the
//     imported `short` (HTDemucs) and `short` seeded as an SCNet song (4 stems, "Other" first); the text, its id and
//     the mute box's aria-description; screenshots light, dark and 390 px under $S/shots/round4/.
// 15. The scrubber, the section colours and the layout: #position never turns invalid while written every frame, and no long
//     animation frame comes from it; seven section groups drawn by the real canvas code are told apart (ΔE ≥ 10)
//     in light and dark; two columns at 1280 px (left wider), stacked at 600 px. Shots: $S/shots/z3-*.png.
// Chords and key: the header line ends with the detected key; the chord at the
// position is in #position-readout (shown symbol aria-hidden, spoken copy visually hidden), in the scrubber's
// spoken value and in the timeline's hover title (`chordProbe`), on `short` after its import (1), on `waltz` (13),
// and around the stage-B repair (11): absent while the analysis has no chords and key, present once it finishes.
// No alerts and no EV.ERROR; the runner fails the test on any console error.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  chooseOption, importSong as importFromFile, innerAttr, openSession, openSong, selectView, setChecked, setValue, toggleDetails,
  wantStep,
} from '../wa.mjs';

export const timeout = 900;

const scratch = process.env.S || (process.env.SESSION_PW ? path.dirname(process.env.SESSION_PW) : '');
const SONGS = process.env.SESSION_TESTSONGS || path.join(scratch, 'testsongs');
const songFile = (name) => path.join(SONGS, name, 'mix.wav');
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const SHOTS = scratch ? path.join(scratch, 's8', 'shots') : null;
const SHOTS4 = scratch ? path.join(scratch, 'shots', 'round4') : null;
const SHOTS_Z3 = scratch ? path.join(scratch, 'shots') : null;

export default async ({ page, baseURL, log }) => {
  const failures = [];
  const metrics = {};
  const metric = (name, value, unit) => { metrics[name] = unit ? { value, unit } : { value }; };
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

  for (const s of ['short', 'waltz']) {
    if (!fs.existsSync(songFile(s))) return { ok: false, failures: [`test song missing: ${songFile(s)} (run tools/make-test-song.py)`], metrics };
  }
  const ids = { short: sha256(songFile('short')), waltz: sha256(songFile('waltz')) };

  // ---- page helpers -------------------------------------------------------------------------------
  const ready = async () => {
    await page.waitForFunction(() => window.__session?.ready, null, { timeout: 30000 });
    await page.evaluate(() => window.__session.ready);
  };
  /** Bus, announcer and #play-status recorders. */
  const hook = () => page.evaluate(() => {
    window.__ev = [];
    const bus = window.__session.bus;
    for (const type of ['transport', 'command', 'cue', 'error', 'song-opened', 'song-closed', 'section', 'import-done', 'import-failed', 'edge-committed', 'edge-passed', 'edge-cancelled']) {
      bus.addEventListener(type, (e) => {
        const d = e.detail ?? {};
        const rec = { t: performance.now(), type };
        for (const [k, v] of Object.entries(d)) {
          // detail.t (context time) must not overwrite the record's page time.
          if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) rec[k === 't' ? 'ctxT' : k] = v;
        }
        if (d.edge) rec.edge = { id: d.edge.id, kind: d.edge.kind, reason: d.edge.reason ?? null };
        if (d.section && typeof d.section === 'object') rec.sectionName = d.section.name;
        if (d.error) rec.error = String(d.error?.message ?? d.error);
        window.__ev.push(rec);
      });
    }
    window.__said = [];
    const out = document.getElementById('announcer');
    new MutationObserver(() => window.__said.push({ t: performance.now(), text: out.textContent }))
      .observe(out, { childList: true, characterData: true, subtree: true });
    window.__status = [];
    const st = document.getElementById('play-status');
    new MutationObserver(() => window.__status.push({ t: performance.now(), text: st.textContent }))
      .observe(st, { childList: true, characterData: true, subtree: true });
  });
  const now = () => page.evaluate(() => performance.now());
  const events = (type, since = 0) => page.evaluate(([ty, s]) => window.__ev.filter((e) => e.type === ty && e.t >= s), [type, since]);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const state = () => page.evaluate(() => {
    const s = window.__session.services.session;
    const a = s.engine?.audibleState();
    return { engine: s.engine?.state ?? null, store: window.__session.store.get('transport'), x: a?.x ?? null, t: a?.t ?? null };
  });
  const waitState = (want, timeoutMs = 8000) => page.waitForFunction((w) => window.__session.services.session.engine?.state === w, want, { timeout: timeoutMs, polling: 20 });
  /** Position advance over `ms` of wall time, measured in the page. */
  const measure = (ms) => page.evaluate(async (dur) => {
    const e = window.__session.services.session.engine;
    const a = e.audibleState();
    const t0 = performance.now();
    const states = new Set([e.state]);
    await new Promise((resolve) => {
      const iv = setInterval(() => states.add(e.state), 50);
      setTimeout(() => { clearInterval(iv); resolve(); }, dur);
    });
    const b = e.audibleState();
    const t1 = performance.now();
    return { dx: b.x - a.x, dt: (t1 - t0) / 1000, dtAudio: b.t - a.t, x0: a.x, x1: b.x, rate: b.rate, states: [...states] };
  }, ms);
  const importSong = async (name) => {
    const t0 = await now();
    await importFromFile(page, songFile(name));
    return (await now()) - t0;
  };
  const openFromLibrary = async (name) => {
    const t0 = await now();
    await openSong(page, ids[name]);
    return (await now()) - t0;
  };
  const manifest = (id) => page.evaluate(async (songId) => {
    const { readJson } = await import('/js/storage/opfs.js');
    return readJson(['songs', songId, 'manifest.json']);
  }, id);
  const analysisFile = (id) => page.evaluate(async (songId) => {
    const { readJson } = await import('/js/storage/opfs.js');
    return readJson(['songs', songId, 'analysis', 'a1', 'analysis.json']);
  }, id);
  /**
   * The chord lane and key as the Play view shows them: the lane and key computed from the session's analysis, the
   * chord at the position (or at `atX`) in the readout, the scrubber's spoken value and the canvas's hover title
   * (a synthetic pointermove), and the header line as shown and as spoken.
   */
  const chordProbe = (atX = null) => page.evaluate(async (at) => {
    const { chordAt, chordLane, keyName, spokenNotes } = await import('/js/ui/chord-names.js');
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); // the view's next frame
    const s = window.__session.services.session;
    const a = s.analysis;
    const lane = chordLane(a?.chords, a?.key);
    const x = (s.position() ?? s.engine.audibleState()).x;
    const want = chordAt(lane, x)?.name ?? null;
    const ro = document.getElementById('position-readout');
    const small = document.querySelector('#play-song-title small');
    const textWithout = (el, sel) => {
      if (!el) return null;
      const c = el.cloneNode(true);
      for (const n of c.querySelectorAll(sel)) n.remove();
      return c.textContent;
    };
    const canvas = document.getElementById('timeline');
    const r = canvas.getBoundingClientRect();
    const hx = at ?? x;
    canvas.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + (hx / s.grid.duration) * r.width, clientY: r.bottom - 4, bubbles: true }));
    const key = keyName(a?.key);
    return {
      x, key, keySpoken: spokenNotes(key), rawKey: a?.key ?? null, segments: a?.chords?.segments?.length ?? null,
      named: lane.filter((c) => c.name).length, symbols: [...new Set(lane.filter((c) => c.name).map((c) => c.name.symbol))],
      want: want && { symbol: want.symbol, spoken: want.spoken },
      shown: ro.querySelector('span[aria-hidden="true"]')?.textContent ?? null, said: ro.querySelector('span.wa-visually-hidden')?.textContent ?? null,
      // The wa-slider renders its formatter's text on the role=slider element in its shadow root.
      readoutShown: textWithout(ro, '.wa-visually-hidden'), valuetext: document.getElementById('position').shadowRoot?.querySelector('[role="slider"]')?.getAttribute('aria-valuetext') ?? null,
      titleShown: textWithout(small, '.wa-visually-hidden'), titleSpoken: textWithout(small, '[aria-hidden="true"]'),
      strip: document.querySelector('#chord-strip [data-current]')?.textContent ?? null, wantCaptions: want?.captions ?? null,
      hover: canvas.title, hoverWant: chordAt(lane, hx)?.name?.symbol ?? null,
    };
  }, atX);
  /** Check what `chordProbe` saw against its own lane and key; `present`: the song must have both. */
  const checkChords = (pr, label, { present = true } = {}) => {
    if (present) {
      check(pr.named > 0 && pr.key !== '', `${label}: chords ${pr.named}, key "${pr.key}" (${JSON.stringify(pr.rawKey)})`);
      check(pr.titleShown?.endsWith(` · ${pr.key}`) && pr.titleSpoken?.endsWith(` · ${pr.keySpoken}`), `${label}: header "${pr.titleShown}" / "${pr.titleSpoken}" lacks the key "${pr.key}"`);
    } else {
      check(pr.named === 0 && pr.key === '', `${label}: chords or key before stage B: ${JSON.stringify(pr)}`);
      check(!/major|minor/.test(pr.titleShown ?? ''), `${label}: header "${pr.titleShown}" names a key before stage B`);
    }
    check(pr.want ? pr.strip === '' || pr.wantCaptions.includes(pr.strip) : pr.strip === null, `${label}: chord strip marks "${pr.strip}" for ${JSON.stringify(pr.want)}`);
    if (pr.want) {
      check(pr.shown === pr.want.symbol && pr.said === `chord ${pr.want.spoken}` && pr.readoutShown?.endsWith(` · ${pr.want.symbol}`),
        `${label}: readout "${pr.readoutShown}" / "${pr.said}" for ${JSON.stringify(pr.want)}`);
      check(pr.valuetext?.endsWith(`, chord ${pr.want.spoken}`), `${label}: spoken value "${pr.valuetext}" for ${JSON.stringify(pr.want)}`);
    } else {
      check(pr.shown === null && pr.said === null && !/chord/.test(pr.valuetext ?? ''), `${label}: a chord in the readout or spoken value without one: ${JSON.stringify(pr)}`);
    }
    if (pr.hoverWant) check(pr.hover === pr.hoverWant || pr.hover.endsWith(` · ${pr.hoverWant}`), `${label}: hover title "${pr.hover}" for ${pr.hoverWant}`);
    else check(pr.hover.split(' · ').length <= 2 && (pr.hover === '' || / · bars? /.test(pr.hover)), `${label}: hover title "${pr.hover}" names a chord`);
  };
  const blurBody = () => page.evaluate(() => {
    document.activeElement?.blur?.();
    document.body.focus();
  });
  /** Pause (or stop) through the session and wait until the pause is audible (it lands L_sched ahead). */
  const pauseNow = async () => {
    await page.evaluate(() => window.__session.services.session.pause());
    await page.waitForFunction(() => {
      const e = window.__session.services.session.engine;
      // A pause in the run's first quantum lands at its tStart, where the lead-in x already equals resumeX:
      // also wait until the run's start (= that stop) is audible.
      return ['paused', 'stopped'].includes(e.state) && e.audibleTime() >= (e.planner.run?.tStart ?? 0)
        && e.audibleState().x === e.planner.resumeX;
    }, null, { timeout: 5000, polling: 20 });
  };
  const playAndWait = async (minX = 0.2) => {
    await page.evaluate(() => window.__session.services.session.play());
    await waitState('playing', 10000);
    await page.waitForFunction((m) => {
      const e = window.__session.services.session.engine;
      const run = e.planner.run;
      return e.audibleTime() > run.tStart + 0.05 && e.audibleState().x >= m;
    }, minX, { timeout: 10000, polling: 20 });
  };

  // ---- start from an empty library -----------------------------------------------------------------
  await openSession(page, baseURL, 'library');
  await hook();
  await page.evaluate(async () => {
    const s = window.__session.services;
    await s.importer.cancelAll();
    const r = await s.songs.clearAll();
    if (r.ok === false) throw new Error(`clearAll: ${JSON.stringify(r)}`);
    await s.importer.refreshLibrary();
    window.__session.settings.set('countIn', true);
    window.__session.settings.set('countInBars', 1);
  });

  await step('features loaded, empty Play view', async () => {
    const v = await page.evaluate(() => ({
      features: Object.fromEntries(['./play/session.js', './ui/play-view.js', './ui/mixer-view.js', './ui/grid-tools.js'].map((f) => [f, window.__session.features[f]])),
      service: Boolean(window.__session.services.session),
      empty: !document.getElementById('play-empty').hidden,
      transportHidden: document.getElementById('transport').hidden,
      mixerHidden: document.getElementById('mixer-card').hidden,
    }));
    check(Object.values(v.features).every((s) => s === 'loaded') && v.service, `features: ${JSON.stringify(v)}`);
    check(v.empty && v.transportHidden && v.mixerHidden, `empty Play view: ${JSON.stringify(v)}`);
  });

  await step('import short', async () => {
    const ms = await importSong('short');
    metric('import.short', Math.round(ms), 'ms');
  });

  // ---- 1. open: sections, mixer, guitar ------------------------------------------------------------
  await step('open short: section buttons, mixer names, guitar muted and marked', async () => {
    const ms = await openFromLibrary('short');
    metric('open.short', Math.round(ms), 'ms');
    // Re-recorded against the wa-* markup in Z3 (role names stay button, checkbox, slider, meter).
    const sectionsSnap = await page.locator('#song-sections').ariaSnapshot();
    const mixerSnap = await page.locator('#stems').ariaSnapshot();
    metric('aria.sections', sectionsSnap);
    metric('aria.mixer', mixerSnap);
    const info = await page.evaluate(() => {
      const s = window.__session.services.session;
      const names = s.grid.sections.map((x) => x.name);
      const buttons = [...document.querySelectorAll('#section-list wa-button[data-section]')].map((b) => b.textContent);
      const ids = [...document.querySelectorAll('#section-list wa-button[data-section]')].map((b) => b.id);
      const rows = [...document.querySelectorAll('#mixer-rows tr')].map((tr) => ({
        stem: tr.dataset.stem,
        mark: tr.querySelector('wa-badge')?.textContent.replace(/\s+/g, ' ') ?? null,
        mute: tr.querySelector('wa-checkbox[name="mute"]').checked,
        vol: Number(tr.querySelector('wa-slider[name="vol"]').value),
      }));
      return {
        names, buttons, ids, rows, song: window.__session.store.get('song'), mix: window.__session.store.get('mix'),
        title: document.getElementById('play-song-title').textContent, empty: !document.getElementById('play-empty').hidden,
        engineGuitar: s.engine.mixer.getStem('guitar'), stageB: window.__session.store.get('song').stageB,
      };
    });
    metric('sections', info.names.join(' | '));
    check(info.buttons.length >= 2 && info.buttons.every((t) => t && t.trim().length > 0), `section buttons: ${JSON.stringify(info.buttons)}`);
    check(JSON.stringify(info.buttons) === JSON.stringify(info.names), `buttons ${JSON.stringify(info.buttons)} vs sections ${JSON.stringify(info.names)}`);
    check(info.ids.every((id, i) => id === `section-${i}`), `section button ids: ${JSON.stringify(info.ids)}`);
    // The bar range is the inner button's description (the tooltip is not read with the button).
    const desc0 = await innerAttr(page, '#section-0', 'aria-description');
    check(/^Bars? \d+(–\d+)?$/.test(desc0 ?? ''), `section 0 description: ${desc0}`);
    // Section buttons are named by the section (seen in Z3).
    for (const n of info.names) check(sectionsSnap.includes(`button "${n}"`), `aria snapshot lacks button "${n}": ${sectionsSnap}`);
    for (const [stem, label] of [['drums', 'Drums'], ['bass', 'Bass'], ['other', 'Other'], ['vocals', 'Vocals'], ['guitar', 'Guitar'], ['piano', 'Keys']]) {
      check(info.song.stems.includes(stem), `song lacks stem ${stem}`);
      // Names from mixer-view.js: checkbox "Mute Drums", checkbox "Solo Drums",
      // slider "Volume Drums" and meter "Level Drums".
      for (const pre of ['Mute', 'Solo']) check(mixerSnap.includes(`checkbox "${pre} ${label}"`), `aria snapshot lacks checkbox "${pre} ${label}"`);
      check(mixerSnap.includes(`slider "Volume ${label}"`), `aria snapshot lacks slider "Volume ${label}"`);
      check(mixerSnap.includes(`meter "Level ${label}"`), `aria snapshot lacks meter "Level ${label}"`);
    }
    check(info.rows[0]?.stem === 'guitar' && info.rows[0].mark === 'your part', `first row: ${JSON.stringify(info.rows[0])}`);
    check(info.rows.filter((r) => r.mark).length === 1, 'more than one row marked "your part"');
    check(info.rows[0]?.mute === true && info.rows[0].vol === -12, `guitar row not muted at −12 dB: ${JSON.stringify(info.rows[0])}`);
    check(info.rows.slice(1).every((r) => !r.mute && r.vol === 0), `other rows: ${JSON.stringify(info.rows.slice(1))}`);
    check(info.mix.guitar?.mute === true && info.engineGuitar.mute === true, `guitar mix: ${JSON.stringify(info.mix.guitar)} / engine ${JSON.stringify(info.engineGuitar)}`);
    check(info.song.instrumentStem === 'guitar' && info.song.songId === ids.short, `store.song: ${JSON.stringify(info.song)}`);
    // The note on what muting "your part" also mutes, worded for the song's model.
    const note = await page.evaluate(async () => {
      const { songPartNote } = await import('/js/ui/mixer-view.js');
      const song = window.__session.store.get('song');
      const el = document.querySelector('wa-tooltip[for="mix-part-mark"]');
      const box = document.getElementById(`mix-mute-${song.instrumentStem}`);
      return {
        modelId: song.modelId, text: el?.textContent ?? null, want: songPartNote(song, null, window.__session.services.session.analysis.intensity),
        inRow: Boolean(el?.closest(`tr[data-stem="${song.instrumentStem}"]`)),
        // A description by id cannot reach into the checkbox: the text is the inner input's aria-description.
        description: box?.shadowRoot?.querySelector('input')?.getAttribute('aria-description') ?? null,
      };
    });
    metric('partNote.htdemucs', note);
    // `short`’s separated guitar stem reaches 20 % of its bars (over PART_PRESENCE.minShare): never the empty-part note.
    check(/^htdemucs6s/.test(note.modelId) && note.text === note.want && /^HTDemucs’s guitar stem can also carry some keys and other instruments in the same range/.test(note.text ?? ''),
      `mixer note for ${note.modelId}: ${JSON.stringify(note)}`);
    // The note is a wa-tooltip on the "your part" badge; the mute box carries it as its
    // description (markup from mixer-view.js, seen in Z3).
    check(note.inRow && note.description === note.want,
      `mixer note placement: ${JSON.stringify(note)}`);
    check(info.title.startsWith('mix'), `title: ${info.title}`);
    metric('song.stageB', info.stageB);
    // Chords and key: stage B ran during the import.
    await sleep(100); // a frame for the readout
    const pr = await chordProbe();
    metric('chords.short', { key: pr.key, conf: pr.rawKey?.conf ?? null, segments: pr.segments, named: pr.named, symbols: pr.symbols.join(' '), readout: pr.readoutShown, valuetext: pr.valuetext });
    checkChords(pr, 'short after import');
    const sec2 = await page.evaluate(() => window.__session.services.session.grid.sections[1].start + 1);
    checkChords(await chordProbe(sec2), 'short, hover in section 2');
    await shot('01-open-short');
  });

  // ---- 2. Space on the body starts with a count-in -------------------------------------------------
  await step('Space on body: count-in → playing', async () => {
    await blurBody();
    const t0 = await now();
    await page.keyboard.press('Space');
    await waitState('playing', 10000);
    const tr = (await events('transport', t0)).map((e) => e.state);
    const cmds = (await events('command', t0)).map((e) => e.command);
    metric('space.transport', tr.join(' → '));
    check(tr[0] === 'count-in' && tr.includes('playing') && tr.indexOf('playing') > 0, `transport after Space: ${JSON.stringify(tr)}`);
    check(JSON.stringify(cmds) === '["play-pause"]', `commands: ${JSON.stringify(cmds)}`);
    const clicks = await page.evaluate(() => window.__session.services.session.engine.log.clicks.length);
    metric('space.countInClicks', clicks);
    check(clicks === 4, `count-in clicks: ${clicks} (1 bar of 4/4)`);
    const st = await page.evaluate(() => window.__session.store.get('transport'));
    check(['count-in', 'playing'].includes(st.state), `store.transport.state ${st.state}`);
  });

  // ---- 3. position rate at 100 % and 80 % ----------------------------------------------------------
  await step('position advances 3 s ± 0.1 s in 3 s', async () => {
    await page.waitForFunction(() => {
      const e = window.__session.services.session.engine;
      return e.audibleTime() > e.planner.run.tStart + 0.1;
    }, null, { timeout: 5000, polling: 20 });
    const m = await measure(3000);
    metric('rate100.dx', Number(m.dx.toFixed(4)), 's');
    metric('rate100.dt', Number(m.dt.toFixed(4)), 's');
    metric('rate100.dtAudio', Number(m.dtAudio.toFixed(4)), 's');
    const expect = m.dt; // 3 s of wall time at rate 1
    check(Math.abs(m.dx - expect) <= 0.1 && Math.abs(m.dt - 3) < 0.25, `advanced ${m.dx.toFixed(3)} s in ${m.dt.toFixed(3)} s`);
    check(m.states.length === 1 && m.states[0] === 'playing', `states while measuring: ${m.states}`);
    const store = await page.evaluate(() => window.__session.store.get('transport'));
    check(Math.abs(store.x - m.x1) < 0.35, `store.transport.x ${store.x} vs audible ${m.x1}`);
    const secs = await events('section');
    metric('sectionEvents', secs.map((e) => `${e.index}:${e.sectionName}`).join(' '));
    const names = await page.evaluate(() => window.__session.services.session.grid.sections.map((x) => x.name));
    check(secs.length >= 1 && secs.every((e) => names[e.index] === e.sectionName), `section events: ${JSON.stringify(secs)}`);
    const cur = await page.evaluate(() => ({
      i: window.__session.services.session.engine.audibleState().section,
      n: document.querySelectorAll('#section-list wa-button[data-section]').length,
      accent: [...document.querySelectorAll('#section-list wa-button[data-section]')]
        .filter((b) => b.getAttribute('appearance') === 'accent' && b.getAttribute('variant') === 'brand').map((b) => Number(b.dataset.section)),
    }));
    cur.current = [];
    for (let k = 0; k < cur.n; k++) if (await innerAttr(page, `#section-${k}`, 'aria-current') === 'true') cur.current.push(k);
    check(JSON.stringify(cur.current) === JSON.stringify([cur.i]) && JSON.stringify(cur.accent) === JSON.stringify([cur.i]),
      `aria-current and the accent look on the sections strip: ${JSON.stringify(cur)}`);
  });

  await step('tempo 80 % → 0.8× ± 3 %', async () => {
    await setValue(page, '#tempo', 80);
    const ui = await page.evaluate(() => ({
      readout: document.getElementById('tempo-readout').textContent,
      valuetext: document.getElementById('tempo').shadowRoot?.querySelector('[role="slider"]')?.getAttribute('aria-valuetext') ?? null,
      engine: window.__session.services.session.engine.tempoPct,
      warning: document.getElementById('tempo-warning').hidden,
    }));
    metric('tempo80.readout', ui.readout);
    check(ui.engine === 80 && /^80% · 96 BPM$/.test(ui.readout) && ui.warning === true, `tempo UI: ${JSON.stringify(ui)}`);
    check(ui.valuetext === '80 percent, 96 BPM', `tempo slider's spoken value: ${JSON.stringify(ui)}`);
    await sleep(700); // the change lands at tC, then the output latency
    const m = await measure(3000);
    const ratio = m.dx / m.dt;
    metric('rate80.ratio', Number(ratio.toFixed(4)));
    metric('rate80.engineRate', m.rate);
    check(Math.abs(ratio / 0.8 - 1) <= 0.03, `ratio ${ratio.toFixed(4)} (dx ${m.dx.toFixed(3)} in ${m.dt.toFixed(3)} s)`);
    // The warning under 75 %.
    await setValue(page, '#tempo', 70);
    // The warning is in the slider's hint slot, which the kit's role=slider element names as its description.
    const warn = await page.evaluate(() => {
      const w = document.getElementById('tempo-warning');
      const inner = document.getElementById('tempo').shadowRoot?.querySelector('[role="slider"]');
      return { hidden: w.hidden, text: w.textContent, slot: w.assignedSlot?.name ?? null, desc: inner?.getAttribute('aria-describedby') ?? null };
    });
    check(!warn.hidden && warn.text.length > 0 && warn.slot === 'hint' && warn.desc === 'hint', `tempo warning: ${JSON.stringify(warn)}`);
    await setValue(page, '#tempo', 100);
  });

  // ---- 4. mute drums --------------------------------------------------------------------------------
  await step('muting drums drops its meter below −50 dBFS within 200 ms', async () => {
    const r = await page.evaluate(async () => {
      const e = window.__session.services.session.engine;
      // Drums must be sounding first, in the engine and on the <meter> (which starts at its −60 floor).
      const meter = document.getElementById('mix-level-drums');
      let before = -Infinity;
      let meterBefore = -Infinity;
      const tEnd = performance.now() + 1500;
      while (performance.now() < tEnd && (before < -30 || meterBefore < -40)) {
        before = Math.max(before, e.mixer.levels().drums);
        meterBefore = Math.max(meterBefore, meter.value);
        await new Promise((res) => setTimeout(res, 10));
      }
      const box = document.getElementById('mix-mute-drums');
      const t0 = performance.now();
      // wa-checkbox.click() simulates a user click (input and change fire as from the inner input).
      box.click();
      let tLevel = null;
      let tMeter = null;
      while (performance.now() - t0 < 1000 && (tLevel === null || tMeter === null)) {
        const now = performance.now();
        if (tLevel === null && e.mixer.levels().drums < -50) tLevel = now - t0;
        if (tMeter === null && meter.value < -50) tMeter = now - t0;
        await new Promise((res) => requestAnimationFrame(res));
      }
      // Stays down.
      let maxAfter = -Infinity;
      for (let i = 0; i < 20; i++) {
        maxAfter = Math.max(maxAfter, e.mixer.levels().drums);
        await new Promise((res) => setTimeout(res, 15));
      }
      return { before, meterBefore, tLevel, tMeter, maxAfter, mix: window.__session.store.get('mix').drums, checked: box.checked };
    });
    metric('muteDrums.levelBefore', Number(r.before.toFixed(1)), 'dBFS');
    metric('muteDrums.levelMs', r.tLevel === null ? null : Number(r.tLevel.toFixed(1)), 'ms');
    metric('muteDrums.meterMs', r.tMeter === null ? null : Number(r.tMeter.toFixed(1)), 'ms');
    metric('muteDrums.meterBefore', Number(r.meterBefore.toFixed(1)), 'dBFS');
    check(r.before > -30, `drums not audible before muting: ${r.before} dBFS`);
    check(r.meterBefore > -40, `the drums meter did not show the drums before muting: ${r.meterBefore}`);
    check(r.tLevel !== null && r.tLevel <= 200, `level below −50 after ${r.tLevel} ms`);
    check(r.tMeter !== null && r.tMeter <= 200, `meter below −50 after ${r.tMeter} ms`);
    check(r.maxAfter < -50, `drums level after muting: ${r.maxAfter}`);
    check(r.checked && r.mix?.mute === true, `mute state: ${JSON.stringify(r)}`);
    await setChecked(page, '#mix-mute-drums', false);
    const back = await page.evaluate(() => window.__session.store.get('mix').drums.mute);
    check(back === false, 'drums still muted after unmuting');
  });

  // ---- 5. loop on section 2 -------------------------------------------------------------------------
  await step('loop on section 2 wraps', async () => {
    const sec = await page.evaluate(() => {
      const g = window.__session.services.session.grid;
      const i = Math.min(2, g.nSections - 1);
      const s = g.section(i);
      return { i, name: s.name, x0: g.barStart(s.startBar), x1: g.barStart(Math.min(s.endBar, g.nBars)) };
    });
    metric('loop.section', `${sec.i} ${sec.name} [${sec.x0.toFixed(2)}, ${sec.x1.toFixed(2)})`);
    check(JSON.stringify((await page.evaluate(() => [...document.querySelectorAll('#loop-from wa-option')].map((o) => o.textContent))))
      === JSON.stringify(await page.evaluate(() => window.__session.services.session.grid.sections.map((x) => x.name))), 'loop options are not the section names');
    await setValue(page, '#loop-from', String(sec.i));
    // The one pick through the real listbox (setValue is the fast path everywhere else).
    await chooseOption(page, '#loop-to', String(sec.i));
    await setChecked(page, '#loop', true);
    const loopState = await page.evaluate(() => ({ store: window.__session.store.get('loop'), planner: window.__session.services.session.engine.planner.loop }));
    check(loopState.store.enabled && loopState.store.fromSection === sec.i && loopState.store.toSection === sec.i, `store.loop: ${JSON.stringify(loopState.store)}`);
    check(loopState.planner && Math.abs(loopState.planner.fromX - sec.x0) < 1e-6 && Math.abs(loopState.planner.toX - sec.x1) < 1e-6, `planner loop: ${JSON.stringify(loopState.planner)}`);
    const r = await page.evaluate(async ({ x0, x1 }) => {
      const e = window.__session.services.session.engine;
      const xs = [];
      let entered = false;
      let wraps = 0;
      let outside = 0;
      let prev = null;
      const limit = performance.now() + (x1 - x0) * 1000 + 8000;
      while (performance.now() < limit && wraps < 1) {
        const { x } = e.audibleState();
        if (!entered && x >= x0 - 0.05 && x < x1) entered = true;
        if (entered) {
          xs.push(Number(x.toFixed(3)));
          if (x < x0 - 0.05 || x > x1 + 0.05) outside += 1;
          if (prev !== null && prev - x > 1) wraps += 1;
          prev = x;
        }
        await new Promise((res) => setTimeout(res, 30));
      }
      // One more short look after the wrap.
      for (let i = 0; i < 20; i++) {
        const { x } = e.audibleState();
        if (x < x0 - 0.05 || x > x1 + 0.05) outside += 1;
        await new Promise((res) => setTimeout(res, 30));
      }
      const afterWrap = e.audibleState().x;
      return { entered, wraps, outside, afterWrap, maxX: Math.max(...xs), minX: Math.min(...xs), n: xs.length };
    }, sec);
    metric('loop.wraps', r.wraps);
    metric('loop.range', `${r.minX}–${r.maxX} s (${r.n} samples)`);
    check(r.entered && r.wraps >= 1, `loop did not wrap: ${JSON.stringify(r)}`);
    check(r.outside === 0, `position left the loop ${r.outside} times: ${JSON.stringify(r)}`);
    check(r.afterWrap >= sec.x0 - 0.05 && r.afterWrap < sec.x0 + 1.5, `after the wrap x = ${r.afterWrap}`);
    await setChecked(page, '#loop', false);
    const off = await page.evaluate(() => ({ store: window.__session.store.get('loop').enabled, planner: window.__session.services.session.engine.planner.loop }));
    check(off.store === false && off.planner === null, `loop off: ${JSON.stringify(off)}`);
    await shot('02-playing-loop');
  });

  // ---- 6. mouse-clicked Play, then Space ------------------------------------------------------------
  await step('mouse-clicked Play then Space pauses once', async () => {
    await pauseNow();
    await page.click('#play-pause');
    await waitState('playing', 10000);
    await page.evaluate(() => {
      window.__btnClicks = 0;
      document.getElementById('play-pause').addEventListener('click', () => { window.__btnClicks += 1; });
    });
    const focused = await page.evaluate(() => document.activeElement?.id);
    const t0 = await now();
    await page.keyboard.press('Space');
    await sleep(1200);
    const tr = (await events('transport', t0)).map((e) => e.state);
    const cmds = await events('command', t0);
    const clicks = await page.evaluate(() => window.__btnClicks);
    const st = await state();
    metric('clickSpace.transport', tr.join(' → '));
    check(focused === 'play-pause', `focus after the click: ${focused}`);
    check(JSON.stringify(tr) === '["paused"]', `transport after Space: ${JSON.stringify(tr)}`);
    check(cmds.length === 0 && clicks === 1, `commands ${cmds.length}, button clicks ${clicks}`);
    check(st.engine === 'paused' && st.store.state === 'paused', `state: ${JSON.stringify(st)}`);
    const label = await page.textContent('#play-pause');
    check(label === 'Play', `button text while paused: ${label}`);
  });

  // ---- 7. EV.CUE start-stop ---------------------------------------------------------------------------
  await step('EV.CUE start-stop toggles exactly once', async () => {
    const emitCue = () => page.evaluate(async () => {
      const { emit, EV } = await import('/js/contracts/events.js');
      emit(window.__session.bus, EV.CUE, { cue: 'start-stop', phase: 'tap', time: performance.now(), source: 'test' });
    });
    let t0 = await now();
    await emitCue();
    await waitState('playing', 10000);
    await sleep(800);
    let tr = (await events('transport', t0)).map((e) => e.state);
    metric('cue.start', tr.join(' → '));
    check(JSON.stringify(tr) === '["count-in","playing"]', `transport after start-stop (paused): ${JSON.stringify(tr)}`);
    check(await page.textContent('#play-pause') === 'Pause', 'button text while playing');
    t0 = await now();
    await emitCue();
    await sleep(800);
    tr = (await events('transport', t0)).map((e) => e.state);
    metric('cue.stop', tr.join(' → '));
    check(JSON.stringify(tr) === '["paused"]', `transport after start-stop (playing): ${JSON.stringify(tr)}`);
  });

  // ---- 8. To start ------------------------------------------------------------------------------------
  await step('"To start" resets to 0', async () => {
    const before = await state();
    check(before.engine === 'paused' && before.x > 1, `before: ${JSON.stringify(before)}`);
    await page.click('#to-start');
    await page.waitForFunction(() => window.__session.store.get('transport').x === 0, null, { timeout: 3000 });
    const r = await page.evaluate(() => ({
      x: window.__session.services.session.engine.audibleState().x,
      resumeX: window.__session.services.session.engine.planner.resumeX,
      pos: Number(document.getElementById('position').value),
      readout: document.getElementById('position-readout').textContent,
    }));
    metric('toStart.paused', JSON.stringify(r));
    check(r.x === 0 && r.resumeX === 0, `paused to start: ${JSON.stringify(r)}`);
    await page.waitForFunction(() => Number(document.getElementById('position').value) === 0, null, { timeout: 2000 }).catch(() => {});
    const pos = await page.evaluate(() => ({ v: Number(document.getElementById('position').value), text: document.getElementById('position-readout').textContent }));
    // The readout ends with the chord at 0 when there is one (its spoken copy follows in the text).
    check(pos.v === 0 && /^(Bar 1\.1|Pickup\.\d) · 0:00\.0 of 0:30( · .+)?$/.test(pos.text), `scrubber/readout after To start: ${JSON.stringify(pos)}`);
    // While playing: a seek back to 0.
    await playAndWait(2);
    const t0 = await now();
    await page.click('#to-start');
    await page.waitForFunction(() => window.__session.services.session.engine.audibleState().x < 1, null, { timeout: 3000, polling: 20 });
    const ms = (await now()) - t0;
    metric('toStart.playingMs', Math.round(ms), 'ms');
    const st = await state();
    check(st.engine === 'playing' && st.x < 1.5, `playing to start: ${JSON.stringify(st)}`);
    await pauseNow();
  });

  // ---- 9. count-in override -------------------------------------------------------------------------
  await step('per-song count-in override wins over the Settings default', async () => {
    await page.evaluate(() => window.__session.settings.set('countInBars', 2));
    await sleep(50);
    let r = await page.evaluate(() => ({ store: window.__session.store.get('countIn'), ui: document.getElementById('count-in-bars').value }));
    check(r.store.enabled === true && r.store.bars === 2 && r.ui === '2', `default only: ${JSON.stringify(r)}`);
    await setValue(page, '#count-in-bars', '1');
    await sleep(50);
    r = await page.evaluate(() => ({ store: window.__session.store.get('countIn'), settings: window.__session.settings.get('countInBars') }));
    check(r.store.enabled === true && r.store.bars === 1 && r.settings === 2, `override: ${JSON.stringify(r)}`);
    await page.evaluate(() => window.__session.services.session.flush());
    const m = await manifest(ids.short);
    check(m.user.countIn?.enabled === true && m.user.countIn?.bars === 1, `manifest.user.countIn: ${JSON.stringify(m.user.countIn)}`);
    // The Settings default changing again does not touch the override.
    await page.evaluate(() => window.__session.settings.set('countInBars', 1));
    await page.evaluate(() => window.__session.settings.set('countInBars', 2));
    await sleep(50);
    r = await page.evaluate(() => ({ store: window.__session.store.get('countIn') }));
    check(r.store.bars === 1, `override after a default change: ${JSON.stringify(r)}`);
    metric('countIn.effective', JSON.stringify(r.store));
    // One bar of 4/4 → 4 clicks.
    const c0 = await page.evaluate(() => window.__session.services.session.engine.log.clicks.length);
    await page.evaluate(() => window.__session.services.session.play());
    await waitState('playing', 10000);
    const c1 = await page.evaluate(() => window.__session.services.session.engine.log.clicks.length);
    check(c1 - c0 === 4, `count-in clicks with the override: ${c1 - c0}`);
    await pauseNow();
    // `C` toggles the song's count-in: no count-in, no clicks.
    await blurBody();
    await page.keyboard.press('KeyC');
    await sleep(50);
    r = await page.evaluate(() => ({ store: window.__session.store.get('countIn'), ui: document.getElementById('count-in').checked }));
    check(r.store.enabled === false && r.ui === false, `after C: ${JSON.stringify(r)}`);
    const t0 = await now();
    const c2 = await page.evaluate(() => window.__session.services.session.engine.log.clicks.length);
    await page.evaluate(() => window.__session.services.session.play());
    await waitState('playing', 5000);
    const tr = (await events('transport', t0)).map((e) => e.state);
    const c3 = await page.evaluate(() => window.__session.services.session.engine.log.clicks.length);
    check(tr[0] === 'playing' && c3 === c2, `play without count-in: ${JSON.stringify(tr)}, clicks +${c3 - c2}`);
    await pauseNow();
    await setChecked(page, '#count-in', true);
    r = await page.evaluate(() => ({ store: window.__session.store.get('countIn') }));
    check(r.store.enabled === true && r.store.bars === 1, `switch back on: ${JSON.stringify(r)}`);
  });

  // ---- 9b. keyboard commands, transport cues, scrubber and section seeks ----------------------------------
  await step('keyboard commands, tap-tempo and count-in cues, scrubber and section buttons', async () => {
    const tempo = () => page.evaluate(() => window.__session.services.session.engine.tempoPct);
    await page.evaluate(() => window.__session.services.session.setTempo(100));
    await blurBody();
    await page.keyboard.press('BracketRight');
    check(await tempo() === 101, `] → ${await tempo()}`);
    await page.keyboard.press('Shift+BracketLeft');
    check(await tempo() === 96, `Shift+[ → ${await tempo()}`);
    // Tap tempo while paused: three taps 600 ms apart at 120 BPM → 83 %.
    // `time` is the tap's performance.now() time (CueEvent.time); the taps are exactly 600 ms apart.
    const base = await now();
    const cue = (name, offset) => page.evaluate(async ([c, t]) => {
      const { emit, EV } = await import('/js/contracts/events.js');
      emit(window.__session.bus, EV.CUE, { cue: c, phase: 'tap', time: t, source: 'test' });
    }, [name, base + offset]);
    await cue('tap-tempo', 0);
    await cue('tap-tempo', 600);
    await cue('tap-tempo', 1200);
    const tapped = await tempo();
    metric('tapTempo.600ms', tapped, '%');
    check(tapped === 83, `tap tempo 600 ms at 120 BPM → ${tapped}%`);
    // Ignored in Follow mode.
    await page.evaluate(() => { const f = window.__session.services.follow; if (f?.setTestEnabled) f.setTestEnabled(true); else window.__session.store.set('follow', { ...window.__session.store.get('follow'), enabled: true }); }); // Follow mode's test hook when present
    await cue('tap-tempo', 5000);
    await cue('tap-tempo', 5500);
    await cue('tap-tempo', 6000);
    check(await tempo() === 83, `tap tempo in Follow mode changed the tempo to ${await tempo()}`);
    await page.evaluate(() => { const f = window.__session.services.follow; if (f?.setTestEnabled) f.setTestEnabled(false); else window.__session.store.set('follow', { ...window.__session.store.get('follow'), enabled: false }); });
    await setValue(page, '#tempo', 100);
    // The count-in cue toggles the song's count-in.
    const before = await page.evaluate(() => window.__session.store.get('countIn').enabled);
    await cue('count-in', 0);
    const afterCue = await page.evaluate(() => window.__session.store.get('countIn').enabled);
    await cue('count-in', 0);
    const back = await page.evaluate(() => window.__session.store.get('countIn').enabled);
    check(afterCue === !before && back === before, `count-in cue: ${before} → ${afterCue} → ${back}`);
    // The scrubber and the section buttons move the position while paused.
    await setValue(page, '#position', 10);
    await sleep(50);
    let x = (await state()).x;
    check(Math.abs(x - 10) < 0.01, `scrubber to 10 s → x ${x}`);
    // The arrow keys on it go bar by bar, also while the song plays; the keys of the kit's slider that jump stay.
    const barAt = (i) => page.evaluate((n) => window.__session.services.session.grid.barStart(n), i);
    const bar = await page.evaluate(() => window.__session.services.session.grid.barAt(10).bar);
    await page.focus('#position [role="slider"]');
    for (const [key, want] of [['ArrowRight', bar + 1], ['ArrowUp', bar + 2], ['ArrowLeft', bar + 1], ['ArrowDown', bar]]) {
      await page.keyboard.press(key);
      await sleep(50);
      x = (await state()).x;
      check(Math.abs(x - await barAt(want)) < 0.01, `${key} on the scrubber → x ${x}, bar ${want + 1} starts at ${await barAt(want)}`);
    }
    await page.keyboard.press('Home');
    await sleep(50);
    check((await state()).x === 0, `Home on the scrubber → x ${(await state()).x}`);
    await playAndWait(0.2);
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
    // At the next beat that can still be reached; the song alone needs 6 s to get there.
    await page.waitForFunction((to) => window.__session.services.session.position().x > to, await barAt(3), { timeout: 2000 }).catch(() => {});
    x = (await state()).x;
    await pauseNow();
    check(x > await barAt(3) && x < await barAt(4), `three times ArrowRight while playing in the first bar → x ${x}, bar 4 starts at ${await barAt(3)}`);
    const sec = await page.evaluate(() => window.__session.services.session.grid.sections.map((q) => q.start));
    await page.click(`#section-${sec.length - 1}`);
    await sleep(50);
    x = (await state()).x;
    check(Math.abs(x - sec[sec.length - 1]) < 0.01, `last section button → x ${x} (section start ${sec[sec.length - 1]})`);
    // L loops the section being heard, L again switches it off.
    await blurBody();
    await page.keyboard.press('KeyL');
    await sleep(50);
    const l1 = await page.evaluate(() => ({ loop: window.__session.store.get('loop'), planner: window.__session.services.session.engine.planner.loop }));
    check(l1.loop.enabled && l1.loop.fromSection === sec.length - 1 && l1.loop.toSection === sec.length - 1 && l1.planner, `L: ${JSON.stringify(l1)}`);
    await page.keyboard.press('KeyL');
    await sleep(50);
    const l2 = await page.evaluate(() => ({ loop: window.__session.store.get('loop').enabled, planner: window.__session.services.session.engine.planner.loop }));
    check(!l2.loop && l2.planner === null, `L again: ${JSON.stringify(l2)}`);
    await page.click('#to-start');
    // Debug overlay.
    await page.evaluate(() => window.__session.settings.set('debugOverlay', true));
    await page.waitForFunction(() => /state \w+/.test(document.getElementById('debug-overlay').textContent), null, { timeout: 3000 });
    const dbg = await page.evaluate(() => ({ hidden: document.getElementById('debug-overlay').hidden, text: document.getElementById('debug-overlay').textContent }));
    metric('debugOverlay', dbg.text);
    check(!dbg.hidden && /latency \d+ ms/.test(dbg.text) && /clips \d+\/64/.test(dbg.text), `debug overlay: ${JSON.stringify(dbg)}`);
    await page.evaluate(() => window.__session.settings.set('debugOverlay', false));
    check(await page.evaluate(() => document.getElementById('debug-overlay').hidden), 'debug overlay still shown');
  });

  await step('guide: M toggles it; force-muted while following without headphones', async () => {
    const g = () => page.evaluate(() => {
      const box = document.getElementById('mix-mute-guitar');
      const hint = document.getElementById('mix-guide-hint');
      const note = document.querySelector('wa-tooltip[for="mix-part-mark"]')?.textContent ?? '';
      const desc = box.shadowRoot?.querySelector('input')?.getAttribute('aria-description') ?? null;
      return {
        user: window.__session.store.get('mix').guitar.mute, engine: window.__session.services.session.engine.mixer.getStem('guitar').mute,
        checked: box.checked, disabled: box.disabled, hint: hint.hidden ? null : hint.textContent,
        // The guide hint, then the part note, as one description on the inner input.
        description: desc === null ? null : desc === [hint.textContent, note].filter(Boolean).join(' ') ? 'hint+note' : desc === note ? 'note' : desc,
      };
    });
    // store.follow has one writer: with its service installed, use its test hook; otherwise write the path.
    const setFollow = (on) => page.evaluate((v) => {
      const f = window.__session.services.follow;
      if (f?.setTestEnabled) f.setTestEnabled(v);
      else window.__session.store.set('follow', { ...window.__session.store.get('follow'), enabled: v });
    }, on);
    await blurBody();
    await page.keyboard.press('KeyM');
    await sleep(50);
    let r = await g();
    check(r.user === false && r.engine === false && !r.checked && !r.disabled, `M unmutes the guide: ${JSON.stringify(r)}`);
    await setFollow(true);
    await sleep(50);
    r = await g();
    metric('guide.forced', JSON.stringify(r));
    check(r.user === false && r.engine === true && r.checked && r.disabled && r.hint === 'Muted while following without headphones' && r.description === 'hint+note',
      `forced while following: ${JSON.stringify(r)}`);
    await page.keyboard.press('KeyM');
    await sleep(50);
    r = await g();
    check(r.engine === true && r.user === false, `M while forced: ${JSON.stringify(r)}`);
    await page.evaluate(() => window.__session.settings.set('headphones', true));
    await sleep(50);
    r = await g();
    check(r.engine === false && !r.checked && !r.disabled && r.hint === null, `with headphones: ${JSON.stringify(r)}`);
    await page.evaluate(() => window.__session.settings.set('headphones', false));
    await setFollow(false);
    await sleep(50);
    r = await g();
    check(r.engine === false && !r.disabled, `follow off: ${JSON.stringify(r)}`);
    // Reopened while forced, then Follow off with no other follow write in between: the guide comes back
    // (the engine must not keep the guitar muted).
    await setFollow(true);
    await page.evaluate(async () => { const s = window.__session.services.session; await s.open(s.songId); });
    await sleep(50);
    r = await g();
    check(r.engine === true && r.user === false && r.checked, `reopened while forced: ${JSON.stringify(r)}`);
    await setFollow(false);
    await sleep(50);
    r = await g();
    check(r.engine === false && r.user === false && !r.checked && !r.disabled, `follow off after a reopen while forced: ${JSON.stringify(r)}`);
    await page.keyboard.press('KeyM');
    await sleep(50);
    r = await g();
    check(r.user === true && r.engine === true && r.checked, `M mutes again: ${JSON.stringify(r)}`);
  });

  // ---- 10. grid tools ×2 / ÷2 -------------------------------------------------------------------------
  await step('grid tools ×2 doubles the beats and re-renders sections; ÷2 restores', async () => {
    await toggleDetails(page, '#grid-tools', true);
    const before = await page.evaluate(() => {
      const s = window.__session.services.session;
      document.querySelectorAll('#section-list li').forEach((li) => { li.__old = true; });
      return {
        beats: s.grid.nBeats, bars: s.grid.nBars, tips: s.grid.sections.map((q) => [q.startBar, q.endBar]),
        double: document.querySelector('#grid-tools wa-button[data-grid="double"]').disabled,
      };
    });
    check(!before.double, '×2 disabled before regrid');
    const t0 = await now();
    await page.click('#grid-tools wa-button[data-grid="double"]');
    await page.waitForFunction((n) => {
      const s = window.__session.services.session;
      return !s.regridding && s.loaded && s.grid && s.grid.nBeats !== n;
    }, before.beats, { timeout: 60000, polling: 50 });
    const regridMs = (await now()) - t0;
    const after = await page.evaluate(() => {
      const s = window.__session.services.session;
      return {
        beats: s.grid.nBeats, bars: s.grid.nBars, old: [...document.querySelectorAll('#section-list li')].filter((li) => li.__old).length,
        items: document.querySelectorAll('#section-list li').length, names: [...document.querySelectorAll('#section-list wa-button[data-section]')].map((b) => b.textContent),
        tips: s.grid.sections.map((q) => [q.startBar, q.endBar]),
        double: document.querySelector('#grid-tools wa-button[data-grid="double"]').disabled,
        user: s.manifest.user,
      };
    });
    const statuses = await page.evaluate((t) => window.__status.filter((e) => e.t >= t).map((e) => e.text), t0);
    metric('regrid.ms', Math.round(regridMs), 'ms');
    metric('regrid.beats', `${before.beats} → ${after.beats}`);
    metric('regrid.bars', `${before.bars} → ${after.bars}`);
    check(after.beats === 2 * before.beats - 1, `beats ${before.beats} → ${after.beats} (expected ${2 * before.beats - 1})`);
    check(after.user.tempoScale === 2, `manifest.user.tempoScale ${after.user.tempoScale}`);
    check(after.old === 0 && after.items > 0, `sections not re-rendered: ${after.old} old of ${after.items}`);
    check(JSON.stringify(after.tips) !== JSON.stringify(before.tips), `section bar ranges unchanged: ${JSON.stringify(after.tips)}`);
    // The new buttons describe the new bar ranges.
    const [b0, e0] = after.tips[0];
    const desc0 = await innerAttr(page, '#section-0', 'aria-description');
    check(desc0 === (e0 - b0 > 1 ? `Bars ${b0 + 1}–${e0}` : `Bar ${b0 + 1}`), `section 0 description after ×2: ${desc0} for ${JSON.stringify(after.tips[0])}`);
    check(after.double === true, '×2 still enabled at tempoScale 2');
    check(statuses.includes('Updating the beat grid…'), `status during the regrid: ${JSON.stringify(statuses)}`);
    await page.click('#grid-tools wa-button[data-grid="half"]');
    await page.waitForFunction((n) => {
      const s = window.__session.services.session;
      return !s.regridding && s.loaded && s.grid && s.grid.nBeats === n;
    }, before.beats, { timeout: 60000, polling: 50 });
    const back = await page.evaluate(() => ({ beats: window.__session.services.session.grid.nBeats, scale: window.__session.services.session.manifest.user.tempoScale }));
    check(back.beats === before.beats && back.scale === 1, `÷2: ${JSON.stringify(back)}`);
    await toggleDetails(page, '#grid-tools', false);
  });

  // ---- 11. repair on open ---------------------------------------------------------------------------
  await step('repair on open: stageB failed → "Finishing analysis…" → done', async () => {
    const head = await page.evaluate(async () => (await fetch('/js/analysis/stage-b.js', { method: 'HEAD', cache: 'no-store' })).status);
    metric('repair.stageBHead', head);
    check(head === 200, `HEAD stage-b.js → ${head}`);
    await page.evaluate(async (id) => {
      const { readJson, writeJson } = await import('/js/storage/opfs.js');
      await window.__session.services.session.flush();
      await window.__session.services.songs.patch(id, { analysis: { stageB: 'failed' } });
      const p = ['songs', id, 'analysis', 'a1', 'analysis.json'];
      const a = await readJson(p);
      a.stageB = 'failed';
      // As before stage B ever ran: no chords and no key (the lane and the key must be absent, then appear).
      a.chords = null;
      a.key = null;
      await writeJson(p, a);
    }, ids.short);
    const t0 = await now();
    // A tempo change still inside the write debounce survives the reopen.
    await page.evaluate((id) => {
      const s = window.__session.services.session;
      s.setTempo(97);
      return s.open(id);
    }, ids.short);
    const reopenTempo = await page.evaluate(() => window.__session.services.session.engine.tempoPct);
    check(reopenTempo === 97, `tempo after an immediate reopen: ${reopenTempo}`);
    // No chords and no key until the repair has run stage B (checked while "Finishing analysis…" shows).
    const noChords = await chordProbe(5);
    const noChordsStatus = await page.evaluate(() => document.getElementById('play-status').textContent);
    metric('chords.beforeStageB', { status: noChordsStatus, named: noChords.named, key: noChords.key, title: noChords.titleShown, readout: noChords.readoutShown, hover: noChords.hover });
    check(noChordsStatus === 'Finishing analysis…', `chords probe after the repair: "${noChordsStatus}"`);
    checkChords(noChords, 'before stage B', { present: false });
    // Playback continues while the repair runs.
    const during = await page.evaluate(async () => {
      const s = window.__session.services.session;
      const statusNow = document.getElementById('play-status').textContent;
      // The repair's job card hides the stages it skips (`li.hidden` on a class-less li; a layout class would beat it).
      const skipped = [...document.querySelectorAll('#import-jobs li[data-stage][data-state="skipped"]')]
        .map((li) => ({ stage: li.dataset.stage, hidden: li.hidden, display: getComputedStyle(li).display }));
      await s.play({ countIn: false });
      const e = s.engine;
      await new Promise((r) => setTimeout(r, 600));
      const a = e.audibleState().x;
      await new Promise((r) => setTimeout(r, 500));
      const b = e.audibleState().x;
      return { statusNow, stillRepairing: s.busy, dx: b - a, state: e.state, skipped };
    });
    metric('repair.during', JSON.stringify(during));
    check(during.skipped.length > 0 && during.skipped.every((x) => x.hidden && x.display === 'none'),
      `the repair card's skipped stages: ${JSON.stringify(during.skipped)}`);
    check(during.statusNow === 'Finishing analysis…', `#play-status right after open: "${during.statusNow}"`);
    check(during.state === 'playing' && during.dx > 0.3, `playback during the repair: ${JSON.stringify(during)}`);
    await page.waitForFunction(() => window.__session.store.get('song')?.stageB === 'done' && !window.__session.services.session.busy, null, { timeout: 120000, polling: 100 });
    const ms = (await now()) - t0;
    const statuses = await page.evaluate((t) => window.__status.filter((e) => e.t >= t).map((e) => e.text), t0);
    const a = await analysisFile(ids.short);
    const m = await manifest(ids.short);
    const st = await page.evaluate(() => ({ status: document.getElementById('play-status').textContent, engine: window.__session.services.session.engine.state }));
    metric('repair.ms', Math.round(ms), 'ms');
    metric('repair.statuses', statuses.join(' | '));
    check(statuses.includes('Finishing analysis…'), `statuses: ${JSON.stringify(statuses)}`);
    check(a.stageB === 'done' && m.analysis.stageB === 'done', `after repair: analysis ${a.stageB}, manifest ${m.analysis.stageB}`);
    check(st.status === '', `status after the repair: "${st.status}"`);
    check(st.engine === 'playing', `playback stopped by the repair: ${st.engine}`);
    await pauseNow();
    // The lane and the key appear when stage B has finished.
    await sleep(150);
    const after = await chordProbe();
    metric('chords.afterStageB', { key: after.key, named: after.named, title: after.titleShown, readout: after.readoutShown, valuetext: after.valuetext, hover: after.hover });
    checkChords(after, 'after stage B');
  });

  // ---- 11b. stored grid edits the analysis lacks are applied on open (§4.7) ----------------------------
  // A downbeat shift written to `short`'s manifest alone stands for a page that closed during a regrid: opening the
  // song runs an/regrid from the cached logits in the background (grid, sections, stage B, follower reference) and
  // never touches the stems; the next open does nothing.
  await step('stored grid edits that never reached the analysis are applied on open (an/regrid; stems untouched)', async () => {
    const before = await page.evaluate(async (id) => {
      const S = window.__session;
      await S.services.session.flush();
      const shift = (await S.services.songs.get(id)).user.downbeatShift;
      const m = await S.services.songs.patch(id, { user: { downbeatShift: shift + 1 } });
      const stems = {};
      let d = await navigator.storage.getDirectory();
      for (const x of ['session', 'v1', 'songs', id, 'stems', m.separation.modelId]) d = await d.getDirectoryHandle(x);
      for await (const [name, h] of d.entries()) if (name.endsWith('.s16')) { const f = await h.getFile(); stems[name] = [f.size, f.lastModified]; }
      window.__autoRegrid = { regrid: [], done: [] };
      S.services.session.addEventListener('regrid', (e) => window.__autoRegrid.regrid.push(e.detail));
      S.bus.addEventListener('import-done', (e) => window.__autoRegrid.done.push({ kind: e.detail.kind, songId: e.detail.songId }));
      return { shift, stems, separation: JSON.stringify(m.separation) };
    }, ids.short);
    const t0 = await now();
    await page.evaluate((id) => window.__session.services.session.open(id), ids.short);
    await page.waitForFunction(() => window.__autoRegrid.regrid.some((d) => d.auto && d.running === false), null, { timeout: 120000, polling: 100 });
    const ms = (await now()) - t0;
    const after = await page.evaluate(async (id) => {
      const { readJson } = await import('/js/storage/opfs.js');
      const S = window.__session;
      const a = await readJson(['songs', id, 'analysis', 'a1', 'analysis.json']);
      const m = await S.services.songs.get(id);
      const stems = {};
      let d = await navigator.storage.getDirectory();
      for (const x of ['session', 'v1', 'songs', id, 'stems', m.separation.modelId]) d = await d.getDirectoryHandle(x);
      for await (const [name, h] of d.entries()) if (name.endsWith('.s16')) { const f = await h.getFile(); stems[name] = [f.size, f.lastModified]; }
      return { shift: a.gridFlags.user.downbeatShift, stageB: a.stageB, sections: a.sections.length, separation: JSON.stringify(m.separation), stems, events: structuredClone(window.__autoRegrid), busy: S.services.session.busy, loaded: S.services.session.loaded };
    }, ids.short);
    const statuses = await page.evaluate((t) => window.__status.filter((e) => e.t >= t).map((e) => e.text), t0);
    metric('autoRegrid.ms', Math.round(ms), 'ms');
    metric('autoRegrid.events', JSON.stringify(after.events));
    check(after.shift === before.shift + 1 && after.stageB === 'done', `after the regrid: downbeat shift ${after.shift}, stage B ${after.stageB}`);
    check(after.events.done.length >= 1 && after.events.done.every((j) => j.kind === 'regrid' && j.songId === ids.short), `jobs: ${JSON.stringify(after.events.done)}`);
    check(after.separation === before.separation && JSON.stringify(after.stems) === JSON.stringify(before.stems), 'the stems and the separation record are untouched');
    check(statuses.includes('Updating the beat grid…'), `statuses: ${JSON.stringify(statuses)}`);
    check(after.loaded, 'the song is still open');
    // An analysis with the edits is not re-run again.
    await page.waitForFunction(() => !window.__session.services.session.busy, null, { timeout: 60000, polling: 100 });
    await page.evaluate(async (id) => {
      window.__autoRegrid = { regrid: [], done: [] };
      await window.__session.services.session.open(id);
      await new Promise((r) => setTimeout(r, 1500));
    }, ids.short);
    const again = await page.evaluate(() => structuredClone(window.__autoRegrid));
    check(again.regrid.length === 0 && again.done.length === 0, `second open: ${JSON.stringify(again)}`);
    // While the song plays, the regrid waits for a pause before it loads the new grid (loading stops the
    // engine): the music never stops for it.
    await page.evaluate(async ([id, shift]) => {
      const S = window.__session;
      await S.services.session.flush();
      await S.services.songs.patch(id, { user: { downbeatShift: shift } });
      window.__autoRegrid = { regrid: [], done: [] };
      await S.services.session.open(id);
      await S.services.session.play({ countIn: false });
    }, [ids.short, before.shift]);
    await page.waitForFunction(() => window.__autoRegrid.done.some((j) => j.kind === 'regrid'), null, { timeout: 120000, polling: 100 });
    await sleep(1000);
    const during = await page.evaluate(async () => {
      const e = window.__session.services.session.engine;
      const a = e.audibleState().x;
      await new Promise((r) => setTimeout(r, 800));
      return { state: e.state, dx: e.audibleState().x - a, status: document.getElementById('play-status').textContent, finished: window.__autoRegrid.regrid.some((d) => d.auto && d.running === false) };
    });
    metric('autoRegrid.whilePlaying', JSON.stringify(during));
    check(during.state === 'playing' && during.dx > 0.5 && !during.finished && /applies when you pause/.test(during.status), `while playing: ${JSON.stringify(during)}`);
    await pauseNow();
    await page.waitForFunction(() => window.__autoRegrid.regrid.some((d) => d.auto && d.running === false), null, { timeout: 30000, polling: 100 });
    const applied = await analysisFile(ids.short);
    const loaded = await page.evaluate(() => window.__session.services.session.loaded && !window.__session.services.session.busy);
    check(applied.gridFlags.user.downbeatShift === before.shift && loaded, `after the pause: downbeat shift ${applied.gridFlags.user.downbeatShift}, loaded ${loaded}`);
  });

  // ---- 12. tempoPct persists across a reload -----------------------------------------------------------
  await step('manifest.user.tempoPct persists across reload', async () => {
    await setValue(page, '#tempo', 80);
    // The session writes the manifest debounced (400 ms): wait until the file says 80.
    let saved = null;
    const tEnd = Date.now() + 5000;
    while (Date.now() < tEnd && saved !== 80) {
      saved = (await manifest(ids.short))?.user?.tempoPct ?? null;
      if (saved !== 80) await sleep(100);
    }
    check(saved === 80, `manifest.user.tempoPct before the reload: ${saved}`);
    await page.reload();
    await ready();
    await hook();
    const afterReload = await page.evaluate(() => ({ song: window.__session.store.get('song'), hash: location.hash }));
    check(afterReload.song === null, `a song is open right after the reload: ${JSON.stringify(afterReload)}`);
    await openFromLibrary('short');
    const r = await page.evaluate(() => ({
      tempo: document.getElementById('tempo').value, engine: window.__session.services.session.engine.tempoPct,
      store: window.__session.store.get('transport').tempoPct, readout: document.getElementById('tempo-readout').textContent,
    }));
    metric('reload.tempo', JSON.stringify(r));
    check(r.tempo === 80 && r.engine === 80 && r.store === 80, `after reload: ${JSON.stringify(r)}`);
    const m = await manifest(ids.short);
    check(m.user.tempoPct === 80 && m.user.countIn?.bars === 1, `manifest.user after reload: ${JSON.stringify(m.user)}`);
  });

  // ---- 13. a second song and back ---------------------------------------------------------------------
  await step('second song (waltz) and back again: both play', async () => {
    await selectView(page, 'library');
    const ms = await importSong('waltz');
    metric('import.waltz', Math.round(ms), 'ms');
    const tOpen = await now();
    await openFromLibrary('waltz');
    const opened = (await events('song-opened', tOpen)).map((e) => e.songId);
    const closed = (await events('song-closed', tOpen)).map((e) => e.songId);
    check(JSON.stringify(closed) === JSON.stringify([ids.short]) && JSON.stringify(opened) === JSON.stringify([ids.waltz]), `song events: closed ${JSON.stringify(closed)}, opened ${JSON.stringify(opened)}`);
    const w = await page.evaluate(() => {
      const s = window.__session.services.session;
      return {
        song: window.__session.store.get('song'), meter: s.grid.meter, sections: [...document.querySelectorAll('#section-list wa-button[data-section]')].map((b) => b.textContent),
        tempo: s.engine.tempoPct, mixerRows: document.querySelectorAll('#mixer-rows tr').length, first: document.querySelector('#mixer-rows tr')?.dataset.stem,
        title: document.getElementById('play-song-title').textContent,
      };
    });
    metric('waltz', JSON.stringify({ meter: w.meter, sections: w.sections, tempo: w.tempo }));
    await sleep(100);
    const wc = await chordProbe();
    metric('chords.waltz', { key: wc.key, named: wc.named, symbols: wc.symbols.join(' '), title: wc.titleShown });
    checkChords(wc, 'waltz');
    check(/ · 3\/4 · /.test(wc.titleShown ?? ''), `waltz header: "${wc.titleShown}"`);
    check(w.song.songId === ids.waltz && w.meter === 3 && w.sections.length >= 2 && w.tempo === 100, `waltz: ${JSON.stringify(w)}`);
    check(w.mixerRows === 6 && w.first === 'guitar', `waltz mixer: ${w.mixerRows} rows, first ${w.first}`);
    // No override for this song: the Settings default (2 bars since step 9) applies.
    const ci = await page.evaluate(() => window.__session.store.get('countIn'));
    check(ci.enabled === true && ci.bars === 2, `waltz effective count-in: ${JSON.stringify(ci)}`);
    const c0 = await page.evaluate(() => window.__session.services.session.engine.log.clicks.length);
    await playAndWait(0.2);
    const c1 = await page.evaluate(() => window.__session.services.session.engine.log.clicks.length);
    metric('waltz.countInClicks', c1 - c0);
    check(c1 - c0 === 3 * ci.bars, `waltz count-in clicks: ${c1 - c0} (${ci.bars} bars of 3/4)`);
    const mw = await measure(2000);
    metric('waltz.rate', Number((mw.dx / mw.dt).toFixed(4)));
    check(Math.abs(mw.dx / mw.dt - 1) <= 0.03, `waltz advanced ${mw.dx.toFixed(3)} s in ${mw.dt.toFixed(3)} s`);
    await shot('03-waltz');
    await pauseNow();
    await openFromLibrary('short');
    await playAndWait(0.2);
    const ms2 = await measure(2000);
    metric('shortAgain.rate', Number((ms2.dx / ms2.dt).toFixed(4)));
    check(Math.abs(ms2.dx / ms2.dt / 0.8 - 1) <= 0.03, `short again advanced ${ms2.dx.toFixed(3)} s in ${ms2.dt.toFixed(3)} s (tempo 80 %)`);
    const eng = await page.evaluate(() => {
      const e = window.__session.services.session.engine;
      return { nodes: e.bank.size, errors: e.processorErrors, song: window.__session.store.get('song').songId };
    });
    metric('engine', JSON.stringify(eng));
    check(eng.nodes === 6 && (eng.errors?.length ?? eng.errors ?? 0) === 0 && eng.song === ids.short, `engine: ${JSON.stringify(eng)}`);
    await pauseNow();
  });

  // ---- 14. the "your part" note per separation model --------------------------------------
  await step('mixer note per separation model: HTDemucs (imported short) and SCNet (seeded), light, dark, 390 px', async () => {
    const shot4 = async (name, { full = false } = {}) => {
      if (!SHOTS4) return;
      fs.mkdirSync(SHOTS4, { recursive: true });
      const file = path.join(SHOTS4, `${name}.png`);
      if (full) await page.screenshot({ path: file, fullPage: true }).catch(() => {});
      else await page.locator('#mixer-card').screenshot({ path: file }).catch(() => {});
    };
    const noteOf = () => page.evaluate(async () => {
      const { songPartNote } = await import('/js/ui/mixer-view.js');
      const song = window.__session.store.get('song');
      const el = document.querySelector('wa-tooltip[for="mix-part-mark"]');
      const box = document.getElementById(`mix-mute-${song.instrumentStem}`);
      const rows = [...document.querySelectorAll('#mixer-rows tr')].map((tr) => tr.dataset.stem);
      const card = document.getElementById('mixer-card').getBoundingClientRect();
      return {
        modelId: song.modelId, instrumentStem: song.instrumentStem, rows, text: el?.textContent ?? null,
        want: songPartNote(song, null, window.__session.services.session.analysis.intensity),
        inRow: Boolean(el?.closest(`tr[data-stem="${song.instrumentStem}"]`)),
        description: box?.shadowRoot?.querySelector('input')?.getAttribute('aria-description') ?? null,
        mark: el?.closest('tr')?.querySelector('wa-badge')?.textContent ?? null,
        scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth, cardW: Math.round(card.width),
      };
    });
    // The host theme is the wa-dark class on <html>; Session's onThemeChange redraws one frame after it changes.
    const darkBefore = await page.evaluate(() => document.documentElement.classList.contains('wa-dark'));
    const setTheme = async (scheme) => {
      await page.evaluate((dark) => document.documentElement.classList.toggle('wa-dark', dark), scheme === 'dark');
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    };
    // HTDemucs: the imported short, open now after step 13.
    await page.evaluate(() => { location.hash = '#session/play'; });
    for (const scheme of ['light', 'dark']) {
      await setTheme(scheme);
      await sleep(400); // a colour transition of the theme, if any, and the canvas's second colour read
      await shot4(`mixer-htdemucs-${scheme}`);
    }
    const ht = await noteOf();
    metric('partNote.htdemucsAgain', ht);
    check(ht.text === ht.want && ht.description === ht.want, `HTDemucs note: ${JSON.stringify(ht)}`);
    // SCNet: short's stems summed into the 4-stem set (guitar + keys → other), seeded as its own song.
    const id = await page.evaluate(async () => {
      const S = window.__session;
      const { decodeWav } = await import('/js/dsp/wav.js');
      const { encodeS16 } = await import('/js/storage/pcm-file.js');
      const { writeFile, writeJson } = await import('/js/storage/opfs.js');
      const { MODELS } = await import('/js/contracts/models.js');
      const hex = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('session-t4-scnet-short')))].map((b) => b.toString(16).padStart(2, '0')).join('');
      const songs = S.services.songs;
      const del = await songs.delete(hex);
      if (del?.ok === false) throw new Error(`delete: ${JSON.stringify(del)}`);
      const load = async (u) => decodeWav(await (await fetch(u)).arrayBuffer());
      const mixBytes = await (await fetch('/_testsongs/short/mix.wav')).arrayBuffer();
      const mix = decodeWav(mixBytes);
      const frames = mix.channels[0].length;
      const p = songs.paths(hex);
      await writeFile(p.mix, encodeS16(mix.channels));
      const st = {};
      for (const n of ['drums', 'bass', 'keys', 'vocals', 'guitar']) st[n] = (await load(`/_testsongs/short/stems/${n}.wav`)).channels;
      const other = st.keys.map((c, i) => { const o = new Float32Array(c.length); for (let k = 0; k < c.length; k++) o[k] = c[k] + st.guitar[i][k]; return o; });
      const MODEL = 'scnet4';
      const chans = { drums: st.drums, bass: st.bass, other, vocals: st.vocals };
      const stems = [];
      for (const name of ['drums', 'bass', 'other', 'vocals']) {
        await writeFile(p.stem(MODEL, name), encodeS16(chans[name]));
        stems.push({ name, file: `stems/${MODEL}/${name}.s16` });
      }
      const analysis = await (await fetch('/_testsongs/short/truth-analysis.json')).json();
      analysis.songId = hex;
      await writeJson(p.analysis, analysis);
      await songs.create({
        songId: hex, fileName: 'short-scnet.wav', fileSize: mixBytes.byteLength, fileType: 'audio/wav', frames, title: 'short (SCNet)',
        source: { sampleRate: 44100, channels: 2 },
        separation: { status: 'done', modelId: MODEL, modelSha256: MODELS[MODEL].sha256, backend: 'wasm', stems, segmentsDone: 1, segments: 1, seconds: 1, rtf: 0.01 },
        analysis: { status: 'done', stageB: 'pending' },
      });
      await S.services.importer.refreshLibrary?.();
      await S.services.session.open(hex);
      return hex;
    });
    await page.waitForFunction((songId) => {
      const s = window.__session.services.session;
      return s.loaded && window.__session.store.get('song')?.songId === songId && document.querySelector('wa-tooltip[for="mix-part-mark"]');
    }, id, { timeout: 60000 });
    await page.evaluate(() => { location.hash = '#session/play'; });
    const sc = await noteOf();
    metric('partNote.scnet', sc);
    check(sc.modelId === 'scnet4' && sc.instrumentStem === 'other' && sc.rows.length === 4 && sc.rows[0] === 'other' && sc.mark === 'your part', `SCNet mixer: ${JSON.stringify(sc)}`);
    check(sc.text === sc.want && /^SCNet makes only 4 stems, so “Other” is your guitar together with the keys and every other instrument except drums, bass and vocals/.test(sc.text ?? ''),
      `SCNet note: ${JSON.stringify(sc)}`);
    check(sc.inRow && sc.description === sc.want, `SCNet note link: ${JSON.stringify(sc)}`);
    // Snapshot strings below seen in Z3 (names from mixer-view.js).
    const ax = await page.locator('#stems').ariaSnapshot();
    metric('aria.mixerScnet', ax);
    check(ax.includes('checkbox "Mute Other"'), 'aria snapshot lacks checkbox "Mute Other"');
    // The row header is named "Other your part", without the note.
    check(ax.includes('rowheader "Other your part"') && !/rowheader "[^"]*SCNet makes/.test(ax), 'the instrument row header is named by the stem and the mark only');
    for (const scheme of ['light', 'dark']) {
      await setTheme(scheme);
      await sleep(400);
      await shot4(`mixer-scnet-${scheme}`);
    }
    // 390 px wide (a phone): the note wraps inside the card and the page does not scroll sideways.
    const vp = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(300);
    const narrowSc = await noteOf();
    await shot4('mixer-scnet-390-dark');
    await setTheme('light');
    await sleep(400);
    await shot4('mixer-scnet-390-light');
    await shot4('play-scnet-390-light', { full: true });
    metric('partNote.scnet390', { scrollW: narrowSc.scrollW, clientW: narrowSc.clientW, cardW: narrowSc.cardW });
    check(narrowSc.scrollW <= narrowSc.clientW + 1, `390 px: ${JSON.stringify(narrowSc)}`);
    // Back to short (HTDemucs) at 390 px for its narrow shot (through the session), then
    // the original size and scheme.
    await page.evaluate((songId) => window.__session.services.session.open(songId), ids.short);
    await page.waitForFunction((songId) => {
      const s = window.__session.services.session;
      return s.loaded && window.__session.store.get('song')?.songId === songId && document.querySelector('wa-tooltip[for="mix-part-mark"]');
    }, ids.short, { timeout: 60000 });
    await page.evaluate(() => { location.hash = '#session/play'; });
    await sleep(300);
    const narrowHt = await noteOf();
    await shot4('mixer-htdemucs-390-light');
    metric('partNote.htdemucs390', { scrollW: narrowHt.scrollW, clientW: narrowHt.clientW, cardW: narrowHt.cardW });
    check(narrowHt.text === narrowHt.want && narrowHt.scrollW <= narrowHt.clientW + 1, `390 px HTDemucs: ${JSON.stringify(narrowHt)}`);
    if (vp) await page.setViewportSize(vp);
    await page.evaluate((dark) => document.documentElement.classList.toggle('wa-dark', dark), darkBefore);
  });

  // ---- 15. the scrubber, the section colours and the Play layout -------------------------------------------------------
  await step('position slider stays valid while playing; seven timeline colours in both themes; Play layout', async () => {
    const shotZ3 = async (name, locator = null) => {
      if (!SHOTS_Z3) return;
      fs.mkdirSync(SHOTS_Z3, { recursive: true });
      const file = path.join(SHOTS_Z3, `z3-${name}.png`);
      if (locator) await locator.screenshot({ path: file }).catch(() => {});
      else await page.screenshot({ path: file, fullPage: true }).catch(() => {});
    };
    await page.evaluate(() => { location.hash = '#session/play'; });
    await page.setViewportSize({ width: 1280, height: 800 });

    // L row 6: #position is written every frame while playing; it must never turn invalid, and the writes must
    // not cost a long task (long animation frames are attributed to their scripts).
    await playAndWait(0.2);
    const pos = await page.evaluate(async () => {
      const el = document.getElementById('position');
      const long = [];
      const loaf = [];
      const obs = [
        new PerformanceObserver((l) => { for (const e of l.getEntries()) long.push(Math.round(e.duration)); }),
        new PerformanceObserver((l) => {
          for (const e of l.getEntries()) {
            if (e.blockingDuration > 0) loaf.push({ ms: Math.round(e.duration), blocking: Math.round(e.blockingDuration), scripts: e.scripts.map((s) => `${s.invoker} ${s.sourceURL.split('/').pop()}`) });
          }
        }),
      ];
      obs[0].observe({ type: 'longtask' });
      obs[1].observe({ type: 'long-animation-frame' });
      let frames = 0;
      let invalid = 0;
      let writes = 0;
      let last = el.value;
      const values = [];
      const t0 = performance.now();
      await new Promise((resolve) => {
        const tick = () => {
          frames++;
          if (!el.validity.valid || el.matches(':state(invalid)')) invalid++;
          if (el.value !== last) { writes++; last = el.value; if (values.length < 5) values.push(el.value); }
          if (performance.now() - t0 < 3000) requestAnimationFrame(tick);
          else resolve();
        };
        requestAnimationFrame(tick);
      });
      await new Promise((r) => setTimeout(r, 100)); // the observers' last entries
      for (const o of obs) o.disconnect();
      const fromSlider = loaf.filter((f) => f.scripts.some((s) => /slider|play-view/.test(s)));
      return { frames, invalid, writes, values, long, loaf, fromSlider, max: el.max, step: el.step };
    });
    await pauseNow();
    metric('position.playing', JSON.stringify(pos));
    check(pos.frames > 60 && pos.writes > 30, `position writes while playing: ${JSON.stringify(pos)}`);
    check(pos.invalid === 0, `#position turned invalid on ${pos.invalid} of ${pos.frames} frames`);
    check(pos.fromSlider.length === 0, `long animation frames from the slider or the Play view: ${JSON.stringify(pos.fromSlider)}`);

    // L row 11: seven section groups on the real canvas code, drawn on a probe canvas next to #timeline (same
    // tokens and font), in both themes; the colour bars at the bottom must be told apart.
    const darkBefore = await page.evaluate(() => document.documentElement.classList.contains('wa-dark'));
    const colours = {};
    for (const scheme of ['light', 'dark']) {
      await page.evaluate((dark) => document.documentElement.classList.toggle('wa-dark', dark), scheme === 'dark');
      await sleep(700); // the kit's colour transitions finish before the probe reads its tokens
      colours[scheme] = await page.evaluate(async () => {
        const { TimelineCanvas } = await import('/js/ui/timeline-canvas.js');
        document.querySelector('canvas[data-z3-probe]')?.remove();
        const real = document.getElementById('timeline');
        const c = document.createElement('canvas');
        c.dataset.z3Probe = '';
        c.className = real.className;
        c.setAttribute('aria-hidden', 'true');
        Object.assign(c.style, { display: 'block', inlineSize: '100%', blockSize: '6rem', borderRadius: 'var(--wa-border-radius-m)', background: 'var(--wa-color-surface-lowered)' });
        real.after(c);
        const base = window.__session.services.session.grid;
        const names = ['Intro', 'Verse 1', 'Pre-chorus', 'Chorus 1', 'Bridge', 'Solo / Instrumental', 'Outro'];
        const sections = names.map((name, i) => {
          const startBar = Math.floor((i * base.nBars) / 7);
          const endBar = Math.floor(((i + 1) * base.nBars) / 7);
          return { name, label: name, group: `g${i}`, startBar, endBar, start: base.barStart(startBar), end: i === 6 ? base.duration : base.barStart(endBar) };
        });
        const grid = { sections, nBars: base.nBars, duration: base.duration, barStart: (b) => base.barStart(b), meter: base.meter };
        const tl = new TimelineCanvas(c, { grid });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        tl.draw({ x: 0, playing: false });
        const g = c.getContext('2d');
        const y = c.height - 2;
        const px = sections.map((s) => {
          const x = Math.round(((s.start + s.end) / 2 / base.duration) * c.width);
          const d = g.getImageData(x, y, 1, 1).data;
          return [d[0], d[1], d[2]];
        });
        tl.destroy();
        // CIE76 colour difference over sRGB → Lab.
        const lab = ([r, gg, b]) => {
          const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
          const [R, G, B] = [lin(r), lin(gg), lin(b)];
          const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
          const X = f((0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047);
          const Y = f(0.2126 * R + 0.7152 * G + 0.0722 * B);
          const Z = f((0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883);
          return [116 * Y - 16, 500 * (X - Y), 200 * (Y - Z)];
        };
        const L = px.map(lab);
        let min = Infinity;
        let pair = null;
        for (let i = 0; i < 7; i++) {
          for (let j = i + 1; j < 7; j++) {
            const d = Math.hypot(L[i][0] - L[j][0], L[i][1] - L[j][1], L[i][2] - L[j][2]);
            if (d < min) { min = d; pair = [i, j]; }
          }
        }
        return { px, minDeltaE: Math.round(min * 10) / 10, pair, w: c.width, h: c.height };
      });
      await shotZ3(`timeline-${scheme}`, page.locator('canvas[data-z3-probe]'));
      await shotZ3(`timeline-real-${scheme}`, page.locator('#timeline'));
      await page.evaluate(() => document.querySelector('canvas[data-z3-probe]')?.remove());
    }
    await page.evaluate((dark) => document.documentElement.classList.toggle('wa-dark', dark), darkBefore);
    metric('timeline.groups', JSON.stringify(colours));
    for (const scheme of ['light', 'dark']) {
      const c = colours[scheme];
      check(c.minDeltaE >= 10, `${scheme}: section colours ${c.pair} differ by only ΔE ${c.minDeltaE}: ${JSON.stringify(c.px)}`);
    }

    // What is there for fingers does not show with a mouse, and nothing sticks to the window.
    const extra = await page.evaluate(() => ({
      shown: ['mini-play', 'cue-play', 'bar-steps', 'quick-keys', 'tempo-steps'].filter((id) => document.getElementById(id).checkVisibility()),
      cues: getComputedStyle(document.getElementById('cues')).position, status: document.getElementById('cue-status').textContent,
    }));
    check(!extra.shown.length && extra.cues !== 'sticky' && extra.status === '', `with a mouse: ${JSON.stringify(extra)}`);

    // The Play layout: two columns with the left one wider at 1280 px, one column at 600 px.
    const cols = () => page.evaluate(() => {
      const r = (id) => document.getElementById(id).getBoundingClientRect();
      const a = r('play-left');
      const b = r('play-right');
      return { left: { x: Math.round(a.x), y: Math.round(a.y), w: Math.round(a.width), bottom: Math.round(a.bottom) }, right: { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width) }, scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth };
    });
    const wide = await cols();
    await shotZ3('play-1280');
    await page.setViewportSize({ width: 600, height: 900 });
    await sleep(300);
    const narrow = await cols();
    await shotZ3('play-600');
    await page.setViewportSize({ width: 1280, height: 800 });
    metric('play.layout', JSON.stringify({ wide, narrow }));
    check(wide.left.y === wide.right.y && wide.right.x > wide.left.x && wide.left.w > wide.right.w, `1280 px: not two columns with the left wider: ${JSON.stringify(wide)}`);
    check(narrow.right.y >= narrow.left.bottom && narrow.right.x === narrow.left.x && narrow.scrollW <= narrow.clientW + 1, `600 px: not stacked: ${JSON.stringify(narrow)}`);
  });

  // ---- no errors ----------------------------------------------------------------------------------------
  await step('no alerts and no error events', async () => {
    const r = await page.evaluate(() => ({
      alerts: [...document.querySelectorAll('#alerts wa-callout')].map((a) => a.textContent.trim().slice(0, 200)),
      errors: window.__ev.filter((e) => e.type === 'error').map((e) => e.message),
    }));
    check(r.alerts.length === 0, `alerts: ${JSON.stringify(r.alerts)}`);
    check(r.errors.length === 0, `EV.ERROR: ${JSON.stringify(r.errors)}`);
  });

  return { ok: failures.length === 0, failures, metrics };
};
