// Puts a ready-to-play song into the library without an import: no model, no file from /_testsongs, under a second for
// 40 MB. In the app's page:
//   const { seedSong } = await import('/test/browser/seed.js');
//   const songId = await seedSong(window.__session);
//   await window.__session.services.session.open(songId);

import { SAMPLE_RATE } from '../../js/contracts/constants.js';
import { followerRefEntry } from '../../js/contracts/instruments.js';
import { MODELS } from '../../js/contracts/models.js';
import { stemsForModel } from '../../js/contracts/stems.js';
import { computeReference, encodeRef } from '../../js/follow/reference.js';
import { sha256Hex } from '../../js/storage/hash.js';
import { writeFile, writeJson } from '../../js/storage/opfs.js';
import { encodeS16 } from '../../js/storage/pcm-file.js';
import { songPaths } from '../../js/storage/song-store.js';
import BASIC from '../fixtures/analysis-basic.json' with { type: 'json' };
import { renderPart } from '../fixtures/ks-guitar.mjs';

const MODEL = 'htdemucs6s';
/** The fixture: 16 bars of 2 s at 120 BPM. */
const BASIC_S = 32;
const BASIC_FRAMES = BASIC_S * SAMPLE_RATE;

/**
 * @typedef {'ready'|'stage-a'|'mix-only'} SeedState
 * ready: separated and analysed, with the follower reference of the guitar.
 * stage-a: the bars and sections are known, the separation has not begun (`separation.status` 'none').
 * mix-only: chords from the mix, and the separation was skipped (`separation.status` 'skipped').
 */

/** Short tones that decay, one every `everyS` seconds; noise without a pitch. */
function pulses({ hz = 0, everyS, decay, level }) {
  const y = new Float32Array(BASIC_FRAMES);
  let seed = 1;
  for (let i = 0; i < y.length; i++) {
    const t = (i / SAMPLE_RATE) % everyS;
    seed = (seed * 48271) % 2147483647;
    y[i] = level * Math.exp(-t * decay) * (hz ? Math.sin(2 * Math.PI * hz * t) : seed / 1073741823.5 - 1);
  }
  return y;
}

/** The six stems of the fixture, mono. */
function basicStems() {
  const guitar = new Float32Array(BASIC_FRAMES);
  guitar.set(renderPart({ offsetS: 0 }).audio.subarray(0, BASIC_FRAMES));
  return {
    drums: pulses({ everyS: 0.5, decay: 30, level: 0.4 }),
    bass: pulses({ hz: 65.4, everyS: 1, decay: 3, level: 0.4 }),
    other: pulses({ hz: 261.6, everyS: 2, decay: 2, level: 0.15 }),
    vocals: pulses({ hz: 440, everyS: 2, decay: 1.5, level: 0.15 }),
    guitar,
    piano: new Float32Array(BASIC_FRAMES),
  };
}

/** `basic` again and again until there are `length` of it. */
function repeated(basic, length) {
  const parts = [];
  for (let left = length; left > 0; left -= basic.length) parts.push(basic.subarray(0, Math.min(left, basic.length)));
  return parts;
}

/** The analysis of the fixture with a longer last section, so that the song has `seconds`. */
function analysisOf(songId, seconds) {
  const a = structuredClone(BASIC);
  const bars = seconds / 2;
  const { chords, jump, intensity } = a;
  const last = a.sections.at(-1);
  const extend = (list, length, next = () => list.at(-1)) => { while (list.length < length) list.push(next(list.length)); };
  a.songId = songId;
  a.durationS = seconds;
  extend(a.beats, 4 * bars, (i) => i / 2);
  extend(a.beatInBar, 4 * bars, (i) => (i % 4) + 1);
  extend(a.bars, bars, (i) => ({ i, start: 2 * i, end: 2 * i + 2, firstBeat: 4 * i, beatCount: 4 }));
  for (const perBeat of [a.beatConf, a.tempo.localBpm, chords.beatChord, chords.beatChordConf, chords.beatTriad, intensity.drumOnsetsPerBeat]) {
    extend(perBeat, 4 * bars);
  }
  for (const perBar of [jump.nextQ, jump.outQ, ...Object.values(jump.vampQ), ...intensity.barDb, ...Object.values(intensity.parts).flatMap(Object.values)]) {
    extend(perBar, bars);
  }
  last.endBar = bars;
  last.end = seconds;
  chords.segments.at(-1).end = seconds;
  return a;
}

