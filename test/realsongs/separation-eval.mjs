// Real-song suite (fix round 4, T5): separation quality against the truth stems.
//
// A Node port of the real-song evaluation script used in fix round 3 (`sep_eval.py`, numpy), restated as
// streaming accumulators so a whole song never has to be in memory:
// - SDR per truth stem (whole song, both channels) and the median of 1 s window SDRs (windows where the truth
//   stem is within 40 dB of its loudest window). Separated stems map to truth stems by name; the player's
//   instrument maps to the model's instrument stem (`instrumentStem`), and a truth stem the model has no stem
//   for (keys) maps to the sum of `other` and `piano`.
// - Leakage: per frequency bin, a least-squares projection (STFT 4096 / hop 2048, symmetric Hann, both
//   channels) of every separated stem onto the five truth stems; "truth stem s in separated stem m" is the
//   energy of s's component, in dB re s's own energy.
// - Leftover instrument when "your part" is muted: the same projection of the sum of every separated stem
//   except the instrument stem; its instrument component in dB re the instrument's truth energy.
// - Sum of the separated stems against the mix (the model is not constrained to sum to its input).

import fs from 'node:fs';
import path from 'node:path';
import { RealFFT } from '../../js/dsp/fft.js';
import { instrumentStem } from '../../js/contracts/stems.js';
import { openS16, openWav, sumSource } from './audio-io.mjs';

/** STFT size and hop of the leakage projection. */
export const PROJ_NFFT = 4096;
export const PROJ_HOP = 2048;
/** Window length of the framewise SDR (s). */
export const SDR_WINDOW_S = 1;

/** @param {number} num @param {number} den */
const db = (num, den) => 10 * Math.log10(num / (den + 1e-20) + 1e-20);

/**
 * SDR in dB: 10·log10(Σ ref² / Σ (ref − est)²).
 * @param {number} refEnergy
 * @param {number} errEnergy
 */
export function sdrDb(refEnergy, errEnergy) {
  return db(refEnergy, errEnergy);
}

/** Symmetric Hann window (numpy.hanning). @param {number} n */
export function hanningSym(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  return w;
}

/**
 * Solve the K×K complex system G·x = b in place (Gaussian elimination with partial pivoting).
 * `G` is row-major interleaved complex (re, im) of length 2K², `b` interleaved complex of length 2K.
 * @param {Float64Array} G
 * @param {Float64Array} b
 * @param {number} K
 * @returns {Float64Array} x (interleaved complex)
 */
export function solveComplex(G, b, K) {
  const a = Float64Array.from(G);
  const x = Float64Array.from(b);
  for (let c = 0; c < K; c++) {
    let p = c;
    let best = -1;
    for (let r = c; r < K; r++) {
      const m = Math.hypot(a[2 * (r * K + c)], a[2 * (r * K + c) + 1]);
      if (m > best) {
        best = m;
        p = r;
      }
    }
    if (p !== c) {
      for (let j = 0; j < K; j++) {
        for (let q = 0; q < 2; q++) {
          const t = a[2 * (c * K + j) + q];
          a[2 * (c * K + j) + q] = a[2 * (p * K + j) + q];
          a[2 * (p * K + j) + q] = t;
        }
      }
      for (let q = 0; q < 2; q++) {
        const t = x[2 * c + q];
        x[2 * c + q] = x[2 * p + q];
        x[2 * p + q] = t;
      }
    }
    const pr = a[2 * (c * K + c)];
    const pi = a[2 * (c * K + c) + 1];
    const pd = pr * pr + pi * pi;
    for (let r = c + 1; r < K; r++) {
      const nr = a[2 * (r * K + c)];
      const ni = a[2 * (r * K + c) + 1];
      // f = a[r][c] / a[c][c]
      const fr = (nr * pr + ni * pi) / pd;
      const fi = (ni * pr - nr * pi) / pd;
      for (let j = c; j < K; j++) {
        const cr = a[2 * (c * K + j)];
        const ci = a[2 * (c * K + j) + 1];
        a[2 * (r * K + j)] -= fr * cr - fi * ci;
        a[2 * (r * K + j) + 1] -= fr * ci + fi * cr;
      }
      const br = x[2 * c];
      const bi = x[2 * c + 1];
      x[2 * r] -= fr * br - fi * bi;
      x[2 * r + 1] -= fr * bi + fi * br;
    }
  }
  for (let r = K - 1; r >= 0; r--) {
    let sr = x[2 * r];
    let si = x[2 * r + 1];
    for (let j = r + 1; j < K; j++) {
      const ar = a[2 * (r * K + j)];
      const ai = a[2 * (r * K + j) + 1];
      sr -= ar * x[2 * j] - ai * x[2 * j + 1];
      si -= ar * x[2 * j + 1] + ai * x[2 * j];
    }
    const pr = a[2 * (r * K + r)];
    const pi = a[2 * (r * K + r) + 1];
    const pd = pr * pr + pi * pi;
    x[2 * r] = (sr * pr + si * pi) / pd;
    x[2 * r + 1] = (si * pr - sr * pi) / pd;
  }
  return x;
}

