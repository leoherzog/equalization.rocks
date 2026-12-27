// When an import on a phone or tablet may work (ARCHITECTURE.md §5.1, §15.1). Its heavy steps run one at a time under the
// heavy lock. Each one stops after its segment, and lets the lock go, while the page is hidden, a song or a mix plays, or
// somebody else needs the device; then it goes on by itself. A record says which step ran when the page died.
// Pure at import time.

import { beginAttempt } from '../../shared/attempts.js';
import { note } from '../../shared/flight-log.js';
import { onPlaying, SMALL_SONG, withHeavyLock } from '../../shared/heavy-lock.js';
import { holdAwake } from '../../shared/wake-lock.js';

/** @typedef {import('../../shared/device.js').Device} Device */
/**
 * Why an import waits, in the order in which the reasons count: another tab takes over; the open song needs the analysis;
 * the Mixer wants to load or split; a song or a mix plays; an open song takes the memory; the page is hidden.
 * @typedef {'lock'|'repair'|'asked'|'playing'|'open'|'hidden'} Why
 */
/** @type {readonly Why[]} */
const REASONS = Object.freeze(['lock', 'repair', 'asked', 'playing', 'open', 'hidden']);

/** Transport states in which a song plays. */
export const PLAYING = new Set(['count-in', 'playing']);
/** How long it must be quiet before an import that gave up its model loads it again. */
const QUIET_MS = 10000;

/**
 * One heavy step.
 * @template T
 * @typedef {{
 *   kind: 'decode'|'analysis'|'separation', rung?: string|null,
 *   start(signal: AbortSignal): Promise<T>,
 *   hold?(paused: boolean, reason: 'playing'|'hidden'): Promise<unknown>,
 *   drop?(how: 'release'|'end'): Promise<unknown>,
 * }} HeavyStep
 *  start: begin, or begin again from what is on the disk; hold: wait after the current segment (settles once that is saved)
 *  or go on; a step without it runs to its end once it has begun; drop: give up the model, and with 'end' the worker
 */
/**
 * @typedef {{ signal: AbortSignal, serves?: boolean, onWait?: (holder: string|null) => void, onPause?: (why: Why) => void, onGo?: () => void }} HeavyOptions
 *  serves: the step works for the open song, so an open or playing song does not stop it; onWait: another tool holds the lock, null in
 *  another tab
 */

/** @param {Promise<any>} promise */
const settled = (promise) => promise.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));

export class Lifecycle {
  /** @type {import('../../shared/device.js').Limits} */ #limits;
  /** @type {any} */ #store;
  /** @type {number} */ #quietMs;
  /** @type {Set<Why>} */ #why = new Set();
  /** Settled and replaced at each change of `#why`. */ #changed = Promise.withResolvers();
  /** @type {{ who: string, bytes: number }[]} */ #open = [];
  #sounds = false;
  /** @type {any} */ #quiet = null;
  /** @type {any} */ #away = null;
  /** The current turn with the lock, or the end of a model after it. @type {Promise<unknown>} */ #turn = Promise.resolve();

