// One Signalsmith Stretch node per stem (ARCHITECTURE.md §7.2, §7.3, §2.10, [RT §2]).
//
// - The processor module is added once per AudioContext from the vendored, patched file (§7.9).
// - Nodes are created lazily, one per stem name, one after another (each awaited) so their STFT
//   intervals are out of phase, and never discarded: a Signalsmith node's process() returns true
//   whatever its connections, so a dropped node would keep running its FFTs and keep its buffers.
// - Every node is {numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2]} (numberOfInputs 0
//   makes the inactive branch throw) and configured explicitly with splitComputation.
// - Song loads reuse the nodes: inactive, `dropBuffers()` (patched: replies {start: 0, end: 0} for
//   SharedArrayBuffer chunks), then the song views (zero copy) and one 0.5 s zero guard chunk, so the
//   song is at v ∈ [0, D) and clips start at D + 0.5 on every node. The patched processor takes int16
//   chunks too (Pcm format 's16'); the guard chunk and the clips are float32.

import { SAMPLE_RATE, STRETCH_URL, appUrl } from '../contracts/constants.js';
import { pcmViews } from '../contracts/sab-layouts.js';
import { GUARD_S } from './splicer.js';

/** @typedef {import('../contracts/types.js').StemName} StemName */
/** @typedef {import('../contracts/types.js').Pcm} Pcm */
/** @typedef {import('../contracts/types.js').TimeSegment} TimeSegment */
/** @typedef {import('./splicer.js').Clip} Clip */

/** Every stem except drums: the `default` preset's sizes, made explicit (§7.2). */
export const DEFAULT_CONFIG = Object.freeze({ blockMs: 120, intervalMs: 30, splitComputation: true });
/** Drums: shorter blocks for sharper transients (§7.2); the offline test checks the alignment. */
export const DRUMS_CONFIG = Object.freeze({ blockMs: 70, intervalMs: 17.5, splitComputation: true });
/** AudioWorkletNode options for every stretcher (numberOfInputs must stay 1). */
export const NODE_OPTIONS = Object.freeze({ numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });

/** @type {WeakMap<BaseAudioContext, Promise<Function>>} */
const factories = new WeakMap();

/**
 * STRETCH_URL with the start of the file's SHA-256, so a changed file has a new URL. Browsers may keep a script for
 * hours, and this one is only fetched when a song opens: beside new modules, an older copy that does not know int16
 * chunks would play them 16,384 times too loud.
 */
const STRETCH_SRC = `${STRETCH_URL}?db2a2576`;

/**
 * Add the processor module once per context and return the library's node factory.
 * @param {BaseAudioContext} ctx
 * @returns {Promise<Function>}
 */
function stretchFactory(ctx) {
  let p = factories.get(ctx);
  if (!p) {
    p = (async () => {
      const url = appUrl(STRETCH_SRC);
      await ctx.audioWorklet.addModule(url);
      const mod = await import(url);
      return mod.default;
    })();
    factories.set(ctx, p);
    p.catch(() => factories.delete(ctx));
  }
  return p;
}

/**
 * @typedef {{ drops: Partial<Record<StemName, {start: number, end: number}>>,
 *             ends: Partial<Record<StemName, number>>, inactive: StemName[], frames: number, guardFrames: number,
 *             expectedEnd: number }} LoadReport
 *   `ends` = each loaded node's buffered end (s) after the song and the guard chunk; expectedEnd = D + 0.5
 */

export class StretchBank {
  /** @type {BaseAudioContext} */ #ctx;
  /** @type {Function} */ #factory;
  /** @type {Map<StemName, AudioWorkletNode & Record<string, Function>>} */ #nodes = new Map();
  /** @type {Map<StemName, number>} */ #latency = new Map();
  /** @type {Set<StemName>} */ #loaded = new Set();
  /** @type {{ pcm: Partial<Record<StemName, Pcm>>, frames: number } | null} */ #song = null;
  #endFrames = 0;
  #guardFrames = Math.round(GUARD_S * SAMPLE_RATE);
  /** @type {Float32Array|null} */ #guard = null;
  /** @type {Promise<void>} */ #queue = Promise.resolve();
  #defaultConfig;
  #drumsConfig;
  /** @type {(info: { stem: StemName, event: Event }) => void} */ #onError;
  /** @type {(stem: StemName, node: AudioNode) => void} */ #onNode;
  #errors = 0;

  /**
   * @param {BaseAudioContext} ctx
   * @param {Function} factory
   * @param {{ onError?: (info: { stem: StemName, event: Event }) => void, onNode?: (stem: StemName, node: AudioNode) => void,
   *           defaultConfig?: object, drumsConfig?: object }} o
   */
  constructor(ctx, factory, { onError = () => {}, onNode = () => {}, defaultConfig = DEFAULT_CONFIG, drumsConfig = DRUMS_CONFIG } = {}) {
    this.#ctx = ctx;
    this.#factory = factory;
    this.#onError = onError;
    this.#onNode = onNode;
    this.#defaultConfig = defaultConfig;
    this.#drumsConfig = drumsConfig;
  }

