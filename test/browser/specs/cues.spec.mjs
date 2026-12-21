// N2 cues spec (ARCHITECTURE.md §9.1–9.2, §11.2, §12 N2): the Cues card on `basic` through the real UI.
//
//   node tools/run-browser-tests.mjs cues --profile n2-cues
//
// Imports `basic` itself (every run is a new origin with an empty OPFS). Its real analysis has the sections
// Intro 0–4, Verse 1 4–12, Chorus 1 12–20, Verse 2 20–28, Chorus 2 28–36, Solo 36–44, Chorus 3 44–52 and
// a last section at bar 52 (the truth's outro; stage A labels it "chorus"), 120 BPM, bars of 2 s. Count-in
// is off for these runs; positions are set with the session's seek while paused.
//  1. Next during Verse 1 (mouse click on the on-screen button): the next section gets `data-queued` and
//     `#cue-status` shows "lands at bar N" at once; after the bar line the audible section is Chorus 1
//     within one bar.
//  2. Again two bars before the end of Chorus 1: the cut is the section end (not the next bar line) and the
//     position comes back to its start.
//  3. Vamp toggled on (on-screen, aria-pressed) in Verse 2 for 3 s: every position stays inside one 2-bar
//     group (and it wraps at least once); toggled off: playback continues past the group.
//  4. Out in Chorus 2: the jump lands on the last section, the truth's outro start.
//  5. Keyboard (N1 → N2): PageDown queues Next, then PageUp replaces it with Again ("Next was replaced by
//     Again" announced); pausing clears the queue.
//  6. Vamp coexistence (§9.1): with phrase quantize and 1-bar vamps, Next pressed while vamping in Verse 1 cuts
//     at the phrase boundary after the loop end; it stays queued while the vamp loops and fires after the
//     vamp is turned off (nothing cancels it).
//  7. Without N1's footswitch service (its module answered 404 in a fresh tab), the Cues card emits the taps
//     itself: one mouse click is one cue, Enter on a focused button is one cue, and a held Enter (auto-repeat)
//     is still one cue.
// The cue buttons are four across at 1280 px and two by two at 400 px, each filling its grid cell (DESIGN L row 10;
// shots $S/shots/z3-cues-*.png).
// The improviser's controls (the Improvise switch in this card, the Stems footer with Follow my intensity and
// the band intensity meter) are shown once a song is open, and the switch drives `settings.improvise`.
// The cue buttons are wa-button hosts: their pressed state is read from the button inside (innerAttr), and
// clicks and keys land on the host, where the delegated listeners look for `wa-button[data-cue]`.
// No alerts and no EV.ERROR; the runner fails the test on any console error.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { enabled, importSong as importFromFile, innerAttr, isChecked, openSession, openSong, setChecked, wantStep } from '../wa.mjs';

export const timeout = 600;

const scratch = process.env.S || (process.env.SESSION_PW ? path.dirname(process.env.SESSION_PW) : '');
const SONGS = process.env.SESSION_TESTSONGS || path.join(scratch, 'testsongs');
const songFile = (name) => path.join(SONGS, name, 'mix.wav');
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const SHOTS = scratch ? path.join(scratch, 'n2', 'shots') : null;
const SHOTS_Z3 = scratch ? path.join(scratch, 'shots') : null;