  /**
   * @param {{ store: import('../contracts/types.js').Store, limits: import('../../shared/device.js').Limits, quietMs?: number }} o
   */
  constructor({ store, limits, quietMs = QUIET_MS }) {
    this.#store = store;
    this.#limits = limits;
    this.#quietMs = quietMs;
    store.subscribe('transport', () => this.#listen());
    onPlaying((list) => {
      this.#open = list;
      this.#listen();
    });
    globalThis.document?.addEventListener('visibilitychange', () => this.#look());
    this.#look();
  }

  /** Is the page hidden, and for long enough? */
  #look() {
    const { hiddenPauseMs } = this.#limits;
    clearTimeout(this.#away);
    if (globalThis.document?.visibilityState !== 'hidden') this.set('hidden', false);
    else if (hiddenPauseMs === 0) this.set('hidden', true); // iOS stops the page at once, so a timer would never fire
    else if (hiddenPauseMs !== null) this.#away = setTimeout(() => this.set('hidden', true), hiddenPauseMs);
  }

  /** What plays, and how much memory the open song takes. */
  #listen() {
    const pausesOnly = this.#limits.whilePlaying === 'pause';
    const sounds = PLAYING.has(this.#store.get('transport')?.state) || this.#open.some((p) => p.who === 'mixer');
    if (sounds !== this.#sounds) {
      this.#sounds = sounds;
      clearTimeout(this.#quiet);
      if (sounds || pausesOnly) this.set('playing', sounds);
      else this.#quiet = setTimeout(() => this.set('playing', false), this.#quietMs);
    }
    this.set('open', !pausesOnly && this.#open.reduce((sum, p) => sum + p.bytes, 0) > SMALL_SONG);
  }

  /** The user wants the import to go on now. */
  goOn() {
    if (this.#sounds) return;
    clearTimeout(this.#quiet);
    this.set('playing', false);
  }

  /** @param {Why} why @param {boolean} on */
  set(why, on) {
    if (this.#why.has(why) === on) return;
    if (on) this.#why.add(why);
    else this.#why.delete(why);
    const { resolve } = this.#changed;
    this.#changed = Promise.withResolvers();
    resolve(undefined);
  }

  /** Another tab wants to run Session Musician: save. Settles when the current segment is on the disk. */
  save() {
    this.set('lock', true);
    return this.#turn;
  }

  /** A song comes into the memory. Settles when the import, unless it may stay beside it, has saved its segment and given up its model. */
  async makeRoom() {
    if (this.#why.has('open')) await this.#turn;
  }

  /** @template T @param {Promise<T>} work @returns {Promise<T>} */
  #track(work) {
    this.#turn = work.catch(() => {});
    return work;
  }

  /** @param {boolean} serves @returns {Why|undefined} */
  #reason(serves) {
    return REASONS.find((why) => this.#why.has(why) && !(serves && ['repair', 'playing', 'open'].includes(why)));
  }

  /** @param {Why} why @returns {'pause'|'release'|'end'} */
  #how(why) {
    if (why === 'hidden' || why === 'lock') return 'pause';
    const { whilePlaying } = this.#limits;
    return why === 'repair' && whilePlaying === 'pause' ? 'release' : /** @type {any} */ (whilePlaying);
  }

  /** Wait for a reason to stop. @param {boolean} serves @param {AbortSignal} signal ends the waiting */
  async #untilStopped(serves, signal) {
    let why;
    while (!(why = this.#reason(serves)) && !signal.aborted) await this.#changed.promise;
    return { why };
  }

  /**
   * Run a heavy step, with as many pauses as it takes.
   * @template T
   * @param {HeavyStep<T>} step
   * @param {HeavyOptions} o
   * @returns {Promise<T>}
   */
  async heavy(step, { signal, serves = false, onWait, onPause, onGo }) {
    /** @type {Promise<{ ok: boolean, value?: any, error?: any }>|null} */ let running = null;
    let stop = new AbortController();
    /** Whether the model is gone, also that of the step before this one. */
    let dropped = false;
    /** The end of the model when the Mixer took the lock between two steps. @type {ReturnType<typeof drop>|null} */
    let leaving = null;
    /** Give up the model. A result that came at the last moment is kept. @param {'release'|'end'} how */
    const drop = async (how) => {
      stop.abort();
      const last = await running;
      if (signal.aborted || (last && !last.ok && last.error?.name !== 'AbortError')) return last;
      running = null;
      dropped = true;
      await step.drop?.(how);
      return last?.ok ? last : null;
    };
    const turn = async () => {
      const late = await leaving; // a turn of its own at least: withHeavyLock tells of others only after it has called this
      leaving = null;
      if (late) return late;
      if (this.#reason(serves)) return null;
      onGo?.();
      const attempt = beginAttempt('import', { step: step.kind, rung: step.rung });
      const last = await go();
      if (last?.ok) attempt.done();
      else attempt.end();
      return last;
    };
    const go = async () => {
      if (running) await step.hold?.(false, 'playing');
      else {
        stop = new AbortController();
        dropped = false;
        running = settled(step.start(AbortSignal.any([signal, stop.signal])));
      }
      if (!step.hold) return running;
      const over = new AbortController();
      const first = await Promise.race([running, this.#untilStopped(serves, over.signal)]);
      over.abort();
      if (!('why' in first)) return first;
      const { why } = first;
      note('import stops', why);
      const done = await Promise.race([running, settled(step.hold(true, why === 'hidden' ? 'hidden' : 'playing')).then(() => null)]);
      const how = this.#how(why);
      return how === 'pause' ? done : drop(how);
    };
    const wait = (/** @type {string|null} */ holder) => {
      onWait?.(holder);
      const how = this.#how('asked');
      if (holder === 'import' || how === 'pause' || dropped) return;
      leaving = this.#track(drop(how));
      leaving.catch(() => {}); // turn() reports it
    };
    try {
      for (;;) {
        for (let why = this.#reason(serves); why; why = this.#reason(serves)) {
          const how = this.#how(why);
          const last = how !== 'pause' && !dropped ? await this.#track(drop(how)) : null;
          if (last) return finish(last);
          onPause?.(why);
          await Promise.race([this.#changed.promise, aborted(signal)]);
          signal.throwIfAborted();
        }
        try {
          const last = await withHeavyLock('import', () => this.#track(turn()), { signal, onWait: wait, onAsked: () => this.set('asked', true) });
          if (last) return finish(last);
        } finally {
          this.set('asked', false);
        }
      }
    } finally {
      stop.abort();
      await leaving?.catch(() => {});
      await running; // cancelled while it waited: the worker closes its files first
    }
  }
}

/** @param {{ ok: boolean, value?: any, error?: any }} result */
function finish(result) {
  if (result.ok) return result.value;
  throw result.error;
}

/** Settles when the signal aborts. @param {AbortSignal} signal */
const aborted = (signal) => new Promise((resolve) => {
  if (signal.aborted) resolve(undefined);
  else signal.addEventListener('abort', resolve, { once: true });
});

/**
 * Keep the screen on from the tap on a file input: WebKit wants a fresh tap for a wake lock, and the picker uses it up.
 * @param {HTMLInputElement} input
 * @returns {() => () => void} the same for a picker that opens without a tap on the input; it returns the release
 */
export function awakeWhilePicking(input) {
  /** @type {(() => void)|null} */ let release = null;
  const end = () => {
    release?.();
    release = null;
  };
  const hold = () => {
    release ??= holdAwake('file picker');
    return end;
  };
  input.addEventListener('click', hold);
  input.addEventListener('cancel', end);
  input.addEventListener('change', () => setTimeout(end)); // the import holds its own by then
  return hold;
}
