// Unit tests for js/engine/splicer.js (ARCHITECTURE.md §7.3, §12 S6).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  ClipAllocator, buildClip, clipLayout, clipKey, equalPowerCurves, viewReader, GUARD_S, MAX_CLIPS, MAX_SEEK_CLIPS,
} from '../../js/engine/splicer.js';
import { STEMS_6 } from '../../js/contracts/stems.js';

const SR = 44100;
const D = 32;
const FRAMES = D * SR;

/** Synthetic ramps: stem s, channel c holds (s + 1)·1000 + n·(c ? −0.5 : 1) at frame n (exact in float32). */
function rampViews(stems = STEMS_6) {
  /** @type {Record<string, Float32Array[]>} */
  const v = {};
  stems.forEach((stem, s) => {
    const L = new Float32Array(FRAMES);
    const R = new Float32Array(FRAMES);
    for (let n = 0; n < FRAMES; n++) {
      L[n] = (s + 1) * 1000 + n;
      R[n] = (s + 1) * 1000 - n * 0.5;
    }
    v[stem] = [L, R];
  });
  return v;
}
const VIEWS = rampViews();
/** Song sample with zero padding outside the song. */
const song = (stem, c, n) => (n >= 0 && n < FRAMES ? VIEWS[stem][c][n] : 0);

describe('equalPowerCurves', () => {
  test('gOut² + gIn² = 1 for every frame, monotonic, symmetric', () => {
    for (const n of [1, 2, 7, 1323, 2646, 5292]) {
      const { gOut, gIn } = equalPowerCurves(n);
      assert.equal(gOut.length, n);
      let maxErr = 0;
      for (let k = 0; k < n; k++) {
        maxErr = Math.max(maxErr, Math.abs(gOut[k] ** 2 + gIn[k] ** 2 - 1));
        if (k) {
          assert.ok(gOut[k] < gOut[k - 1], 'gOut decreasing');
          assert.ok(gIn[k] > gIn[k - 1], 'gIn increasing');
        }
        assert.ok(Math.abs(gOut[k] - gIn[n - 1 - k]) < 1e-12, 'symmetric');
      }
      assert.ok(maxErr < 1e-12, `n=${n}: max |gOut² + gIn² − 1| = ${maxErr}`);
    }
    assert.throws(() => equalPowerCurves(-1), RangeError);
  });
});

describe('buildClip', () => {
  test('content equals the §7.3 formula sample-exactly on synthetic ramps', () => {
    const spec = { cutX: 12, landX: 4, xfadeS: 0.03, guardS: 0.35 };
    const vStartFrames = FRAMES + GUARD_S * SR;
    const clip = buildClip(spec, viewReader(VIEWS), { vStartFrames, stems: STEMS_6, id: 'c1' });
    const { cutF, landF, xfF, padF, lengthF } = clipLayout(spec, SR);
    assert.equal(xfF, 1323);
    assert.equal(padF, 15435);
    assert.equal(lengthF, 2 * padF + xfF);
    const { gOut, gIn } = equalPowerCurves(xfF);
    let checked = 0;
    for (const stem of STEMS_6) {
      const bufs = clip.buffers[stem];
      assert.equal(bufs.length, 2);
      for (let c = 0; c < 2; c++) {
        const b = bufs[c];
        assert.equal(b.length, lengthF);
        for (let k = 0; k < padF; k++) {
          assert.equal(b[k], song(stem, c, cutF - xfF - padF + k), `${stem}/${c} pre-roll frame ${k}`);
        }
        for (let k = 0; k < xfF; k++) {
          const want = Math.fround(song(stem, c, cutF - xfF + k) * gOut[k] + song(stem, c, landF - xfF + k) * gIn[k]);
          assert.equal(b[padF + k], want, `${stem}/${c} crossfade frame ${k}`);
        }
        for (let k = 0; k < padF; k++) {
          assert.equal(b[padF + xfF + k], song(stem, c, landF + k), `${stem}/${c} post-roll frame ${k}`);
        }
        checked += lengthF;
      }
    }
    assert.equal(checked, 12 * lengthF);
    // Geometry (seconds) and frame-rounded spec values.
    assert.equal(clip.vStart, D + GUARD_S);
    assert.equal(clip.vXfStart, (vStartFrames + padF) / SR);
    assert.equal(clip.vXfEnd, (vStartFrames + padF + xfF) / SR);
    assert.equal(clip.vEnd, (vStartFrames + lengthF) / SR);
    assert.equal(clip.cutX, 12);
    assert.equal(clip.landX, 4);
    assert.equal(clip.xfadeS, xfF / SR);
    assert.equal(clip.key, clipKey(spec));
    assert.ok(clip.buffers.drums[0].buffer instanceof SharedArrayBuffer, 'clip buffers are SharedArrayBuffer-backed');
    assert.equal(clip.buffers.drums[0].buffer, clip.buffers.piano[1].buffer, 'one SharedArrayBuffer per clip');
  });

  test('reads outside the song are zero-padded (cut near the start, landing near the end)', () => {
    const spec = { cutX: 0.2, landX: D - 0.1, xfadeS: 0.06, guardS: 0.35 };
    const clip = buildClip(spec, viewReader(VIEWS), { vStartFrames: 0, stems: ['bass'], id: 'c2', shared: false });
    const { cutF, landF, xfF, padF } = clipLayout(spec, SR);
    const { gOut, gIn } = equalPowerCurves(xfF);
    const b = clip.buffers.bass[0];
    for (let k = 0; k < padF; k++) assert.equal(b[k], song('bass', 0, cutF - xfF - padF + k));
    for (let k = 0; k < xfF; k++) {
      assert.equal(b[padF + k], Math.fround(song('bass', 0, cutF - xfF + k) * gOut[k] + song('bass', 0, landF - xfF + k) * gIn[k]));
    }
    for (let k = 0; k < padF; k++) assert.equal(b[padF + xfF + k], song('bass', 0, landF + k));
    assert.equal(b[0], 0, 'before the song start');
    assert.equal(b[b.length - 1], 0, 'after the song end');
    assert.ok(!(b.buffer instanceof SharedArrayBuffer));
  });

  test('bad input is rejected', () => {
    assert.throws(() => clipLayout({ cutX: 1, landX: 0, xfadeS: 0, guardS: 0.35 }), RangeError);
    assert.throws(() => clipLayout({ cutX: NaN, landX: 0, xfadeS: 0.03, guardS: 0.35 }), TypeError);
    assert.throws(() => buildClip({ cutX: 1, landX: 0, xfadeS: 0.03, guardS: 0.35 }, viewReader(VIEWS), { vStartFrames: -1, stems: ['bass'], id: 'x' }), RangeError);
  });
});