export default async ({ page, context, baseURL, log }) => {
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

  if (!fs.existsSync(songFile('basic'))) return { ok: false, failures: [`test song missing: ${songFile('basic')} (run tools/make-test-song.py)`], metrics };
  const songId = sha256(songFile('basic'));
  const truth = JSON.parse(fs.readFileSync(path.join(SONGS, 'basic', 'truth.json'), 'utf8'));
  const truthOutro = truth.sections.find((s) => s.label === 'outro');

  // ---- page helpers -------------------------------------------------------------------------------
  const ready = async () => {
    await page.waitForFunction(() => window.__session?.ready, null, { timeout: 30000 });
    await page.evaluate(() => window.__session.ready);
  };
  /** Bus, announcer, #cue-status, data-queued and pointer recorders. */
  const hook = () => page.evaluate(() => {
    window.__ev = [];
    const bus = window.__session.bus;
    for (const type of ['transport', 'cue', 'error', 'song-opened', 'section', 'import-done', 'import-failed', 'edge-committed', 'edge-passed',
      'edge-cancelled', 'cue-queued', 'cue-rejected']) {
      bus.addEventListener(type, (e) => {
        const d = e.detail ?? {};
        const rec = { t: performance.now(), type };
        for (const [k, v] of Object.entries(d)) if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) rec[k === 't' ? 'ctxT' : k] = v;
        if (d.edge) {
          const x = d.edge;
          rec.edge = { id: x.id, kind: x.kind, cutX: x.cutX, landX: x.landX, xfadeS: x.xfadeS, quality: x.quality, stemPolicy: x.stemPolicy, tIn: x.tIn, tBar: x.tBar, tOut: x.tOut, reason: x.reason ?? null };
        }
        if (d.error) rec.error = String(d.error?.message ?? d.error);
        window.__ev.push(rec);
      });
    }
    window.__said = [];
    const out = document.getElementById('announcer');
    new MutationObserver(() => window.__said.push({ t: performance.now(), text: out.textContent }))
      .observe(out, { childList: true, characterData: true, subtree: true });
    window.__cueStatus = [];
    const st = document.getElementById('cue-status');
    new MutationObserver(() => window.__cueStatus.push({ t: performance.now(), text: st.textContent }))
      .observe(st, { childList: true, characterData: true, subtree: true });
    window.__queued = [];
    new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.attributeName !== 'data-queued') continue;
        window.__queued.push({ t: performance.now(), section: Number(m.target.dataset.section), on: m.target.hasAttribute('data-queued') });
      }
    }).observe(document.getElementById('section-list'), { attributes: true, attributeFilter: ['data-queued'], subtree: true });
    window.__downs = [];
    document.getElementById('cues').addEventListener('pointerdown', (e) => {
      window.__downs.push({ t: e.timeStamp, cue: e.target.closest('[data-cue]')?.dataset.cue ?? null });
    }, true);
  });
  const now = () => page.evaluate(() => performance.now());
  const events = (type, since = 0) => page.evaluate(([ty, s]) => window.__ev.filter((e) => e.type === ty && e.t >= s), [type, since]);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const importSong = async (name) => {
    const t0 = await now();
    await importFromFile(page, songFile(name));
    return (await now()) - t0;
  };
  const openFromLibrary = (id) => openSong(page, id);
  /** Pause through the session and wait until the pause is audible. */
  const pauseNow = async () => {
    await page.evaluate(() => window.__session.services.session.pause());
    await page.waitForFunction(() => {
      const e = window.__session.services.session.engine;
      // A pause in the run's first quantum lands at its tStart, where the lead-in x already equals resumeX:
      // also wait until the run's start (= that stop) is audible (integration round 3).
      return ['paused', 'stopped'].includes(e.state) && e.audibleTime() >= (e.planner.run?.tStart ?? 0)
        && e.audibleState().x === e.planner.resumeX;
    }, null, { timeout: 5000, polling: 20 });
  };
  /** Paused at x0, play without a count-in and wait until the heard position reaches `minX`. */
  const playFrom = async (x0, minX) => {
    const st = await page.evaluate(() => window.__session.services.session.engine.state);
    if (st === 'playing' || st === 'count-in') await pauseNow();
    await page.evaluate((x) => window.__session.services.session.seek(x, { quantize: 'none' }), x0);
    await page.evaluate(() => window.__session.services.session.play({ countIn: false }));
    await page.waitForFunction((m) => {
      const e = window.__session.services.session.engine;
      return e.state === 'playing' && e.audibleTime() > e.planner.run.tStart + 0.05 && e.audibleState().x >= m;
    }, minX, { timeout: 15000, polling: 10 });
  };
  /** The heard state now. */
  const heard = () => page.evaluate(() => {
    const e = window.__session.services.session.engine;
    const a = e.audibleState();
    return { t: a.t, x: a.x, bar: a.bar, section: a.section, state: e.state };
  });
  const VAMP = '#cues wa-button[data-cue="vamp"]';
  /** Click an on-screen cue button with the mouse; returns the pointerdown time stamp (page ms). */
  const clickCue = async (cue) => {
    const n0 = await page.evaluate(() => window.__downs.length);
    await page.click(`#cues wa-button[data-cue="${cue}"]`);
    return page.evaluate((n) => window.__downs[n]?.t ?? null, n0);
  };
  /**
   * Wait until the Vamp button's inner aria-pressed is `want` (and, when given, store.cues.vamping too). The state
   * lives inside the wa-button's shadow root, so this polls innerAttr rather than a page-side waitForFunction.
   */
  const vampPressed = async (want, { vamping = null, timeoutMs = 2000 } = {}) => {
    const t1 = Date.now() + timeoutMs;
    for (;;) {
      const v = await innerAttr(page, VAMP, 'aria-pressed');
      const store = vamping === null || (await page.evaluate(() => window.__session.store.get('cues').vamping)) === vamping;
      if (v === want && store) return true;
      if (Date.now() > t1) return false;
      await sleep(5);
    }
  };
  /** Wait for the committed edge of a kind after page time `since`. */
  const committedEdge = async (kind, since, timeoutMs = 8000) => (await page.waitForFunction(([k, s]) => window.__ev.find((e) => e.type === 'edge-committed' && e.edge?.kind === k && e.t >= s) ?? null,
    [kind, since], { timeout: timeoutMs, polling: 10 }).then((h) => h.jsonValue())).edge;
  /**
   * Poll the heard state every 10 ms from now until `ms` after context time tBar: the last sample before the
   * crossfade, the first sample at or after tBar, and the first one in `section`.
   */
  const watchBar = (tBar, section, ms = 2500) => page.evaluate(async ([tb, sec, dur]) => {
    const e = window.__session.services.session.engine;
    const samples = [];
    const tEnd = tb + dur / 1000;
    for (;;) {
      const a = e.audibleState();
      samples.push({ t: a.t, x: a.x, section: a.section });
      if (a.t >= tEnd) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const after = samples.filter((s) => s.t >= tb);
    const first = after[0] ?? null;
    const match = after.find((s) => s.section === sec) ?? null;
    // Before the crossfade (it ends at tBar and lasts ≤ 0.12 s): the outgoing material.
    const before = samples.filter((s) => s.t < tb - 0.15).at(-1) ?? null;
    return { before, first, match, n: samples.length };
  }, [tBar, section, ms]);

  // ---- start from an empty library ------------------------------------------------------------------
  await openSession(page, baseURL, 'library');
  await hook();
  await page.evaluate(async () => {
    const s = window.__session.services;
    await s.importer.cancelAll();
    const r = await s.songs.clearAll();
    if (r.ok === false) throw new Error(`clearAll: ${JSON.stringify(r)}`);
    await s.importer.refreshLibrary();
    const st = window.__session.settings;
    st.set('countIn', false);
    st.set('vampBars', 2);
    st.set('nextQuantize', 'bar');
  });

  await step('features loaded; the Cues card is hidden without a song', async () => {
    const v = await page.evaluate(() => ({
      router: window.__session.features['./nav/cue-router.js'],
      view: window.__session.features['./ui/cues-view.js'],
      service: Boolean(window.__session.services.cues?.router),
      footswitch: Boolean(window.__session.services.footswitch),
      hidden: document.getElementById('cues').hidden,
      live: document.getElementById('cue-status').getAttribute('aria-live'),
      store: window.__session.store.get('cues'),
    }));
    metric('features', JSON.stringify(v));
    check(v.router === 'loaded' && v.view === 'loaded' && v.service, `features: ${JSON.stringify(v)}`);
    check(v.hidden, '#cues is shown without a song');
    check(v.live === 'off', `#cue-status aria-live ${v.live}`);
    check(JSON.stringify(v.store) === JSON.stringify({ pending: [], vamping: false, status: '' }), `store.cues ${JSON.stringify(v.store)}`);
  });

  await step('import and open basic', async () => {
    const ms = await importSong('basic', songId);
    metric('import.basic', Math.round(ms), 'ms');
    await openFromLibrary(songId);
    const info = await page.evaluate(() => {
      const s = window.__session.services.session;
      const g = window.__session.services.cues.graph;
      return {
        sections: s.grid.sections.map((x) => `${x.name} ${x.startBar}–${x.endBar}`),
        bars: s.grid.nBars, bpm: s.analysis.tempo.songBpm, stageB: s.analysis.stageB, hasJump: Boolean(g?.hasJump),
        cuesHidden: document.getElementById('cues').hidden,
      };
    });
    info.vampPressed = await innerAttr(page, VAMP, 'aria-pressed');
    info.keys = await page.evaluate(() => [...document.querySelectorAll('#cues wa-button[data-cue]')].map((b) => b.dataset.cue));
    info.keyshortcuts = [];
    for (const cue of info.keys) info.keyshortcuts.push(await innerAttr(page, `#cues wa-button[data-cue="${cue}"]`, 'aria-keyshortcuts'));
    metric('basic', JSON.stringify(info));
    check(!info.cuesHidden, 'the Cues card is hidden with a song open');
    check(info.vampPressed === 'false', `vamp aria-pressed ${info.vampPressed}`);
    check(JSON.stringify(info.keys) === JSON.stringify(['again', 'next', 'vamp', 'out'])
      && JSON.stringify(info.keyshortcuts) === JSON.stringify(['PageUp', 'PageDown', 'V', 'End']), `cue buttons ${JSON.stringify(info.keys)} keys ${JSON.stringify(info.keyshortcuts)}`);
    check(info.hasJump && info.stageB === 'done', `jump graph: ${JSON.stringify(info)}`);
    check(info.sections.length === 8, `sections: ${info.sections.join(', ')}`);
    await shot('01-open-basic');
  });

  // DESIGN L row 10 and G.1 rule 5: four across when wide, two by two when narrow, never three and one; each xl
  // button fills its grid cell.
  await step('the cue buttons: four across at 1280 px, two by two at 400 px, filling their cells', async () => {
    const layout = () => page.evaluate(() => {
      const bs = [...document.querySelectorAll('#cues wa-button[data-cue]')].map((b) => {
        const r = b.getBoundingClientRect();
        const cell = b.parentElement;
        const cs = getComputedStyle(cell);
        const inner = cell.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        const colGap = parseFloat(cs.columnGap) || 0;
        return { cue: b.dataset.cue, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), cellW: Math.round((inner - colGap) / 2) };
      });
      return { bs, scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth };
    });
    const vp = page.viewportSize();
    const out = {};
    try {
      for (const width of [1280, 400]) {
        await page.setViewportSize({ width, height: 900 });
        await sleep(300);
        out[width] = await layout();
        if (SHOTS_Z3) {
          fs.mkdirSync(SHOTS_Z3, { recursive: true });
          await page.locator('#cues').screenshot({ path: path.join(SHOTS_Z3, `z3-cues-${width}.png`) }).catch(() => {});
        }
      }
    } finally {
      if (vp) await page.setViewportSize(vp);
    }
    metric('cues.layout', JSON.stringify(out));
    const rows = (l) => [...new Set(l.bs.map((b) => b.y))].length;
    const filled = (l) => l.bs.every((b) => Math.abs(b.w - b.cellW) <= 2) && l.bs.every((b) => Math.abs(b.w - l.bs[0].w) <= 1);
    const wide = out[1280];
    const narrow = out[400];
    check(rows(wide) === 1 && wide.bs.map((b) => b.x).every((x, i, a) => i === 0 || x > a[i - 1]), `1280 px: not four across: ${JSON.stringify(wide.bs)}`);
    check(rows(narrow) === 2 && narrow.bs[0].y === narrow.bs[1].y && narrow.bs[2].y === narrow.bs[3].y && narrow.bs[2].y > narrow.bs[0].y,
      `400 px: not two by two: ${JSON.stringify(narrow.bs)}`);
    check(filled(wide) && filled(narrow), `cue buttons do not fill their cells: ${JSON.stringify(out)}`);
    check(narrow.scrollW <= narrow.clientW + 1, `400 px: the page scrolls sideways (${narrow.scrollW} > ${narrow.clientW})`);
  });

  await step('the improviser controls are shown; the Improvise switch drives the setting', async () => {
    const v = await page.evaluate(async () => {
      const card = document.getElementById('mixer-card');
      await card.updateComplete;
      const footer = document.getElementById('mixer-footer');
      return {
        improvise: document.getElementById('improvise').hidden,
        follow: document.getElementById('intensity-follow').hidden,
        row: document.getElementById('band-intensity-row').hidden,
        footerHidden: footer.hidden,
        slot: footer.getAttribute('slot'),
        withFooter: card.withFooter === true,
        footerHeight: footer.getBoundingClientRect().height,
        setting: window.__session.settings.get('improvise'),
      };
    });
    metric('improviser.controls', JSON.stringify(v));
    check(!v.improvise && !v.follow && !v.row, `improviser controls hidden: ${JSON.stringify(v)}`);
    // The footer slot is set late; the card then draws its footer (withFooter) with the switch and the meter inside
    // it (DESIGN L row 14; instruments.spec step 3b checks that no bar shows without the slot).
    check(!v.footerHidden && v.slot === 'footer' && v.withFooter && v.footerHeight > 0, `Stems footer: ${JSON.stringify(v)}`);
    check(v.setting === false && (await isChecked(page, '#improvise')) === false, `improvise starts ${v.setting}`);
    try {
      await setChecked(page, '#improvise', true);
      const on = await page.waitForFunction(() => window.__session.settings.get('improvise') === true, null, { timeout: 2000, polling: 20 })
        .then(() => true).catch(() => false);
      check(on, 'the Improvise switch did not set settings.improvise');
      await setChecked(page, '#improvise', false);
      const off = await page.waitForFunction(() => window.__session.settings.get('improvise') === false, null, { timeout: 2000, polling: 20 })
        .then(() => true).catch(() => false);
      check(off, 'the Improvise switch did not clear settings.improvise');
      // The other way: a settings change (Settings dialog, another tab) moves the switch.
      await page.evaluate(() => window.__session.settings.set('improvise', true));
      check((await isChecked(page, '#improvise')) === true, 'settings.improvise = true did not check the switch');
    } finally {
      // The cue steps below expect no arrangement changes of their own.
      await page.evaluate(() => window.__session.settings.set('improvise', false));
    }
    check((await isChecked(page, '#improvise')) === false, 'the switch stayed on after settings.improvise = false');
  });

  // ---- 1. Next during Verse 1 ------------------------------------------------------------------------
  await step('Next during a verse: data-queued and "lands at bar N" at once; the section changes within one bar', async () => {
    const g = await page.evaluate(() => {
      const s = window.__session.services.session.grid;
      return { v1: s.section(1), c1: s.section(2), barStart: Array.from({ length: s.nBars + 1 }, (_, i) => s.barStart(i)) };
    });
    // Verse 1, its second bar, 1.0 s in: the next bar line is 1 s away (a cue needs ≈ 0.52 s with 120 ms).
    const x0 = g.barStart[g.v1.startBar + 1] - 0.4;
    await playFrom(x0, g.barStart[g.v1.startBar + 1] + 1.0);
    const before = await heard();
    const t0 = await now();
    const down = await clickCue('next');
    const q = await page.waitForFunction(([s, sec]) => {
      const queued = window.__queued.find((m) => m.t >= s && m.on && m.section === sec);
      const status = window.__cueStatus.find((m) => m.t >= s && /lands at bar \d+/.test(m.text));
      return queued && status ? { queued, status } : null;
    }, [t0, g.c1.i], { timeout: 3000, polling: 5 }).then((h) => h.jsonValue());
    const latQueued = q.queued.t - down;
    const latStatus = q.status.t - down;
    metric('next.pressX', Number(before.x.toFixed(3)), 's');
    metric('next.status', q.status.text);
    metric('next.dataQueuedAfterPress', Number(latQueued.toFixed(1)), 'ms');
    metric('next.statusAfterPress', Number(latStatus.toFixed(1)), 'ms');
    check(latQueued >= 0 && latQueued < 150, `data-queued ${latQueued.toFixed(1)} ms after the press`);
    check(latStatus >= 0 && latStatus < 150, `#cue-status ${latStatus.toFixed(1)} ms after the press`);
    const n = Number(/lands at bar (\d+)/.exec(q.status.text)[1]);
    const store = await page.evaluate(() => window.__session.store.get('cues'));
    check(store.pending.length === 1 && store.pending[0].cue === 'next' && store.pending[0].section === g.c1.i && store.pending[0].atBar === n - 1,
      `store.cues ${JSON.stringify(store)}`);
    const edge = await committedEdge('next', t0);
    const cutBar = g.barStart.findIndex((b) => Math.abs(b - edge.cutX) < 1e-6);
    metric('next.edge', JSON.stringify({ cutBar, cutX: edge.cutX, landX: edge.landX, xfadeS: edge.xfadeS, quality: edge.quality, stemPolicy: edge.stemPolicy }));
    check(cutBar === n - 1, `"lands at bar ${n}" but the cut is at bar line ${cutBar} (x ${edge.cutX})`);
    // §9.2: the crossfade and stem policy follow the seam's quality (JSON writes Infinity as null).
    const quality = edge.quality ?? Infinity;
    const tier = quality <= 0.5 ? [0.03, undefined] : quality <= 1 ? [0.06, undefined] : [0.12, 'duck'];
    check(Math.abs(edge.xfadeS - tier[0]) < 1e-9 && edge.stemPolicy?.drums === tier[1],
      `q ${quality}: xfade ${edge.xfadeS}, policy ${JSON.stringify(edge.stemPolicy)}`);
    check(cutBar === g.v1.startBar + 2, `cut at bar line ${cutBar}, expected ${g.v1.startBar + 2} (the first one after the press)`);
    check(Math.abs(edge.landX - g.c1.start) < 1e-6, `lands at x ${edge.landX}, Chorus 1 starts at ${g.c1.start}`);
    const w = await watchBar(edge.tBar, g.c1.i, 2500);
    const delay = w.match ? w.match.t - edge.tBar : Infinity;
    metric('next.sectionChangeAfterBarLine', Number((delay * 1000).toFixed(1)), 'ms');
    metric('next.heardAround', JSON.stringify({ before: w.before, first: w.first }));
    check(w.before && w.before.section === g.v1.i, `before the bar line the section was ${JSON.stringify(w.before)}`);
    check(delay >= 0 && delay <= 2.0, `section ${g.c1.i} heard ${delay} s after the bar line (one bar = 2 s)`);
    check(w.first && Math.abs(w.first.x - (g.c1.start + (w.first.t - edge.tBar))) < 0.05, `heard x after the bar line ${JSON.stringify(w.first)}`);
    const cleared = await page.waitForFunction((sec) => {
      const b = document.querySelector(`#section-list wa-button[data-section="${sec}"]`);
      return b && !b.hasAttribute('data-queued') && window.__session.store.get('cues').pending.length === 0;
    }, g.c1.i, { timeout: 3000, polling: 20 }).then(() => true).catch(() => false);
    check(cleared, 'data-queued stays after the jump');
    await shot('02-next-queued');
    await pauseNow();
  });

  // ---- 2. Again near the end of Chorus 1 ----------------------------------------------------------------
  await step('Again revisits the section start', async () => {
    const g = await page.evaluate(() => {
      const s = window.__session.services.session.grid;
      return { c1: s.section(2), barStart: Array.from({ length: s.nBars + 1 }, (_, i) => s.barStart(i)) };
    });
    // Pressed in the second-to-last bar, so the section end is not simply the next bar line.
    const lastBar = g.c1.endBar - 1;
    await playFrom(g.barStart[lastBar - 1] - 1.5, g.barStart[lastBar - 1] + 0.6);
    const t0 = await now();
    const before = await heard();
    await clickCue('again');
    const status = await page.waitForFunction((s) => window.__cueStatus.find((m) => m.t >= s && /^Again: /.test(m.text))?.text ?? null, t0, { timeout: 3000, polling: 5 })
      .then((h) => h.jsonValue());
    metric('again.status', status);
    metric('again.pressX', Number(before.x.toFixed(3)), 's');
    const edge = await committedEdge('again', t0);
    metric('again.edge', JSON.stringify({ cutX: edge.cutX, landX: edge.landX, xfadeS: edge.xfadeS, quality: edge.quality }));
    check(Math.abs(edge.cutX - g.barStart[g.c1.endBar]) < 1e-6, `again cuts at ${edge.cutX}, the section ends at ${g.barStart[g.c1.endBar]}`);
    check(Math.abs(edge.landX - g.c1.start) < 1e-6, `again lands at ${edge.landX}, the section starts at ${g.c1.start}`);
    const w = await watchBar(edge.tBar, g.c1.i, 600);
    metric('again.heardAfter', JSON.stringify(w.first));
    check(w.first && w.first.section === g.c1.i && w.first.x >= g.c1.start - 0.01 && w.first.x < g.c1.start + 0.3,
      `after the bar line the heard position is ${JSON.stringify(w.first)} (section start ${g.c1.start})`);
    check(w.before && w.before.x > g.barStart[lastBar], `before the bar line: ${JSON.stringify(w.before)}`);
    await pauseNow();
  });

  // ---- 3. Vamp on for 3 s, then off ------------------------------------------------------------------------
  await step('on-screen Vamp on for 3 s stays within a 2-bar range; off: playback continues past it', async () => {
    const g = await page.evaluate(() => {
      const s = window.__session.services.session.grid;
      return { v2: s.section(3), barStart: Array.from({ length: s.nBars + 1 }, (_, i) => s.barStart(i)) };
    });
    // Verse 2's second 2-bar group, in its second bar.
    const gStart = g.v2.startBar + 2;
    const gEnd = gStart + 2;
    await playFrom(g.barStart[gStart + 1] - 0.5, g.barStart[gStart + 1] + 0.3);
    const t0 = await now();
    await clickCue('vamp');
    const pressed = await vampPressed('true');
    const tOn = await now();
    check(pressed, 'Vamp aria-pressed did not become true');
    metric('vamp.pressedAfterClick', Number((tOn - t0).toFixed(1)), 'ms');
    const run = await page.evaluate(async () => {
      const e = window.__session.services.session.engine;
      const xs = [];
      const t1 = performance.now() + 3000;
      while (performance.now() < t1) {
        xs.push(e.audibleState().x);
        await new Promise((r) => setTimeout(r, 25));
      }
      return { xs, store: window.__session.store.get('cues'), status: document.getElementById('cue-status').textContent };
    });
    const lo = Math.min(...run.xs);
    const hi = Math.max(...run.xs);
    const wraps = run.xs.slice(1).filter((x, i) => x < run.xs[i] - 0.5).length;
    metric('vamp.range', JSON.stringify({ lo: Number(lo.toFixed(3)), hi: Number(hi.toFixed(3)), groupStart: g.barStart[gStart], groupEnd: g.barStart[gEnd], samples: run.xs.length, wraps }));
    metric('vamp.status', run.status);
    // Inside a clip's crossfade x maps to the landing side from its midpoint on: up to X/2 before the landing.
    const xf = Math.max(0, ...(await events('edge-committed', t0)).filter((e) => e.edge.kind === 'vamp').map((e) => e.edge.xfadeS));
    check(lo >= g.barStart[gStart] - xf / 2 - 0.002 && hi < g.barStart[gEnd], `positions ${lo.toFixed(3)}–${hi.toFixed(3)} left the 2-bar group ${g.barStart[gStart]}–${g.barStart[gEnd]}`);
    check(hi - lo <= 4.05, `range ${hi - lo} s is more than 2 bars`);
    check(wraps >= 1, 'the vamp never wrapped in 3 s');
    check(run.store.vamping === true, `store.cues.vamping ${run.store.vamping}`);
    check(/^Vamp: looping bars \d+–\d+/.test(run.status), `#cue-status "${run.status}"`);
    // Off: the current pass finishes, then playback continues past the group end.
    const t2 = await now();
    await clickCue('vamp');
    const offState = await vampPressed('false', { vamping: false });
    check(offState, 'Vamp did not toggle off');
    const past = await page.waitForFunction((xEnd) => window.__session.services.session.engine.audibleState().x > xEnd + 0.5,
      g.barStart[gEnd], { timeout: 7000, polling: 20 }).then(() => true).catch(() => false);
    const after = await heard();
    metric('vamp.afterOff', JSON.stringify({ x: Number(after.x.toFixed(3)), wallS: Number((((await now()) - t2) / 1000).toFixed(2)) }));
    check(past, `playback did not continue past ${g.barStart[gEnd]} (x ${after.x})`);
    const vampEdges = (await events('edge-committed', t0)).filter((e) => e.edge.kind === 'vamp');
    const cancelled = (await events('edge-cancelled', t2)).filter((e) => e.edge.kind === 'vamp');
    metric('vamp.passes', vampEdges.length);
    check(vampEdges.every((e) => Math.abs(e.edge.cutX - g.barStart[gEnd]) < 1e-6 && Math.abs(e.edge.landX - g.barStart[gStart]) < 1e-6),
      `vamp edges ${JSON.stringify(vampEdges.map((e) => [e.edge.cutX, e.edge.landX]))}`);
    check(cancelled.length <= 1, `${cancelled.length} vamp edges cancelled at the release`);
    await shot('03-vamp');
    await pauseNow();
  });

  // ---- 4. Out ---------------------------------------------------------------------------------------------
  await step('Out jumps to the outro', async () => {
    const g = await page.evaluate(() => {
      const s = window.__session.services.session.grid;
      const last = s.section(s.nSections - 1);
      return { c2: s.section(4), last, nSections: s.nSections, barStart: Array.from({ length: s.nBars + 1 }, (_, i) => s.barStart(i)) };
    });
    await playFrom(g.barStart[g.c2.startBar + 1] - 0.4, g.barStart[g.c2.startBar + 1] + 1.0);
    const t0 = await now();
    await clickCue('out');
    const status = await page.waitForFunction((s) => window.__cueStatus.find((m) => m.t >= s && /^Out: /.test(m.text))?.text ?? null, t0, { timeout: 3000, polling: 5 })
      .then((h) => h.jsonValue());
    metric('out.status', status);
    const edge = await committedEdge('out', t0);
    metric('out.edge', JSON.stringify({ cutX: edge.cutX, landX: edge.landX, xfadeS: edge.xfadeS, quality: edge.quality }));
    check(Math.abs(edge.landX - g.last.start) < 1e-6, `out lands at ${edge.landX}, the last section starts at ${g.last.start}`);
    check(Math.abs(edge.landX - truthOutro.start) <= 0.1, `out lands at ${edge.landX}, the truth's outro starts at ${truthOutro.start}`);
    const w = await watchBar(edge.tBar, g.last.i, 1000);
    metric('out.heardAfter', JSON.stringify(w.first));
    check(w.first && w.first.section === g.nSections - 1 && Math.abs(w.first.x - (g.last.start + (w.first.t - edge.tBar))) < 0.05,
      `after the bar line: ${JSON.stringify(w.first)}`);
    await pauseNow();
  });

  // ---- 5. Keyboard: PageDown, PageUp replaces it ----------------------------------------------------------
  await step('keyboard: PageDown queues Next, PageUp replaces it (announced); pause clears the queue', async () => {
    const g = await page.evaluate(() => {
      const s = window.__session.services.session.grid;
      return { solo: s.section(5), barStart: Array.from({ length: s.nBars + 1 }, (_, i) => s.barStart(i)) };
    });
    await playFrom(g.barStart[g.solo.startBar + 1], g.barStart[g.solo.startBar + 1] + 0.2);
    await page.evaluate(() => { document.activeElement?.blur?.(); document.body.focus(); });
    const t0 = await now();
    await page.keyboard.press('PageDown');
    const q1 = await page.waitForFunction((s) => window.__ev.find((e) => e.type === 'cue-queued' && e.t >= s) ?? null, t0, { timeout: 3000, polling: 5 }).then((h) => h.jsonValue());
    await page.keyboard.press('PageUp');
    const q2 = await page.waitForFunction((s) => window.__ev.find((e) => e.type === 'cue-queued' && e.cue === 'again' && e.t >= s) ?? null, t0, { timeout: 3000, polling: 5 }).then((h) => h.jsonValue());
    const said = await page.evaluate((s) => window.__said.filter((m) => m.t >= s).map((m) => m.text), t0);
    const cancelled = (await events('edge-cancelled', t0)).map((e) => [e.edge.kind, e.edge.reason]);
    const pending = await page.evaluate(() => window.__session.store.get('cues').pending.map((p) => p.cue));
    metric('keys', JSON.stringify({ q1: [q1.cue, q1.atBar, q1.section], q2: [q2.cue, q2.atBar, q2.section], said, cancelled, pending }));
    check(q1.cue === 'next' && q1.section === g.solo.i + 1, `PageDown queued ${JSON.stringify(q1)}`);
    check(q2.section === g.solo.i, `PageUp queued ${JSON.stringify(q2)}`);
    check(said.some((t) => t.startsWith('Next was replaced by Again.')), `announcements ${JSON.stringify(said)}`);
    check(JSON.stringify(cancelled) === JSON.stringify([['next', 'superseded']]), `cancelled ${JSON.stringify(cancelled)}`);
    check(JSON.stringify(pending) === JSON.stringify(['again']), `pending ${JSON.stringify(pending)}`);
    const shown = await page.evaluate(() => ({
      status: document.getElementById('cue-status').textContent,
      queued: [...document.querySelectorAll('#section-list [data-queued]')].map((b) => b.textContent),
    }));
    metric('keys.shown', JSON.stringify(shown));
    check(/^Again: Solo \/ Instrumental, lands at bar \d+$/.test(shown.status) && JSON.stringify(shown.queued) === JSON.stringify([g.solo.name]),
      `shown ${JSON.stringify(shown)}`);
    await shot('04-again-queued');
    await pauseNow();
    const after = await page.evaluate(() => ({ store: window.__session.store.get('cues'), queued: document.querySelectorAll('#section-list [data-queued]').length }));
    check(after.store.pending.length === 0 && after.queued === 0 && after.store.vamping === false, `after pause: ${JSON.stringify(after)}`);
  });

  // ---- 6. Vamp coexists with a phrase-mode Next whose cut is after the loop end --------------------------
  await step('a phrase-mode Next queued while vamping waits through the vamp and fires after it is turned off', async () => {
    const g = await page.evaluate(() => {
      const s = window.__session.services.session.grid;
      return { v1: s.section(1), c1: s.section(2), barStart: Array.from({ length: s.nBars + 1 }, (_, i) => s.barStart(i)) };
    });
    await page.evaluate(() => {
      const st = window.__session.settings;
      st.set('nextQuantize', 'phrase');
      st.set('vampBars', 1);
    });
    try {
      const vb = g.v1.startBar + 1;             // Verse 1's second bar: the 1-bar group vb → vb + 1
      const phrase = g.v1.startBar + 4;         // the phrase boundary after it
      await playFrom(g.barStart[vb] - 0.5, g.barStart[vb] + 0.2);
      const t0 = await now();
      await clickCue('vamp');
      await page.waitForFunction(() => window.__session.store.get('cues').vamping === true, null, { timeout: 2000, polling: 5 });
      await clickCue('next');
      const q = await page.waitForFunction((s) => window.__ev.find((e) => e.type === 'cue-queued' && e.cue === 'next' && e.t >= s) ?? null, t0,
        { timeout: 3000, polling: 5 }).then((h) => h.jsonValue());
      metric('coexist.queued', JSON.stringify({ atBar: q.atBar, section: q.section, landBar: q.landBar }));
      check(q.atBar === phrase && q.section === g.c1.i, `Next queued at bar line ${q.atBar} (section ${q.section}); expected ${phrase} → ${g.c1.i}`);
      const run = await page.evaluate(async () => {
        const e = window.__session.services.session.engine;
        const xs = [];
        const t1 = performance.now() + 3000;
        while (performance.now() < t1) {
          xs.push(e.audibleState().x);
          await new Promise((r) => setTimeout(r, 25));
        }
        return {
          xs, store: window.__session.store.get('cues'), status: document.getElementById('cue-status').textContent,
          queued: [...document.querySelectorAll('#section-list [data-queued]')].map((b) => Number(/** @type {HTMLElement} */ (b).dataset.section)),
        };
      });
      const lo = Math.min(...run.xs);
      const hi = Math.max(...run.xs);
      const wraps = run.xs.slice(1).filter((x, i) => x < run.xs[i] - 0.5).length;
      const xf = Math.max(0, ...(await events('edge-committed', t0)).filter((e) => e.edge.kind === 'vamp').map((e) => e.edge.xfadeS));
      metric('coexist.vampRange', JSON.stringify({ lo: Number(lo.toFixed(3)), hi: Number(hi.toFixed(3)), group: [g.barStart[vb], g.barStart[vb + 1]], wraps }));
      metric('coexist.status', run.status);
      check(lo >= g.barStart[vb] - xf / 2 - 0.002 && hi < g.barStart[vb + 1], `vamp positions ${lo.toFixed(3)}–${hi.toFixed(3)} left bar ${vb}`);
      check(wraps >= 1, 'the vamp never wrapped in 3 s');
      // Pending: the vamp's passes (the committed one being played, the ready next one) and the queued Next.
      const pend = run.store.pending.map((p) => [p.cue, p.atBar, p.status]);
      const vampPend = pend.filter((p) => p[0] === 'vamp');
      check(run.store.vamping === true && JSON.stringify(pend.filter((p) => p[0] !== 'vamp')) === JSON.stringify([['next', phrase, 'ready']])
        && vampPend.length >= 1 && vampPend.every((p) => p[1] === vb + 1), `store.cues while vamping ${JSON.stringify(run.store)}`);
      check(run.status === `Vamp: looping bar ${vb + 1} · Next: ${g.c1.name}, lands at bar ${phrase + 1}`, `#cue-status "${run.status}"`);
      check(run.queued.includes(g.c1.i), `data-queued on ${JSON.stringify(run.queued)}`);
      // Off: the pass being played finishes, the verse plays on to the phrase boundary and the Next fires there.
      const t2 = await now();
      await clickCue('vamp');
      const edge = await committedEdge('next', t2, 12000);
      metric('coexist.next', JSON.stringify({ cutX: edge.cutX, landX: edge.landX, xfadeS: edge.xfadeS, wallS: Number((((await now()) - t2) / 1000).toFixed(2)) }));
      check(Math.abs(edge.cutX - g.barStart[phrase]) < 1e-6 && Math.abs(edge.landX - g.c1.start) < 1e-6,
        `next ${edge.cutX} → ${edge.landX}; expected ${g.barStart[phrase]} → ${g.c1.start}`);
      const w = await watchBar(edge.tBar, g.c1.i, 600);
      metric('coexist.heardAfter', JSON.stringify(w.first));
      check(w.first && w.first.section === g.c1.i && Math.abs(w.first.x - (g.c1.start + (w.first.t - edge.tBar))) < 0.05, `after the bar line: ${JSON.stringify(w.first)}`);
      check(w.before && w.before.x > g.barStart[vb + 1] && w.before.section === g.v1.i, `before the bar line: ${JSON.stringify(w.before)}`);
      const cancelled = (await events('edge-cancelled', t0)).map((e) => [e.edge.kind, e.edge.reason]);
      const said = await page.evaluate((s) => window.__said.filter((m) => m.t >= s).map((m) => m.text), t0);
      metric('coexist.said', JSON.stringify(said));
      metric('coexist.cancelled', JSON.stringify(cancelled));
      check(cancelled.every(([k, r]) => k === 'vamp' && r === 'cancelled') && cancelled.length <= 1, `cancelled ${JSON.stringify(cancelled)}`);
      check(said.some((t) => t.startsWith(`Next: ${g.c1.name} at bar ${phrase + 1}`)) && !said.some((t) => /^Next was (cancelled|replaced)/.test(t)),
        `announcements ${JSON.stringify(said)}`);
    } finally {
      await page.evaluate(() => {
        const st = window.__session.settings;
        st.set('nextQuantize', 'bar');
        st.set('vampBars', 2);
      });
      await pauseNow().catch(() => {});
    }
  });

  await step('no alerts and no error events', async () => {
    const r = await page.evaluate(() => ({
      alerts: [...document.querySelectorAll('#alerts wa-callout')].map((a) => a.textContent.trim().slice(0, 200)),
      errors: window.__ev.filter((e) => e.type === 'error').map((e) => e.message),
      processorErrors: window.__session.services.session.engine?.processorErrors?.length ?? 0,
    }));
    check(r.alerts.length === 0, `alerts: ${JSON.stringify(r.alerts)}`);
    check(r.errors.length === 0, `EV.ERROR: ${JSON.stringify(r.errors)}`);
    check(r.processorErrors === 0, `processor errors: ${r.processorErrors}`);
  });

  // ---- 7. Without the footswitch service --------------------------------------------------------------
  await step('without the footswitch service the Cues card emits the taps itself (one cue per click)', async () => {
    await page.close();                                  // Session runs in one tab at a time (Web Lock)
    const p2 = await context.newPage();
    await p2.route('**/js/input/footswitch-service.js', (r) => r.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' }));
    await openSession(p2, baseURL, 'library');
    const v = await p2.evaluate(() => ({ fs: window.__session.features['./input/footswitch-service.js'], svc: Boolean(window.__session.services.footswitch) }));
    check(v.fs === 'missing' && !v.svc, `footswitch service: ${JSON.stringify(v)}`);
    await p2.evaluate(() => {
      window.__cues = [];
      window.__q = [];
      window.__clicks = [];
      // What screen.js sees: the click retargeted to the wa-button host, with its detail (0 from the keyboard).
      document.addEventListener('click', (e) => {
        const b = e.target.closest?.('wa-button[data-cue]');
        if (b) window.__clicks.push({ cue: b.dataset.cue, detail: e.detail, host: e.target === b });
      });
      window.__session.bus.addEventListener('cue', (e) => window.__cues.push({ cue: e.detail.cue, phase: e.detail.phase, source: e.detail.source }));
      window.__session.bus.addEventListener('cue-queued', (e) => window.__q.push({ cue: e.detail.cue, atBar: e.detail.atBar }));
    });
    // The second page has no Play view to wait for (its features are cut down), so it clicks the row itself.
    await p2.waitForSelector(`#library-rows tr[data-song-id="${songId}"] wa-button[data-action="open"]`, { timeout: 30000 });
    await enabled(p2, `#library-rows tr[data-song-id="${songId}"] wa-button[data-action="open"]`);
    await p2.click(`#library-rows tr[data-song-id="${songId}"] wa-button[data-action="open"]`);
    await p2.waitForFunction(() => window.__session.services.session.loaded && !document.getElementById('cues').hidden, null, { timeout: 60000 });
    const x0 = await p2.evaluate(() => window.__session.services.session.grid.barStart(5) + 0.2);
    await p2.evaluate((x) => window.__session.services.session.seek(x, { quantize: 'none' }), x0);
    await p2.evaluate(() => window.__session.services.session.play({ countIn: false }));
    await p2.waitForFunction((m) => {
      const e = window.__session.services.session.engine;
      return e.state === 'playing' && e.audibleState().x >= m;
    }, x0 + 0.3, { timeout: 15000, polling: 10 });
    await enabled(p2, '#cues wa-button[data-cue="next"]');
    await p2.click('#cues wa-button[data-cue="next"]');
    await p2.waitForTimeout(150);
    const click = await p2.evaluate(() => ({ cues: window.__cues.slice(), q: window.__q.slice() }));
    // Enter on the inner button fires a click with detail 0 that is retargeted to the wa-button host and counts as
    // exactly one cue (the keyboard-versus-pointer rule; DESIGN L row 5, seen in Z3).
    // wa-button delegates focus, so focusing the host puts the focus on its inner <button>.
    await p2.focus('#cues wa-button[data-cue="again"]');
    await p2.keyboard.press('Enter');
    await p2.waitForTimeout(150);
    const all = await p2.evaluate(() => ({ cues: window.__cues.slice(), q: window.__q.slice(), clicks: window.__clicks.slice() }));
    metric('fallback', JSON.stringify(all));
    check(all.clicks.length === 2 && all.clicks.every((c) => c.host) && all.clicks[0].cue === 'next' && all.clicks[0].detail >= 1
      && all.clicks[1].cue === 'again' && all.clicks[1].detail === 0, `clicks as screen.js sees them: ${JSON.stringify(all.clicks)}`);
    check(JSON.stringify(click.cues) === JSON.stringify([{ cue: 'next', phase: 'tap', source: 'screen' }]), `one click gave ${JSON.stringify(click.cues)}`);
    check(click.q.length === 1 && click.q[0].cue === 'next', `queued after the click: ${JSON.stringify(click.q)}`);
    check(JSON.stringify(all.cues.slice(1)) === JSON.stringify([{ cue: 'again', phase: 'tap', source: 'screen' }]), `Enter gave ${JSON.stringify(all.cues.slice(1))}`);
    check(all.q.map((x) => x.cue).join() === 'next,again', `queued ${JSON.stringify(all.q)}`);
    // A held Enter auto-repeats (Playwright sends repeat: true for a second keydown of a key that is down); the
    // repeats are swallowed, so the hold is one cue, not one per repeat (DESIGN L row 5, seen in Z3).
    const n0 = all.cues.length;
    await p2.focus('#cues wa-button[data-cue="next"]');
    await p2.keyboard.down('Enter');
    for (let i = 0; i < 4; i++) {
      await p2.waitForTimeout(40);
      await p2.keyboard.down('Enter');
    }
    await p2.keyboard.up('Enter');
    await p2.waitForTimeout(150);
    const held = await p2.evaluate((n) => window.__cues.slice(n), n0);
    metric('fallback.held', JSON.stringify(held));
    check(JSON.stringify(held) === JSON.stringify([{ cue: 'next', phase: 'tap', source: 'screen' }]), `a held Enter gave ${JSON.stringify(held)}`);
    await p2.evaluate(() => window.__session.services.session.pause());
  });

  return { ok: failures.length === 0, failures, metrics };
};