/**
 * Least-squares leakage projection, streamed over STFT frames.
 * `truth` are the K reference sources, `targets` the signals to project (name → source).
 * @param {{ truth: import('./audio-io.mjs').BlockSource[], targets: Record<string, import('./audio-io.mjs').BlockSource>,
 *   nfft?: number, hop?: number, blockFrames?: number }} p
 * @returns {{ contrib: Record<string, number[]>, resid: Record<string, number>, energy: Record<string, number>, truthEnergy: number[], frames: number }}
 *   `contrib[m][s]` = energy of truth s's least-squares component in target m; `resid[m]` = energy of the
 *   part of m no truth stem explains; `energy[m]` = m's own energy (all in STFT units)
 */
export function projectLeakage({ truth, targets, nfft = PROJ_NFFT, hop = PROJ_HOP, blockFrames = 128 }) {
  const K = truth.length;
  const names = Object.keys(targets);
  const M = names.length;
  const N = truth[0].frames;
  const C = truth[0].channels;
  const nb = (nfft >> 1) + 1;
  const nfr = N >= nfft ? 1 + Math.floor((N - nfft) / hop) : 0;
  const win = hanningSym(nfft);
  const fft = new RealFFT(nfft);
  const frame = new Float64Array(nfft);
  // Gram matrix per bin (upper triangle incl. diagonal, interleaved complex) and right-hand sides.
  const pairs = [];
  for (let i = 0; i < K; i++) for (let j = i; j < K; j++) pairs.push([i, j]);
  const P = pairs.length;
  const G = new Float64Array(nb * P * 2);
  const B = new Float64Array(M * nb * K * 2);
  const E = new Float64Array(M);
  const Tre = Array.from({ length: K }, () => new Float64Array(nb));
  const Tim = Array.from({ length: K }, () => new Float64Array(nb));
  const Xre = new Float64Array(nb);
  const Xim = new Float64Array(nb);
  const sources = [...truth, ...names.map((n) => targets[n])];
  for (let f0 = 0; f0 < nfr; f0 += blockFrames) {
    const f1 = Math.min(nfr, f0 + blockFrames);
    const start = f0 * hop;
    const count = (f1 - f0 - 1) * hop + nfft;
    const blocks = sources.map((s) => s.read(start, count));
    for (let f = f0; f < f1; f++) {
      const off = (f - f0) * hop;
      for (let c = 0; c < C; c++) {
        for (let i = 0; i < K; i++) {
          const x = blocks[i][c];
          for (let t = 0; t < nfft; t++) frame[t] = x[off + t] * win[t];
          fft.forward(frame, Tre[i], Tim[i]);
        }
        for (let p = 0; p < P; p++) {
          const [i, j] = pairs[p];
          const ar = Tre[i];
          const ai = Tim[i];
          const br = Tre[j];
          const bi = Tim[j];
          for (let k = 0, g = 2 * p; k < nb; k++, g += 2 * P) {
            // conj(T_i)·T_j
            G[g] += ar[k] * br[k] + ai[k] * bi[k];
            G[g + 1] += ar[k] * bi[k] - ai[k] * br[k];
          }
        }
        for (let m = 0; m < M; m++) {
          const x = blocks[K + m][c];
          for (let t = 0; t < nfft; t++) frame[t] = x[off + t] * win[t];
          fft.forward(frame, Xre, Xim);
          let e = 0;
          for (let k = 0; k < nb; k++) e += Xre[k] * Xre[k] + Xim[k] * Xim[k];
          E[m] += e;
          for (let i = 0; i < K; i++) {
            const ar = Tre[i];
            const ai = Tim[i];
            for (let k = 0, q = 2 * (m * nb * K + i); k < nb; k++, q += 2 * K) {
              B[q] += ar[k] * Xre[k] + ai[k] * Xim[k];
              B[q + 1] += ar[k] * Xim[k] - ai[k] * Xre[k];
            }
          }
        }
      }
    }
  }
  const truthEnergy = new Array(K).fill(0);
  /** @type {Record<string, number[]>} */
  const contrib = Object.fromEntries(names.map((n) => [n, new Array(K).fill(0)]));
  /** @type {Record<string, number>} */
  const resid = Object.fromEntries(names.map((n) => [n, 0]));
  const Gk = new Float64Array(2 * K * K);
  const Gr = new Float64Array(2 * K * K);
  const bk = new Float64Array(2 * K);
  for (let k = 0; k < nb; k++) {
    for (let p = 0; p < P; p++) {
      const [i, j] = pairs[p];
      const re = G[2 * (k * P + p)];
      const im = G[2 * (k * P + p) + 1];
      Gk[2 * (i * K + j)] = re;
      Gk[2 * (i * K + j) + 1] = im;
      Gk[2 * (j * K + i)] = re;
      Gk[2 * (j * K + i) + 1] = -im;
    }
    let tr = 0;
    for (let i = 0; i < K; i++) {
      tr += Gk[2 * (i * K + i)];
      truthEnergy[i] += Gk[2 * (i * K + i)];
    }
    Gr.set(Gk);
    const reg = 1e-9 * tr + 1e-12;
    for (let i = 0; i < K; i++) Gr[2 * (i * K + i)] += reg;
    for (let m = 0; m < M; m++) {
      for (let i = 0; i < K; i++) {
        bk[2 * i] = B[2 * (m * nb * K + k * K + i)];
        bk[2 * i + 1] = B[2 * (m * nb * K + k * K + i) + 1];
      }
      const x = solveComplex(Gr, bk, K);
      // contributions |x_i|²·G_ii; residual ‖X‖² − 2·Re(xᴴb) + xᴴGx is accumulated as the bin's correction
      let xb = 0;
      let xGx = 0;
      for (let i = 0; i < K; i++) {
        const xr = x[2 * i];
        const xi = x[2 * i + 1];
        contrib[names[m]][i] += (xr * xr + xi * xi) * Gk[2 * (i * K + i)];
        xb += xr * bk[2 * i] + xi * bk[2 * i + 1];
        let gr = 0;
        let gi = 0;
        for (let j = 0; j < K; j++) {
          const ar = Gk[2 * (i * K + j)];
          const ai = Gk[2 * (i * K + j) + 1];
          gr += ar * x[2 * j] - ai * x[2 * j + 1];
          gi += ar * x[2 * j + 1] + ai * x[2 * j];
        }
        xGx += xr * gr + xi * gi;
      }
      resid[names[m]] += xGx - 2 * xb;
    }
  }
  /** @type {Record<string, number>} */
  const energy = {};
  names.forEach((n, m) => {
    energy[n] = E[m];
    resid[n] += E[m];
  });
  return { contrib, resid, energy, truthEnergy, frames: nfr };
}

