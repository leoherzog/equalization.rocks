// Test bench view (ARCHITECTURE.md §2.14, §10, §11.1–11.2): the "Record a take" card, the Results card
// (table, error plot, replay and export) and the Self-tests card. The latency card is calibration-flow.js's.
//
// Self-tests run one at a time through the import queue (`importer.exclusive`), so they never overlap an import;
// while an import runs, and on a phone or tablet, they are refused with a reason. Separation self-tests and the
// benchmark use a fresh separation worker per job and per benchmark thread count (`sep/init {numThreads}` then
// `sep/benchmark` in that worker, terminated afterwards). `runSelftest(ctx, name, opts)` is exported for scripted
// runs (a one-row benchmark: `{plan: {threads: [4], models: ['htdemucs6s'], backends: ['webgpu'], segments: 1}}`).
//
// No DOM access at import time.

import { getDevice } from '../../shared/device.js';
import { note, readLog } from '../../shared/flight-log.js';
import { EV, emit, on } from '../contracts/events.js';
import { OP, SEP_SELFTEST } from '../contracts/messages.js';
import { SAMPLE_RATE } from '../contracts/constants.js';
import { modelSource } from '../contracts/models.js';
import { stemsForModel } from '../contracts/stems.js';
import { INSTRUMENT_LABELS, PART_NOUNS } from '../contracts/instruments.js';
import { createPcm } from '../contracts/sab-layouts.js';
import { freshWorker, terminateWorker, getWorker } from '../util/worker-pool.js';
import { ORT_THREADS } from '../separation/policy.js';
import { pcmFromS16 } from '../import/decode.js';
import * as opfs from '../storage/opfs.js';
import { songPaths } from '../storage/song-store.js';
import { decodeRef } from '../follow/reference.js';
import { monoMean } from '../dsp/resample.js';
import { tokenColor, onThemeChange } from './token-color.js';
import { fmtTime, fmtPct } from './format.js';
import { onViewChange } from './router.js';
import { setOptions, setProgress, readoutRow, setText } from './wa.js';
import { replayTake } from '../bench/replay.js';
import { TakeError, takeText, partOfSession } from '../bench/takes.js';
import { formEquivalence } from '../bench/ground-truth.js';

/** The event in the device's log (`equalization.log`) with the pace of a separation that ended. */
const PACE_EVENT = 'separated';

/**
 * The pace of the last separation with each model and backend, from the device's log.
 * @param {string} log
 * @returns {{ modelId: string, backend: string, segments: number, s: number, at: string }[]} s: seconds per segment
 */
export function rungTimes(log) {
  const last = new Map();
  for (const line of log.split('\n')) {
    const [at, event, ...rest] = line.split(' ');
    if (event !== PACE_EVENT) continue;
    const data = JSON.parse(rest.join(' '));
    last.set(`${data.modelId} ${data.backend}`, { ...data, at });
  }
  return [...last.values()];
}

/** The benchmark matrix: each thread count in a fresh worker. */
const BENCHMARK_PLAN = Object.freeze({
  threads: Object.freeze([ORT_THREADS, 6]),
  rows: Object.freeze([
    Object.freeze({ models: Object.freeze(['htdemucs6s']), backends: Object.freeze(['webgpu', 'wasm']) }),
    Object.freeze({ models: Object.freeze(['scnet4']), backends: Object.freeze(['wasm']) }),
  ]),
  segments: 3,
});

/** Self-test names (the `data-selftest` values). */
const SELFTESTS = Object.freeze(['benchmark', 'istft', 'gpu-vs-cpu', 'full-parity', 'tier-b']);

const TITLES = Object.freeze({
  benchmark: 'Separation speed', istft: 'iSTFT exactness', 'gpu-vs-cpu': 'GPU against CPU', 'full-parity': 'Full-graph parity',
  'tier-b': 'Follower tier B',
});

/** @param {number} s seconds @param {number} [d] */
const msText = (s, d = 0) => (Number.isFinite(s) ? `${(s * 1000).toFixed(d)} ms` : '—');
/** @param {number} p percent @param {number} [d] */
const pctText = (p, d = 0) => (Number.isFinite(p) ? `${p.toFixed(d)}%` : '—');
/** @param {unknown} e */
const messageOf = (e) => (e instanceof Error ? e.message : String(e));

/**
 * The Results table's song cell for a `takes.list()` row: the song, and the player's part's label in brackets for
 * every take but a guitar one.
 * The row holds the instrument id, so renaming a label changes the text only, never which takes are named.
 * @param {{ title?: string|null, songId?: string|null, instrument?: string|null }} t its `instrument` is an
 *   Instrument id, or null when the take is unreadable
 */