describe('ClipAllocator', () => {
  const spec = { cutX: 12, landX: 4, xfadeS: 0.03, guardS: 0.35 };
  const { lengthF } = clipLayout(spec, SR);

  test('regions start at D + 0.5 s and follow each other; every stem shares a clip region', () => {
    const al = new ClipAllocator({ songFrames: FRAMES, sampleRate: SR });
    assert.equal(al.baseFrames, FRAMES + 22050);
    assert.equal(al.endFrames, al.baseFrames);
    const read = viewReader(VIEWS);
    const c1 = al.make(spec, read, { stems: STEMS_6, id: 'a' });
    const c2 = al.make({ ...spec, cutX: 16, landX: 12 }, read, { stems: STEMS_6, id: 'b' });
    assert.equal(c1.vStartFrames, FRAMES + 22050);
    assert.equal(c1.vStart, D + 0.5);
    assert.equal(c2.vStartFrames, c1.vStartFrames + c1.lengthFrames);
    assert.equal(c2.vStart, c1.vEnd);
    assert.equal(al.endFrames, c2.vStartFrames + c2.lengthFrames);
    for (const c of [c1, c2]) {
      for (const stem of STEMS_6) {
        assert.equal(c.buffers[stem].length, 2);
        for (const ch of c.buffers[stem]) assert.equal(ch.length, c.lengthFrames, `${c.id}/${stem}`);
      }
    }
    // A 4-stem song gets the same regions for its 4 stems.
    const al4 = new ClipAllocator({ songFrames: FRAMES, sampleRate: SR });
    const c4 = al4.make(spec, read, { stems: ['drums', 'bass', 'other', 'vocals'], id: 'a4' });
    assert.equal(c4.vStartFrames, c1.vStartFrames);
    assert.deepEqual(Object.keys(c4.buffers), ['drums', 'bass', 'other', 'vocals']);
  });

  test('the 65th clip returns null; the 25th seek clip returns null; reset() restores the budget', () => {
    assert.equal(MAX_CLIPS, 64);
    assert.equal(MAX_SEEK_CLIPS, 24);
    const al = new ClipAllocator({ songFrames: FRAMES, sampleRate: SR });
    for (let i = 0; i < 24; i++) assert.notEqual(al.alloc(lengthF, { seek: true }), null, `seek clip ${i + 1}`);
    assert.equal(al.alloc(lengthF, { seek: true }), null, 'the 25th seek clip');
    assert.equal(al.seekClips, 24);
    for (let i = 24; i < 64; i++) assert.notEqual(al.alloc(lengthF), null, `clip ${i + 1}`);
    assert.equal(al.clips, 64);
    assert.equal(al.alloc(lengthF), null, 'the 65th clip');
    assert.equal(al.make(spec, viewReader(VIEWS), { stems: ['drums'], id: 'z' }), null, 'make() past the budget');
    assert.equal(al.endFrames, al.baseFrames + 64 * lengthF);
    al.reset();
    assert.equal(al.clips, 0);
    assert.equal(al.seekClips, 0);
    assert.equal(al.endFrames, al.baseFrames);
    assert.equal(al.alloc(lengthF, { seek: true }), al.baseFrames, 'first region again at D + 0.5 s');
  });

  test('a fresh allocator with 64 plain clips, then the 65th', () => {
    const al = new ClipAllocator({ songFrames: 1000, sampleRate: SR, maxClips: 64 });
    let last = -1;
    for (let i = 0; i < 64; i++) {
      const v = al.alloc(lengthF);
      assert.ok(v > last);
      last = v;
    }
    assert.equal(al.alloc(lengthF), null);
    assert.equal(al.canAlloc(), false);
  });

  test('clipKey identifies identical clips', () => {
    assert.equal(clipKey(spec), clipKey({ ...spec }));
    assert.notEqual(clipKey(spec), clipKey({ ...spec, xfadeS: 0.06 }));
    assert.notEqual(clipKey(spec), clipKey({ ...spec, landX: 6 }));
  });
});