/**
 * Time-domain energies, streamed in windows: per pair (ref, est) Σ ref², Σ (ref − est)² over the whole
 * signal and per window.
 * @param {{ ref: import('./audio-io.mjs').BlockSource, est: import('./audio-io.mjs').BlockSource }[]} pairs
 * @param {number} win  window length in frames
 */
export function timeDomainEnergies(pairs, win) {
  const N = pairs[0].ref.frames;
  const res = pairs.map(() => ({ ref: 0, err: 0, est: 0, wRef: /** @type {number[]} */ ([]), wErr: /** @type {number[]} */ ([]) }));
  const nWin = Math.floor(N / win);
  for (let s = 0; s < N; s += win) {
    const n = Math.min(win, N - s);
    pairs.forEach((p, q) => {
      const r = p.ref.read(s, n);
      const e = p.est.read(s, n);
      let er = 0;
      let ee = 0;
      let es = 0;
      for (let c = 0; c < r.length; c++) {
        for (let i = 0; i < n; i++) {
          const a = r[c][i];
          const b = e[c][i];
          er += a * a;
          es += b * b;
          ee += (a - b) * (a - b);
        }
      }
      const o = res[q];
      o.ref += er;
      o.err += ee;
      o.est += es;
      if (s / win < nWin) {
        o.wRef.push(er);
        o.wErr.push(ee);
      }
    });
  }
  return res;
}

/**
 * Median window SDR over windows whose reference energy is within 40 dB of the loudest window.
 * @param {number[]} wRef
 * @param {number[]} wErr
 */
export function medianWindowSdr(wRef, wErr) {
  const mx = Math.max(...wRef);
  const v = [];
  for (let i = 0; i < wRef.length; i++) if (wRef[i] > mx * 1e-4) v.push(sdrDb(wRef[i], wErr[i]));
  v.sort((a, b) => a - b);
  return { median: v.length ? v[v.length >> 1] : NaN, windows: v.length };
}