export const songCell = (t) => {
  const id = /** @type {import('../contracts/types.js').Instrument|null|undefined} */ (t.instrument);
  return `${t.title || (t.songId ?? '').slice(0, 12)}${id && id !== 'guitar' ? ` (${INSTRUMENT_LABELS[id]})` : ''}`;
};
/** JSON.parse that turns the worker's "Infinity"/"NaN" strings back into numbers. @param {string} t */
const parseDetail = (t) => {
  try {
    return JSON.parse(t, (_k, v) => (typeof v === 'string' && /^(-?Infinity|NaN)$/.test(v) ? Number(v) : v));
  } catch {
    return null;
  }
};

/** The tag variant of each self-test status. */
const STATUS_VARIANT = Object.freeze({
  Passed: 'success', Failed: 'danger', 'Running…': 'neutral', Refused: 'warning', Measured: 'brand',
});

/**
 * Show a self-test status as a wa-tag in its cell, reused as the status changes. A wa-badge would add a live region,
 * and the announcer already speaks the outcome.
 * @param {HTMLElement} cell @param {string} status
 */
function showStatus(cell, status) {
  let tag = /** @type {any} */ (cell.querySelector('wa-tag'));
  if (!tag) {
    tag = cell.ownerDocument.createElement('wa-tag');
    tag.setAttribute('size', 'xs');
    tag.setAttribute('appearance', 'filled');
    cell.replaceChildren(tag);
  }
  tag.setAttribute('variant', /** @type {any} */ (STATUS_VARIANT)[status] ?? 'neutral');
  setText(tag, status);
}

/** Self-test rows of this page (the module is shared by the app and scripted runs). @type {HTMLElement|null} */
let rowsEl = null;
/** @type {HTMLTemplateElement|null} */
let rowTpl = null;
let rowSeq = 0;
/** Whether a self-test job is queued or running. */
let selftestBusy = false;

/**
 * Append a self-test row and return a setter for it.
 * @param {string} name
 * @returns {(f: {status?: string, result?: string, detail?: string}) => void}
 */
function addRow(name) {
  if (!rowsEl || !rowTpl) return () => {};
  const tr = /** @type {HTMLElement} */ (/** @type {DocumentFragment} */ (rowTpl.content.cloneNode(true)).firstElementChild);
  tr.id = `selftest-row-${++rowSeq}`;
  tr.dataset.selftest = name;
  const field = (/** @type {string} */ k) => /** @type {HTMLElement} */ (tr.querySelector(`[data-field="${k}"]`));
  field('name').textContent = name;
  rowsEl.append(tr);
  return ({ status, result, detail }) => {
    if (status !== undefined) { showStatus(field('status'), status); tr.dataset.status = status; }
    if (result !== undefined) field('result').textContent = result;
    if (detail !== undefined) field('detail').textContent = detail;
  };
}

/**
 * The open song's mix as a Pcm (for the separation self-tests), or null (the worker then uses a synthetic signal).
 * @param {any} ctx
 */
async function openSongMix(ctx) {
  const s = ctx.services.session;
  const m = s?.manifest;
  if (!m?.songId) return null;
  try {
    const buf = await opfs.readFile(songPaths(m.songId).mix);
    return { pcm: pcmFromS16(buf, m.frames, 2), title: m.title ?? m.songId.slice(0, 12) };
  } catch (e) {
    console.warn('bench: could not read the open song’s mix; the self-test uses a synthetic signal', e);
    return null;
  }
}

/**
 * Run one self-test and show its rows. Refused (one row with the reason) while an import runs, and where the memory
 * holds neither the models of a computer nor a second copy of the stems.
 * @param {any} ctx AppContext
 * @param {string} name one of SELFTESTS
 * @param {{ plan?: {threads: number[], models?: string[], backends?: string[], rows?: {models: string[], backends: string[]}[], segments: number},
 *           variants?: string[] }} [opts] plan: the benchmark matrix (default BENCHMARK_PLAN); variants: Tier B variants
 * @returns {Promise<{ ok: boolean, refused?: string, rows: any[] }>}
 */
export async function runSelftest(ctx, name, opts = {}) {
  if (!SELFTESTS.includes(name)) throw new RangeError(`runSelftest: unknown self-test ${name}`);
  const importer = ctx.services.importer;
  const running = (importer?.jobs?.() ?? []).filter((/** @type {any} */ j) => ['queued', 'running', 'paused', 'cancelling'].includes(j.status));
  const title = /** @type {any} */ (TITLES)[name] ?? name;
  const refused = getDevice().limits.light ? 'This device has too little memory for the self-tests.'
    : running.length ? 'An import is running: wait until it has finished.'
      : selftestBusy ? 'Another self-test is running.' : null;
  if (refused) {
    addRow(title)({ status: 'Refused', result: '—', detail: refused });
    ctx.announce?.(`${title}: ${refused}`);
    return { ok: false, refused, rows: [] };
  }
  selftestBusy = true;
  try {
    const job = async (/** @type {{signal?: AbortSignal}} */ { signal } = {}) => {
      if (name === 'benchmark') return benchmark(ctx, opts.plan ?? BENCHMARK_PLAN, signal);
      if (name === 'tier-b') return tierBInApp(ctx, opts.variants, title);
      return separationSelftest(ctx, name, title, signal);
    };
    const res = importer?.exclusive ? await importer.exclusive(`Self-test: ${title}`, job) : await job({});
    ctx.announce?.(`${title}: ${res.ok ? 'done' : 'failed'}.`);
    return res;
  } finally {
    selftestBusy = false;
  }
}