  /**
   * Load the processor module (once per context) and make an empty bank.
   * @param {BaseAudioContext} ctx
   * @param {{ onError?: (info: { stem: StemName, event: Event }) => void, onNode?: (stem: StemName, node: AudioNode) => void,
   *           defaultConfig?: object, drumsConfig?: object }} [opts]
   * @returns {Promise<StretchBank>}
   */
  static async create(ctx, opts = {}) {
    if (ctx.sampleRate !== SAMPLE_RATE) throw new RangeError(`StretchBank: the context must run at ${SAMPLE_RATE} Hz, got ${ctx.sampleRate}`);
    return new StretchBank(ctx, await stretchFactory(ctx), opts);
  }

  /** Stems that have a node, in creation order. @returns {StemName[]} */
  get stems() { return [...this.#nodes.keys()]; }
  /** Number of nodes. */
  get size() { return this.#nodes.size; }
  /** Nodes by stem (each an AudioNode with stereo output). @returns {Partial<Record<StemName, AudioNode>>} */
  get outputs() { return Object.fromEntries(this.#nodes); }
  /** Stems of the loaded song (nodes that hold buffers and receive segments). @returns {StemName[]} */
  get loadedStems() { return [...this.#loaded]; }
  /** Max of node.latency() over every node, read after configure (split adds one interval). */
  get latencyS() { return this.#latency.size ? Math.max(...this.#latency.values()) : 0; }
  /** @param {StemName} stem */
  latencyOf(stem) { return this.#latency.get(stem) ?? null; }
  /** Frames of the loaded song (0 when none). */
  get songFrames() { return this.#song?.frames ?? 0; }
  /** The nodes' common buffered end in frames (song + guard + clips). */
  get endFrames() { return this.#endFrames; }
  get guardFrames() { return this.#guardFrames; }
  /** processorerror events seen so far. */
  get processorErrors() { return this.#errors; }
  /** @param {StemName} stem */
  node(stem) { return this.#nodes.get(stem) ?? null; }

  /** Run `fn` after every queued bank operation (loads, resets and node creation never overlap). */
  #serial(/** @type {() => Promise<any>} */ fn) {
    const p = this.#queue.then(fn);
    this.#queue = p.then(() => {}, () => {});
    return p;
  }

  /**
   * Create the missing nodes, one after another.
   * @param {StemName[]} stems
   */
  ensureNodes(stems) {
    return this.#serial(() => this.#ensure(stems));
  }

  /** @param {StemName[]} stems */
  async #ensure(stems) {
    for (const stem of stems) {
      if (this.#nodes.has(stem)) continue;
      const node = await this.#factory(this.#ctx, { ...NODE_OPTIONS, outputChannelCount: [2] });
      node.onprocessorerror = (/** @type {Event} */ event) => {
        this.#errors++;
        this.#onError({ stem, event });
      };
      await node.configure({ ...(stem === 'drums' ? this.#drumsConfig : this.#defaultConfig) });
      const lat = await node.latency();
      this.#nodes.set(stem, node);
      this.#latency.set(stem, lat);
      this.#onNode(stem, node);
    }
  }

  /** The shared 0.5 s zero chunk (one SharedArrayBuffer, both channels). */
  #guardChunk() {
    if (!this.#guard) this.#guard = new Float32Array(new SharedArrayBuffer(this.#guardFrames * 4));
    return this.#guard;
  }

  /**
   * Put a new song into the bank (§2.10 loadSong): every node goes inactive and is emptied with
   * `dropBuffers()`; nodes of the song's stems get the song (SharedArrayBuffer views, zero copy) and
   * the guard chunk; the others stay inactive and empty. Missing nodes are created first.
   * @param {Partial<Record<StemName, Pcm>>} pcm
   * @returns {Promise<LoadReport>}
   */
  loadSong(pcm) {
    return this.#serial(async () => {
      const stems = /** @type {StemName[]} */ (Object.keys(pcm));
      if (!stems.length) throw new TypeError('StretchBank.loadSong: no stems');
      const frames = pcm[stems[0]]?.frames ?? 0;
      for (const s of stems) {
        const p = /** @type {Pcm} */ (pcm[s]);
        if (p.frames !== frames) throw new RangeError(`StretchBank.loadSong: ${s} has ${p.frames} frames, expected ${frames}`);
        if (p.sampleRate !== SAMPLE_RATE) throw new RangeError(`StretchBank.loadSong: ${s} runs at ${p.sampleRate} Hz`);
      }
      await this.#ensure(stems);
      return this.#fill(pcm, frames);
    });
  }

  /**
   * Drop every clip of the current song (§7.3 budget): the same as loading the song again.
   * @returns {Promise<LoadReport>}
   */
  reset() {
    return this.#serial(async () => {
      if (!this.#song) throw new Error('StretchBank.reset: no song loaded');
      return this.#fill(this.#song.pcm, this.#song.frames);
    });
  }

  /** Empty every node (inactive, no buffers). */
  unload() {
    return this.#serial(async () => {
      await Promise.all([...this.#nodes.values()].map(async (node) => {
        node.schedule({ active: false });
        await node.dropBuffers();
      }));
      this.#loaded.clear();
      this.#song = null;
      this.#endFrames = 0;
    });
  }

  /**
   * @param {Partial<Record<StemName, Pcm>>} pcm
   * @param {number} frames
   * @returns {Promise<LoadReport>}
   */
  async #fill(pcm, frames) {
    const guard = this.#guardChunk();
    /** @type {LoadReport} */
    const report = { drops: {}, ends: {}, inactive: [], frames, guardFrames: this.#guardFrames, expectedEnd: (frames + this.#guardFrames) / SAMPLE_RATE };
    this.#loaded.clear();
    await Promise.all([...this.#nodes].map(async ([stem, node]) => {
      node.schedule({ active: false });
      report.drops[stem] = await node.dropBuffers();
      const p = pcm[stem];
      if (!p) {
        report.inactive.push(stem);
        return;
      }
      const views = pcmViews(p);
      await node.addBuffers(views.length === 1 ? [views[0], views[0]] : views.slice(0, 2));
      report.ends[stem] = await node.addBuffers([guard, guard]);
    }));
    const want = frames + this.#guardFrames;
    for (const [stem, end] of Object.entries(report.ends)) {
      if (Math.round(/** @type {number} */ (end) * SAMPLE_RATE) !== want) {
        throw new Error(`StretchBank: ${stem} buffered end ${end} s, expected ${want / SAMPLE_RATE} s`);
      }
    }
    for (const stem of Object.keys(report.ends)) this.#loaded.add(/** @type {StemName} */ (stem));
    this.#song = { pcm, frames };
    this.#endFrames = want;
    return report;
  }

  /**
   * Append one clip to every loaded node, in the same order everywhere (§7.3). The messages are posted
   * synchronously, before this function's first await, so any segment scheduled afterwards reaches the
   * worklet after the clip. Resolves with the common buffered end (s); rejects if the nodes disagree.
   * @param {Clip} clip
   * @returns {Promise<number>}
   */
  appendClip(clip) {
    if (!this.#song) return Promise.reject(new Error('StretchBank.appendClip: no song loaded'));
    if (clip.vStartFrames !== this.#endFrames) {
      return Promise.reject(new Error(`StretchBank.appendClip: clip starts at frame ${clip.vStartFrames}, the nodes end at ${this.#endFrames}`));
    }
    const want = clip.vStartFrames + clip.lengthFrames;
    this.#endFrames = want;
    const posts = [...this.#loaded].map((stem) => {
      const bufs = clip.buffers[stem];
      if (!bufs) throw new Error(`StretchBank.appendClip: clip ${clip.id} has no ${stem} audio`);
      return /** @type {Promise<number>} */ (this.#nodes.get(stem)?.addBuffers(bufs.length === 1 ? [bufs[0], bufs[0]] : bufs));
    });
    return Promise.all(posts).then((ends) => {
      for (const end of ends) {
        if (Math.round(end * SAMPLE_RATE) !== want) throw new Error(`StretchBank: buffered ends differ after clip ${clip.id}: ${ends.join(', ')} s, expected ${want / SAMPLE_RATE} s`);
      }
      return want / SAMPLE_RATE;
    });
  }

  /**
   * Send segments, in time order, to every loaded node (patched `schedule()`: each replaces the node's
   * segments at or after its output, §7.9).
   * @param {TimeSegment[]} segs
   * @returns {Promise<unknown[]>} resolves when every node has processed them
   */
  schedule(segs) {
    const posts = [];
    for (const stem of this.#loaded) {
      const node = this.#nodes.get(stem);
      if (!node) continue;
      for (const s of segs) posts.push(node.schedule({ active: s.active, output: s.output, input: s.input, rate: s.rate }));
    }
    return Promise.all(posts);
  }

  /**
   * The node's buffered range without changing it (`dropBuffers(0)` drops only chunks that end at or
   * before 0 s, i.e. none).
   * @param {StemName} stem
   * @returns {Promise<{ start: number, end: number } | null>}
   */
  async bufferedRange(stem) {
    const node = this.#nodes.get(stem);
    return node ? node.dropBuffers(0) : null;
  }

  /** Resolves once every node has processed every message posted so far (a round trip per node). */
  async flush() {
    await this.#queue;
    await Promise.all([...this.#nodes.values()].map((n) => n.latency()));
  }
}