/**
 * Which separated stems stand for each truth stem.
 * @param {string[]} truthStems
 * @param {string[]} model  separated stem names
 * @param {string} inst  the model's instrument stem
 * @param {string} instrument  the truth stem of the player's instrument
 * @returns {Record<string, string[]>}
 */
export function stemMapping(truthStems, model, inst, instrument) {
  /** @type {Record<string, string[]>} */
  const map = {};
  for (const t of truthStems) {
    if (t === instrument) map[t] = [inst];
    else if (model.includes(t)) map[t] = [t];
    else map[t] = model.filter((m) => m === 'other' || m === 'piano');
  }
  return map;
}

/**
 * Evaluate one import's separated stems against a prepared song.
 * @param {{ songDir: string, truth: any, stemsDir: string, modelId: string, instrument?: string,
 *   log?: (s: string) => void }} p
 */
export function evaluateSeparation({ songDir, truth, stemsDir, modelId, instrument = 'guitar', log = () => {} }) {
  const truthStems = /** @type {string[]} */ (truth.stems);
  if (!Array.isArray(truthStems) || !truthStems.includes(instrument)) throw new Error(`truth.json lists no '${instrument}' stem`);
  const T = Object.fromEntries(truthStems.map((s) => [s, openWav(path.join(songDir, 'stems', `${s}.wav`))]));
  const mix = openWav(path.join(songDir, 'mix.wav'));
  const files = fs.readdirSync(stemsDir).filter((f) => f.endsWith('.s16')).sort();
  const est = Object.fromEntries(files.map((f) => [f.slice(0, -4), openS16(path.join(stemsDir, f))]));
  try {
    const model = Object.keys(est).sort();
    const N = mix.frames;
    for (const [n, s] of [...Object.entries(T), ...Object.entries(est)]) {
      if (s.frames !== N) throw new Error(`${n}: ${s.frames} frames, the mix has ${N}`);
    }
    const inst = instrumentStem(/** @type {any} */ (modelId), instrument);
    if (!est[inst]) throw new Error(`no separated '${inst}' stem in ${stemsDir}`);
    const mapping = stemMapping(truthStems, model, inst, instrument);
    const t0 = Date.now();
    const sumAll = sumSource(Object.values(est));
    const pairs = [
      ...truthStems.map((t) => ({ ref: T[t], est: mapping[t].length === 1 ? est[mapping[t][0]] : sumSource(mapping[t].map((m) => est[m])) })),
      { ref: mix, est: sumAll },
    ];
    const td = timeDomainEnergies(pairs, Math.round(SDR_WINDOW_S * mix.sampleRate));
    const mixEnergy = td[td.length - 1].ref;
    /** @type {Record<string, any>} */
    const stems = {};
    truthStems.forEach((t, q) => {
      const o = td[q];
      const w = medianWindowSdr(o.wRef, o.wErr);
      stems[t] = {
        model: mapping[t], sdrDb: sdrDb(o.ref, o.err), medianWindowSdrDb: w.median, windows: w.windows,
        truthLevelDbReMix: db(o.ref, mixEnergy), estLevelDbReMix: db(o.est, mixEnergy),
      };
    });
    const sumVsMixDb = sdrDb(td[td.length - 1].ref, td[td.length - 1].err);
    log(`separation: time-domain pass ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    const t1 = Date.now();
    const nonInst = sumSource(model.filter((m) => m !== inst).map((m) => est[m]));
    const proj = projectLeakage({ truth: truthStems.map((t) => T[t]), targets: { ...est, nonInstrumentSum: nonInst } });
    log(`separation: projection pass ${((Date.now() - t1) / 1000).toFixed(1)} s (${proj.frames} frames)`);
    /** @type {Record<string, Record<string, number>>} */
    const leakage = {};
    for (const [m, c] of Object.entries(proj.contrib)) {
      leakage[m] = Object.fromEntries(truthStems.map((t, i) => [t, db(c[i], proj.truthEnergy[i])]));
      leakage[m]._residualDbReStem = db(proj.resid[m], proj.energy[m]);
    }
    return {
      modelId, model, instrumentStem: inst, instrumentTruth: instrument, stems, sumVsMixDb,
      leakageDbReTruth: leakage,
      // the player's instrument left in the band when "your part" is muted
      leftoverInstrumentDb: leakage.nonInstrumentSum[instrument],
      // the instrument's truth in the separated `other` stem (6-stem models: other ≠ the instrument stem)
      instrumentInOtherDb: inst !== 'other' && leakage.other ? leakage.other[instrument] : null,
      instrumentInInstrumentDb: leakage[inst][instrument],
    };
  } finally {
    for (const s of [...Object.values(T), mix, ...Object.values(est)]) s.close();
  }
}