/**
 * sep/selftest in a fresh separation worker on the open song's mix (or the worker's synthetic signal).
 * @param {any} ctx @param {string} name @param {string} title @param {AbortSignal|undefined} signal
 */
async function separationSelftest(ctx, name, title, signal) {
  const set = addRow(title);
  set({ status: 'Running…', result: '', detail: '' });
  const mix = await openSongMix(ctx);
  const w = freshWorker('separation');
  try {
    const init = await w.call(OP.SEP_INIT, { policy: 'auto', modelSource: modelSource(), numThreads: ORT_THREADS }, signal ? { signal } : undefined);
    const { results } = await w.call(OP.SEP_SELFTEST, { tests: [name], ...(mix ? { pcm: mix.pcm } : {}) }, signal ? { signal } : undefined);
    const r = results[0];
    const d = parseDetail(r.detail) ?? {};
    const on = mix ? `on “${mix.title}”` : 'on a synthetic signal';
    let detail;
    let result;
    if (name === SEP_SELFTEST.ISTFT) {
      result = `${Number(r.metric).toExponential(2)} ${r.unit}`;
      detail = `${on}; Nyquist bin kept (the pass/fail check) ${Number(d.nyquistKept).toExponential(2)}; dropped as _spec does ${Number(d.nyquistDropped).toExponential(2)} (information)`;
    } else if (name === SEP_SELFTEST.GPU_VS_CPU) {
      result = `${Number(r.metric).toFixed(1)} ${r.unit}`;
      const raw = Array.isArray(d.perRunRaw) ? d.perRunRaw.flat().filter(Number.isFinite) : [];
      detail = `${on}; ${init.backend}; floored per-stem minimum ${Number(r.metric).toFixed(1)} dB, plain minimum ${raw.length ? Math.min(...raw).toFixed(1) : '—'} dB; repeat ${Number(d.repeatDb).toFixed(1)} dB`;
    } else {
      result = `${Number(r.metric).toFixed(1)} ${r.unit}`;
      detail = `${on}; ${d.ep ?? init.backend}; per stem ${(d.perStem ?? []).map((/** @type {number} */ v) => v.toFixed(1)).join(', ')} dB`;
    }
    set({ status: r.ok ? 'Passed' : 'Failed', result, detail });
    return { ok: Boolean(r.ok), rows: [{ name, ok: r.ok, metric: r.metric, unit: r.unit, detail: r.detail, backend: init.backend }] };
  } catch (e) {
    set({ status: 'Failed', result: '—', detail: messageOf(e) });
    return { ok: false, rows: [{ name, ok: false, error: messageOf(e) }] };
  } finally {
    terminateWorker('separation');
  }
}

/**
 * The separation benchmark: one fresh worker per thread count (ORT fixes its thread count per worker), each
 * running `sep/benchmark` for the plan's models × backends; one result row per (threads, model, backend).
 * @param {any} ctx @param {any} plan @param {AbortSignal|undefined} signal
 */
