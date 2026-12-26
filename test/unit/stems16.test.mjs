// Unit tests for the stems of an open song as int16 (Pcm format 's16', ARCHITECTURE.md §2.7, §3.5, §7.3): the file
// values arrive unchanged, and clips and the waveform overview are the ones of the float32 path. The stretcher's side
// is in vendor.test.mjs (hunk 7) and in test/browser/engine-offline.html (a whole render).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { PCM_SCALE, SAMPLE_RATE } from '../../js/contracts/constants.js';
import { createPcm, pcmViews } from '../../js/contracts/sab-layouts.js';
import { buildClip, viewReader } from '../../js/engine/splicer.js';
import { computePeaks } from '../../js/play/session.js';
import { encodeS16, readS16Into } from '../../js/storage/pcm-file.js';

/** Frames of the test stems: more than the 131,072 samples that readS16Into moves per call. */
const FRAMES = 150_000;

/** A planar stereo `.s16` file of pseudo-random samples with both int16 extremes, as a read-only sync access handle. */
function stemFile(seed) {
  let a = seed;
  const planes = [0, 1].map(() => Int16Array.from({ length: FRAMES }, () => {
    a = (Math.imul(a, 1103515245) + 12345) >>> 0;
    return (a >>> 16) - 32768;
  }));
  planes[0][0] = -32768;
  planes[1][FRAMES - 1] = 32767;
  const bytes = new Uint8Array(encodeS16(planes));
  const handle = {
    getSize: () => bytes.length,
    read(/** @type {Uint8Array} */ into, { at = 0 } = {}) {
      const part = bytes.subarray(at, at + into.length);
      into.set(part);
      return part.length;
    },
  };
  return { planes, handle };
}

/** deepEqual lists every element of two long arrays that differ, which takes minutes. */
function assertSame(got, want, what) {
  assert.equal(got.length, want.length, what);
  const i = got.findIndex((x, k) => x !== want[k]);
  assert.ok(i < 0, `${what}: ${got[i]} at ${i}, want ${want[i]}`);
}

/** The same file read into a Pcm of each format. */
function bothFormats(seed) {
  const { planes, handle } = stemFile(seed);
  const [f32, s16] = /** @type {const} */ (['f32', 's16']).map((format) => {
    const pcm = createPcm(FRAMES, 2, undefined, { format });
    readS16Into(/** @type {any} */ (handle), FRAMES, pcmViews(pcm));
    return pcm;
  });
  return { planes, handle, f32, s16 };
}

test('readS16Into copies the file values into int16 targets; they are the float samples ÷ PCM_SCALE', () => {
  const { planes, handle, f32, s16 } = bothFormats(1);
  for (const [c, v] of pcmViews(s16).entries()) {
    assert.ok(v instanceof Int16Array);
    assertSame(v, planes[c], `int16 channel ${c}`);
    assertSame(pcmViews(f32)[c], Float32Array.from(planes[c], (x) => x * PCM_SCALE), `float32 channel ${c}`);
  }
  // A range touches nothing outside it.
  const part = createPcm(FRAMES, 2, undefined, { format: 's16' });
  assert.equal(readS16Into(/** @type {any} */ (handle), FRAMES, pcmViews(part), { from: 10, to: 140_000 }), 139_990);
  const want = planes[1].map((x, i) => (i >= 10 && i < 140_000 ? x : 0));
  assertSame(pcmViews(part)[1], want, 'a range');
});

test('a six-stem song in int16 takes half the shared memory of float32', () => {
  const bytes = (/** @type {any} */ format) => createPcm(SAMPLE_RATE * 240, 2, undefined, { format }).channels
    .reduce((n, b) => n + b.byteLength, 0) * 6;
  assert.equal(bytes('f32'), 508_032_000);
  assert.equal(bytes('s16'), 254_016_000);
});

describe('clips cut from int16 stems', () => {
  const stems = /** @type {any[]} */ (['drums', 'bass']);
  const songs = [bothFormats(2), bothFormats(3)];
  const views = (/** @type {'f32'|'s16'} */ format) => Object.fromEntries(stems.map((s, i) => [s, pcmViews(songs[i][format])]));
  const D = FRAMES / SAMPLE_RATE;
  for (const [name, spec] of Object.entries({
    'inside the song': { cutX: 2, landX: 1, xfadeS: 0.03, guardS: 0.35 },
    'cut at the start, land at the end': { cutX: 0.1, landX: D - 0.05, xfadeS: 0.03, guardS: 0.35 },
    'at both ends exactly': { cutX: 0.38, landX: D - 0.35, xfadeS: 0.03, guardS: 0.35 },
  })) {
    test(`${name}: float32, identical to the clip of float32 stems`, () => {
      const [a, b] = /** @type {const} */ (['f32', 's16']).map((format) => buildClip(spec, viewReader(views(format)), { vStartFrames: 0, stems, id: 'c' }));
      for (const s of stems) {
        for (const c of [0, 1]) {
          assert.ok(b.buffers[s][c] instanceof Float32Array);
          assertSame(b.buffers[s][c], a.buffers[s][c], `${s} channel ${c}`);
          assert.ok(b.buffers[s][c].every((x) => Math.abs(x) <= 2 * 32768 * PCM_SCALE), 'scaled');
        }
      }
    });
  }
});

test('the waveform overview of int16 stems is the min and max of the scaled mono sum', async () => {
  const stems = [bothFormats(4), bothFormats(5)];
  const bins = 128;
  const got = await computePeaks(stems.map((s) => pcmViews(s.s16)), FRAMES, { bins });
  assert.ok(got);
  const chans = stems.flatMap((s) => pcmViews(s.f32));
  const mono = Float64Array.from({ length: FRAMES }, (_, f) => chans.reduce((sum, ch) => sum + ch[f], 0) / 2);
  let peak = 0;
  for (let b = 0; b < bins; b++) {
    const bin = mono.subarray(Math.floor((b * FRAMES) / bins), Math.floor(((b + 1) * FRAMES) / bins));
    const [lo, hi] = [Math.min(...bin), Math.max(...bin)];
    assert.ok(Math.abs(got.min[b] - lo) < 1e-6 && Math.abs(got.max[b] - hi) < 1e-6, `bin ${b}: ${got.min[b]}…${got.max[b]}, want ${lo}…${hi}`);
    peak = Math.max(peak, -lo, hi);
  }
  assert.ok(Math.abs(got.peak - peak) < 1e-6 && peak > 1, `peak ${got.peak}, want ${peak}`);
  assert.equal(got.durationS, FRAMES / SAMPLE_RATE);
});