/**
 * Everything of a seeded song: the arguments of `songs.create()`, its analysis and its files.
 * @param {{ title?: string, seconds?: number, state?: SeedState }} [opts] seconds: 32 or more, in bars of 2 s; the title
 *   decides the song id
 */
export async function makeSeed({ title = 'Seed', seconds = BASIC_S, state = 'ready' } = {}) {
  if (!(seconds >= BASIC_S && seconds % 2 === 0)) throw new RangeError(`seed: ${seconds} s is not an even number of seconds from ${BASIC_S} up`);
  if (!['ready', 'stage-a', 'mix-only'].includes(state)) throw new TypeError(`seed: no state ${state}`);
  const songId = await sha256Hex(new TextEncoder().encode(`seed: ${title}`));
  const paths = songPaths(songId);
  const frames = seconds * SAMPLE_RATE;
  const analysis = analysisOf(songId, seconds);
  const stems = basicStems();
  const mix = new Float32Array(BASIC_FRAMES);
  for (const y of Object.values(stems)) for (let i = 0; i < y.length; i++) mix[i] += y[i];
  // A .s16 file is planar and both channels are the same: one loop after the other.
  const s16 = (mono) => {
    const channel = repeated(new Int16Array(encodeS16([mono])), frames);
    return new Blob([...channel, ...channel]);
  };

  const init = { songId, title, fileName: 'seed.wav', fileSize: 1, fileType: 'audio/wav', frames };
  /** @type {[string[], Blob|ArrayBuffer][]} */
  const files = [[paths.mix, s16(mix)]];
  if (state === 'ready') {
    const names = stemsForModel(MODEL);
    for (const name of names) files.push([paths.stem(MODEL, name), s16(stems[name])]);
    const guitar = new Float32Array(frames);
    let at = 0;
    for (const part of repeated(stems.guitar, frames)) {
      guitar.set(part, at);
      at += part.length;
    }
    const ref = computeReference(guitar, { sr: SAMPLE_RATE, grid: analysis, modelId: MODEL, stem: 'guitar', songId });
    const refPath = paths.followerRef(SAMPLE_RATE, MODEL, 'guitar');
    files.push([refPath, encodeRef(ref)]);
    Object.assign(init, {
      separation: {
        status: 'done', modelId: MODEL, modelSha256: MODELS[MODEL].sha256, backend: 'webgpu',
        stems: names.map((name) => ({ name, file: `stems/${MODEL}/${name}.s16` })), segmentsDone: 1, segments: 1, seconds: 1, rtf: 1 / seconds,
      },
      analysis: { status: 'done', stageB: 'done' },
      followerRefs: [followerRefEntry(SAMPLE_RATE, MODEL, 'guitar', refPath.slice(paths.dir.length).join('/'))],
    });
  } else {
    // Neither state has stems, so nothing in the analysis may come from them.
    Object.assign(init, {
      separation: { status: state === 'stage-a' ? 'none' : 'skipped' },
      analysis: { status: 'stage-a', stageB: 'pending' },
    });
    analysis.intensity = null;
    if (state === 'mix-only') {
      analysis.inputs.stemsModelId = 'mix';
    } else {
      analysis.inputs.stemsModelId = null;
      analysis.inputs.models.chordmini = null;
      Object.assign(analysis, { stageB: 'pending', chords: null, key: null, jump: null });
    }
  }
  return { songId, init, analysis, files };
}

/**
 * Write a seeded song into the library of the running app. A song with the same title is replaced.
 * @param {any} session window.__session
 * @param {{ title?: string, seconds?: number, state?: SeedState }} [opts] as for `makeSeed`
 * @returns {Promise<string>} the song id
 */
export async function seedSong(session, opts) {
  const { songs } = session.services;
  const { songId, init, analysis, files } = await makeSeed(opts);
  await removeSeed(session, songId);
  for (const [path, data] of files) await writeFile(path, data);
  await writeJson(songPaths(songId).analysis, analysis);
  await songs.create(init);
  await songs.refreshLibrary();
  return songId;
}

/**
 * Close the song when it is open, and delete it.
 * @param {any} session window.__session
 * @param {string} songId
 */
export async function removeSeed({ services: { session, songs } }, songId) {
  if (session.songId === songId) await session.close();
  const r = await songs.delete(songId);
  if (!r.ok) throw new Error(`seed: could not delete the song (${r.reason})`);
  await songs.refreshLibrary();
}