async function benchmark(ctx, plan, signal) {
  const groups = plan.rows ?? [{ models: plan.models, backends: plan.backends }];
  const mix = await openSongMix(ctx);
  const rows = [];
  let ok = true;
  for (const threads of plan.threads) {
    const w = freshWorker('separation');
    try {
      const init = await w.call(OP.SEP_INIT, { policy: 'auto', modelSource: modelSource(), numThreads: threads }, signal ? { signal } : undefined);
      for (const g of groups) {
        const res = await w.call(OP.SEP_BENCHMARK, { models: g.models, backends: g.backends, segments: plan.segments, ...(mix ? { pcm: mix.pcm } : {}) }, signal ? { signal } : undefined);
        for (const r of res.rows) {
          const set = addRow(`${/** @type {any} */ (TITLES).benchmark}: ${r.modelId}, ${r.backend}, ${r.threads} threads`);
          if (r.error || !Number.isFinite(r.msPerSegment)) {
            ok = false;
            set({ status: 'Failed', result: '—', detail: String(r.error ?? 'no timing') });
          } else {
            set({
              status: 'Measured',
              result: `${Math.round(r.msPerSegment)} ms per segment · RTF ${r.rtf.toFixed(3)}`,
              detail: `${r.segments} segments of ${r.hopS?.toFixed?.(2) ?? '?'} s ${mix ? `of “${mix.title}”` : '(synthetic signal)'}; session ${Math.round(r.msSessionCreate)} ms; run ${Math.round(r.msRun)} ms, DSP ${Math.round(r.msDsp)} ms, input ${Math.round(r.msInput)} ms per segment; worker ${init.backend}, ${init.ortThreads ?? threads} ORT threads`,
            });
          }
          rows.push({ ...r, workerThreads: init.ortThreads ?? null });
        }
      }
    } catch (e) {
      ok = false;
      addRow(`${/** @type {any} */ (TITLES).benchmark}: ${threads} threads`)({ status: 'Failed', result: '—', detail: messageOf(e) });
      rows.push({ threads, error: messageOf(e) });
    } finally {
      terminateWorker('separation');
    }
  }
  return { ok, rows };
}

/**
 * Tier B on the open song (report-only, §10.4): the song's own follower reference of the player's part against its
 * instrument stem re-rendered, warped, corrupted and mixed with the other stems' bleed. In the app the live signal
 * comes from the separated stem the reference was computed from (a near-identity case; the test page uses the
 * truth stem). Most parts play from the first bars, so the follower's bleed estimate comes from the exact
 * instrument-muted mic (`bleedFrom: 'muted'`), not from the mic's first seconds. Refused, with the reason shown as
 * `refused`, without an open song or when a take could not follow the part either (`partOfSession`).
 * @param {any} ctx @param {string[]|undefined} variants @param {string} title
 * @returns {Promise<{ ok: boolean, refused?: string, rows: any[] }>}
 */
async function tierBInApp(ctx, variants, title) {
  const set = addRow(title);
  const s = ctx.services.session;
  const m = s?.manifest;
  /** @param {string} refused */
  const refuse = (refused) => {
    set({ status: 'Refused', result: '—', detail: refused });
    return { ok: false, refused, rows: [] };
  };
  if (!m || !s.loaded || !s.grid) return refuse('Open a song first: Tier B uses its reference and stems.');
  // The part a take would follow, refused for the same reasons (D31: a stem that holds almost none of it).
  const { modelId, instrument, stem: inst, refusal } = partOfSession(s);
  if (refusal === 'part-missing') return refuse(/** @type {string} */ (takeText('part-missing', instrument)));
  if (refusal === 'no-reference') return refuse(`This song’s ${PART_NOUNS[instrument]} reference is not ready yet.`);
  set({ status: 'Running…', result: '', detail: 'loading the stems' });
  try {
    const { tierB } = await import('../bench/warp-render.js');
    const stems = stemsForModel(modelId);
    /** @type {Record<string, any>} */
    const targets = {};
    for (const st of stems) targets[st] = createPcm(m.frames, 2, SAMPLE_RATE);
    await getWorker('io').call(OP.IO_LOAD_STEMS, { paths: songPaths(m.songId).stems(modelId), frames: m.frames, targets });
    const views = (/** @type {any} */ p) => p.channels.map((/** @type {SharedArrayBuffer} */ b) => Float32Array.from(new Float32Array(b, 0, m.frames)));
    const stem = monoMean(views(targets[inst]));
    const others = stems.filter((st) => st !== inst).map((st) => monoMean(views(targets[st])));
    const ref = decodeRef(await opfs.readFile(songPaths(m.songId).followerRef(SAMPLE_RATE, modelId, inst)));
    const grid = s.grid;
    const secs = grid.sections ?? [];
    const bars = Array.from({ length: grid.nBars }, (_, i) => ({ start: grid.barStart(i), end: grid.barEnd(i) }));
    const equivalence = formEquivalence(secs, { bars });
    // A jump back over a repeated section: the end of the first section whose group comes back later.
    const rep = secs.find((/** @type {any} */ a, /** @type {number} */ i) => secs.slice(i + 1).some((/** @type {any} */ b) => b.group && b.group === a.group));
    const want = variants ?? (rep ? ['drift', 'step', 'jump-cued', 'jump-uncued'] : ['drift', 'step']);
    const jump = rep ? { cutX: grid.barStart(rep.endBar), landX: grid.barStart(rep.startBar), cutBar: rep.endBar, landBar: rep.startBar } : null;
    const res = await tierB({
      ref, grid: grid.toFollowerGrid(), stem, others, durationS: m.durationS,
      beatOf: (/** @type {number} */ x) => { const b = grid.beatAt(x); return b.beat + b.frac; },
      beatLen: (/** @type {number} */ x) => grid.beatLenAt(Math.max(0, Math.min(x, grid.duration - 1e-3))),
      equivalence, jump: /** @type {any} */ (jump), variants: want, bleedFrom: 'muted',
      onProgress: (/** @type {string} */ msg) => set({ detail: msg }),
    });
    set({ status: 'Measured', result: `stretcher offset ${(res.offset.offsetS * 1000).toFixed(2)} ms`, detail: `report-only; live = this song’s ${inst} stem (separated) re-rendered; ${want.length} variants below` });
    const rows = [];
    for (const [vname, v] of Object.entries(res.variants)) {
      const a = v.alignment;
      const rec = v.recover?.events?.[0];
      addRow(`${title}: ${vname}`)({
        status: 'Measured',
        result: `median ${msText(a.median)} · ≤ 100 ms ${pctText(a.pct100)} · ≤ 1 beat ${pctText(a.pctBeat)}`,
        detail: `${v.frames} frames; p95 ${msText(a.p95)}; lost ${pctText(a.lostRate * 100, 1)}; relocations ${v.relocations}${rec ? `; recovery ${Number.isFinite(rec.recoverS) ? `${rec.recoverS.toFixed(2)} s` : 'none'}` : ''}; tempo ${pctText(v.tempo.medianPct, 1)}`,
      });
      rows.push({ variant: vname, ...v });
    }
    return { ok: true, rows };
  } catch (e) {
    set({ status: 'Failed', result: '—', detail: messageOf(e) });
    return { ok: false, rows: [] };
  }
}

/**
 * Draw an error series (ms against capture time) with ±1 beat and ±100 ms guides.
 * @param {HTMLCanvasElement} canvas @param {{t: number[], e: number[], beat: number[]}|null} plot
 */
function drawPlot(canvas, plot) {
  const dpr = globalThis.devicePixelRatio || 1;
  const cssW = Math.max(200, canvas.clientWidth || canvas.parentElement?.clientWidth || 600);
  // The height is the stylesheet's (#error-plot block-size); 176 px is that size at the default font size.
  const cssH = canvas.clientHeight || 176;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  const g = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, cssW, cssH);
  const scope = canvas.parentElement ?? document.body;
  const fg = tokenColor(scope, '--wa-color-text-normal');
  const muted = tokenColor(scope, '--wa-color-surface-border');
  const accent = tokenColor(scope, '--wa-color-brand-fill-loud');
  if (!plot || !plot.t.length) return;
  const t0 = plot.t[0];
  const t1 = plot.t[plot.t.length - 1];
  const beat = plot.beat.length ? plot.beat[Math.floor(plot.beat.length / 2)] : 0.5;
  const limMs = Math.min(2000, Math.max(250, 1.2 * beat * 1000, ...plot.e.map((v) => Math.min(2000, Math.abs(v) * 1000))));
  const pad = 4;
  const x = (/** @type {number} */ t) => pad + ((t - t0) / Math.max(1e-6, t1 - t0)) * (cssW - 2 * pad);
  const y = (/** @type {number} */ ms) => cssH / 2 - (Math.max(-limMs, Math.min(limMs, ms)) / limMs) * (cssH / 2 - pad);
  g.lineWidth = 1;
  g.strokeStyle = muted;
  for (const v of [-beat * 1000, -100, 0, 100, beat * 1000]) {
    g.setLineDash(v === 0 ? [] : [4, 4]);
    g.beginPath();
    g.moveTo(pad, y(v));
    g.lineTo(cssW - pad, y(v));
    g.stroke();
  }
  g.setLineDash([]);
  g.fillStyle = accent;
  for (let i = 0; i < plot.t.length; i++) g.fillRect(x(plot.t[i]) - 1, y(plot.e[i] * 1000) - 1, 2, 2);
  g.fillStyle = fg;
  // The canvas carries the page's small text size class, so the label is set in the page's own font.
  g.font = getComputedStyle(canvas).font || '11px sans-serif';
  g.fillText(`±${Math.round(limMs)} ms`, pad + 2, 12);
}

/**
 * Bind the bench view.
 * @param {any} ctx AppContext
 */
export function mount(ctx) {
  const $ = (/** @type {string} */ id) => /** @type {any} */ (document.getElementById(id));
  const view = $('bench');
  if (!view) return;
  const takes = ctx.services.takes ?? null;
  const { store, bus } = ctx;
  const takeCard = $('take-card');
  const resultsCard = $('results-card');
  const selftests = $('selftests');
  rowsEl = $('selftest-rows');
  rowTpl = $('tpl-selftest-row');

  /** A non-fatal error alert. @param {string} message @param {unknown} [detail] */
  const fail = (message, detail) => emit(bus, EV.ERROR, { message, detail: detail instanceof Error ? detail : detail === undefined ? undefined : String(detail), fatal: false });

  // ---- the pace of the separations on this device
  const paceRows = $('rung-times');
  function renderPace() {
    if (!paceRows) return;
    const times = rungTimes(readLog());
    paceRows.closest('table').hidden = !times.length;
    paceRows.replaceChildren(...times.map(({ modelId, backend, s, at }) => {
      const tr = document.createElement('tr');
      const name = document.createElement('th');
      name.scope = 'row';
      name.textContent = `${stemsForModel(/** @type {any} */ (modelId)).length} stems, ${backend === 'webgpu' ? 'graphics processor' : 'processor'}`;
      tr.append(name, ...[s.toFixed(1), new Date(at).toLocaleDateString()].map((text) => {
        const td = document.createElement('td');
        td.textContent = text;
        return td;
      }));
      return tr;
    }));
  }
  on(bus, EV.IMPORT_DONE, (/** @type {any} */ d) => {
    const { modelId, backend, segmentsRun, seconds } = d?.separation ?? {};
    if (!segmentsRun) return;
    note(PACE_EVENT, { modelId, backend, segments: segmentsRun, s: Number((seconds / segmentsRun).toFixed(2)) });
    renderPace();
  });
  renderPace();

  // ---- self-tests
  if (selftests) {
    selftests.hidden = false;
    selftests.addEventListener('click', (/** @type {MouseEvent} */ e) => {
      const b = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (e.target).closest?.('wa-button[data-selftest]'));
      if (!b) return;
      const name = /** @type {string} */ (b.dataset.selftest);
      // A spinner, not `loading`: a loading button swallows clicks, and a second click must still reach runSelftest
      // to give its "Refused" row. Each click owns its spinner, so a refused click leaves the running one in place.
      const spinner = document.createElement('wa-spinner');
      spinner.slot = 'end';
      b.append(spinner);
      runSelftest(ctx, name).catch((err) => fail(`Self-test ${name} could not run: ${messageOf(err)}`, err)).finally(() => spinner.remove());
    });
  }

  if (!takes) return; // the take store is not installed: the self-tests still work
  takeCard.hidden = false;
  resultsCard.hidden = false;

  // ---- record a take
  const form = $('take-form');
  const songSel = $('take-song');
  const modeGroup = $('take-mode');
  const rateSel = $('take-rate');
  const recordBtn = $('take-record');
  const progress = $('take-progress');
  const readout = $('take-readout');

  /** Fill the song list: the kept choice, else the open song, else the first; the placeholder shows with none. */
  async function fillSongs() {
    const lib = (store.get('library') ?? []).filter((/** @type {any} */ s) => s.status === 'ready' || s.songId === store.get('song')?.songId);
    const open = store.get('song')?.songId ?? '';
    const keep = songSel.value || open;
    const items = lib.map((/** @type {any} */ s) => ({ value: s.songId, label: s.title || s.songId.slice(0, 12) }));
    const has = (/** @type {string} */ id) => items.some((i) => i.value === id);
    await setOptions(songSel, items, has(keep) ? keep : (has(open) ? open : items[0]?.value ?? null));
  }
  const refill = () => {
    fillSongs().then(syncForm, (e) => console.warn('bench: the song list could not be filled', e));
  };
  const mode = () => /** @type {'fixed'|'follow'} */ (modeGroup.value || 'fixed');
  function syncForm() {
    const st = takes.status;
    rateSel.disabled = mode() !== 'fixed' || st.recording;
    for (const el of form.querySelectorAll('wa-select, wa-radio-group, wa-button')) if (el !== rateSel) el.disabled = st.recording || st.busy;
    // After the blanket line: an empty song list stays disabled, and the record button usable, to stop the take.
    if (!songSel.querySelector('wa-option')) songSel.disabled = true;
    setText(recordBtn, st.recording ? 'Stop take' : 'Record take');
    recordBtn.disabled = st.busy || (!st.recording && !songSel.value);
    recordBtn.loading = st.busy;
  }
  refill();
  store.subscribe('library', refill);
  store.subscribe('song', refill);
  form.addEventListener('change', () => syncForm());
  songSel.addEventListener('change', () => syncForm());

  recordBtn.addEventListener('click', async () => {
    const st = takes.status;
    try {
      if (st.recording) {
        const res = await takes.stop();
        const a = res.score?.alignment;
        setText(readout, a ? `Saved. Median error ${msText(a.median)}, ${pctText(a.pct100)} within 100 ms, over ${res.score.frames} frames.` : `Saved. ${res.score?.error ?? ''}`);
        setProgress(progress, 1);
        await renderResults(res.takeId);
      } else {
        setText(readout, 'Starting…');
        await takes.record({ songId: songSel.value, mode: mode(), rate0: Number(rateSel.value) || 1 });
      }
    } catch (e) {
      if (e instanceof TakeError) {
        setText(readout, e.message);
        ctx.announce?.(e.message);
      } else {
        setText(readout, `The take failed: ${messageOf(e)}`);
        fail(`The take failed: ${messageOf(e)}`, e);
      }
    } finally {
      syncForm();
    }
  });

  // Live readout while recording and the bench shows.
  let raf = /** @type {number|null} */ (null);
  function frame() {
    raf = null;
    const lv = takes.live();
    if (!lv || view.hidden) return;
    const u = lv.last;
    const state = u ? { TRACK: 'locked on', SETTLE: 'listening', SILENT: 'waiting for you', LOST: 'lost', IDLE: 'idle' }[/** @type {string} */ (u.state)] ?? u.state : 'listening';
    const err = lv.errS === null ? '' : ` · error ${msText(lv.errS)}`;
    setText(readout, `Recording ${fmtTime(lv.elapsedS, 0)} · song ${fmtTime(lv.x, 0)} · follower ${state}${err}`);
    setProgress(progress, lv.durationS ? lv.x / lv.durationS : 0);
    raf = requestAnimationFrame(frame);
  }
  const kick = () => { if (raf === null && takes.status.recording && !view.hidden) raf = requestAnimationFrame(frame); };
  takes.onChange(() => { syncForm(); kick(); });
  onViewChange(() => kick());
  syncForm();

  // ---- results
  const rows = $('results-rows');
  const tpl = $('tpl-result-row');
  const detail = $('result-detail');
  const plotCanvas = $('error-plot');
  /** @type {any} */
  let shownPlot = null;
  onThemeChange(() => { if (shownPlot) setTimeout(() => drawPlot(plotCanvas, shownPlot), 300); });

  /** @param {Record<string, string>} entries */
  function showDetail(entries) {
    detail.replaceChildren(...Object.entries(entries).map(([k, v]) => readoutRow(document, k, v)));
  }

  /** @param {any} score */
  function scoreEntries(score) {
    const a = score?.alignment;
    if (!a) return { Score: score?.error ?? 'not scored' };
    const ladder = Object.entries(a.ladder ?? {}).map(([k, v]) => `${k} ms ${pctText(/** @type {number} */ (v), 1)}`).join(', ');
    const beats = Object.entries(a.beatTol ?? {}).sort((p, q) => Number(p[0]) - Number(q[0])).map(([k, v]) => `${k} beat ${pctText(/** @type {number} */ (v), 1)}`).join(', ');
    /** @type {Record<string, string>} */
    const out = {
      'Ground truth': score.gtSource === 'fixed' ? 'fixed rate: what you heard, a(t − round trip) (±35 ms human timing)' : 'offline alignment of the take with the reference (silver)',
      Frames: String(score.frames),
      'Median error': msText(a.median, 1),
      'Mean error (AAE)': msText(a.mean, 1),
      '95th percentile': msText(a.p95, 1),
      Worst: msText(a.max, 1),
      Bias: msText(a.bias, 1),
      'Within 50 ms / 100 ms / 1 beat': `${pctText(a.pct50, 1)} / ${pctText(a.pct100, 1)} / ${pctText(a.pctBeat, 1)}`,
      Ladder: ladder,
      'Beat tolerances': beats,
      'AAE / MAE without errors over 2 s': `${msText(a.aae, 1)} / ${msText(a.mae, 1)}`,
      'Lock lost (over 2 s)': pctText(a.lostRate * 100, 1),
      'Tempo error': `median ${pctText(score.tempo?.medianPct, 2)}, RMS ${pctText(score.tempo?.rmsPct, 2)}${score.tempo?.lagS !== null && score.tempo?.lagS !== undefined ? `, lag ${score.tempo.lagS.toFixed(1)} s` : ''}`,
      Relocations: `${score.relocations}${score.falseRelocationsPerHour !== null && score.falseRelocationsPerHour !== undefined ? ` (${score.falseRelocationsPerHour.toFixed(1)} per hour, no jumps in the take)` : ''}`,
    };
    if (score.recover) out['Time to recover'] = score.recover.events.map((/** @type {any} */ e) => `${Number.isFinite(e.recoverS) ? `${e.recoverS.toFixed(2)} s` : 'not recovered'} (100 ms: ${Number.isFinite(e.recover100S) ? `${e.recover100S.toFixed(2)} s` : 'no'})`).join('; ');
    if (score.asynchrony) out['Asynchrony (closed loop)'] = `median |A| ${msText(score.asynchrony.medianAbs, 1)}, mean ${msText(score.asynchrony.mean, 1)}, within 30 / 50 ms ${pctText(score.asynchrony.pct30)} / ${pctText(score.asynchrony.pct50)}`;
    if (score.controller) out.Controller = `rate jitter ${score.controller.rateJitter.toFixed(4)}, ${score.controller.seeksPerMin.toFixed(1)} seeks per minute, κ̂ drift ${pctText(score.controller.kappaDriftPct, 2)} over ${Math.round(score.controller.kappaDriftWindowS)} s, ${score.controller.timeC0S.toFixed(1)} s with confidence 0`;
    if (score.latency) out.Latency = `round trip ${score.latency.rttMs?.toFixed?.(2)} ms ± ${score.latency.jitterMs?.toFixed?.(2)} (${score.latency.method}); browser reports ${score.latency.reportedMs?.toFixed?.(1)} ms`;
    if (score.audio) out['Audio health'] = `${score.audio.underrunEvents ?? '—'} underruns, ${score.audio.droppedSlots ?? '—'} dropped capture slots, ${score.audio.gaps} gaps`;
    return out;
  }

  /** @param {string} takeId */
  async function show(takeId) {
    const { score, plot } = await takes.score(takeId, { write: false });
    shownPlot = plot;
    drawPlot(plotCanvas, plot);
    showDetail({ Take: takeId, ...scoreEntries(score) });
  }

  /** @param {string} [focusTake] a take to show afterwards */
  async function renderResults(focusTake) {
    let list = [];
    try {
      list = await takes.list();
    } catch (e) {
      fail(`The takes could not be listed: ${messageOf(e)}`, e);
      return;
    }
    const trs = list.map((/** @type {any} */ t) => {
      const tr = /** @type {HTMLElement} */ (tpl.content.cloneNode(true).firstElementChild);
      tr.dataset.take = t.takeId;
      const f = (/** @type {string} */ k) => /** @type {HTMLElement} */ (tr.querySelector(`[data-field="${k}"]`));
      const a = t.score?.alignment;
      f('take').textContent = `${t.takeId}${t.complete ? (t.invalid ? ` (${t.invalid})` : '') : ' (incomplete)'}`;
      f('song').textContent = songCell(t);
      f('recorded').textContent = t.createdAt ? new Date(t.createdAt).toLocaleString() : '—';
      f('median').textContent = a ? msText(a.median) : '—';
      f('p95').textContent = a ? msText(a.p95) : '—';
      f('worst').textContent = a ? msText(a.max) : '—';
      f('lost').textContent = a ? fmtPct(a.lostRate, 1) : '—';
      f('tempo').textContent = t.score?.tempo ? pctText(t.score.tempo.medianPct, 2) : '—';
      // The group names the take once ("Take <id>, Show"); each button keeps its short visible name.
      /** @type {any} */ (tr.querySelector('wa-button-group')).label = `Take ${t.takeId}`;
      for (const b of tr.querySelectorAll('wa-button[data-action]')) {
        /** @type {HTMLElement} */ (b).dataset.take = t.takeId;
        /** @type {any} */ (b).disabled = !t.complete;
      }
      return tr;
    });
    rows.replaceChildren(...trs);
    if (focusTake) await show(focusTake).catch((e) => fail(`The take could not be scored: ${messageOf(e)}`, e));
  }

  rows.addEventListener('click', async (/** @type {MouseEvent} */ e) => {
    const b = /** @type {any} */ (/** @type {HTMLElement} */ (e.target).closest?.('wa-button[data-action]'));
    if (!b?.dataset.take) return;
    const takeId = b.dataset.take;
    // `loading` swallows further clicks on this button until the action settles, which is wanted here.
    b.loading = true;
    try {
      if (b.dataset.action === 'show') await show(takeId);
      else if (b.dataset.action === 'replay') {
        const r = await replayTake(takeId);
        const a = r.metrics?.alignment;
        await show(takeId);
        detail.append(
          readoutRow(document, 'Replay', r.identical ? `identical to the recording (${r.compared} updates, ${Math.round(r.ms)} ms)` : `differs from the recording at update ${r.firstDiff?.index} (${r.compared} compared)`),
          readoutRow(document, 'Replay median error', a ? `${msText(a.median, 1)}, ${pctText(a.pct100, 1)} within 100 ms` : '—'),
        );
        ctx.announce?.(r.identical ? 'Replay identical to the recording.' : 'Replay differs from the recording.');
      } else if (b.dataset.action === 'export') {
        const { name, text } = await takes.exportJson(takeId);
        const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.hidden = true;
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
      }
    } catch (err) {
      fail(`The take action failed: ${messageOf(err)}`, err);
    } finally {
      b.loading = false;
    }
  });
  takes.onChange((/** @type {any} */ s) => { if (!s.recording && !s.busy) renderResults().catch(() => {}); });
  renderResults().catch(() => {});
}
