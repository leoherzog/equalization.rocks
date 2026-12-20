// Engine scheduler (ARCHITECTURE.md §2.10, §3.1): calls `onTick(ctx.currentTime)` every 25 ms. The
// ticks come from tick-worker.js so background-tab timer throttling cannot starve the planner;
// without workers it falls back to setInterval.

import { TIMING } from '../contracts/constants.js';

export class Scheduler {
  /** @type {BaseAudioContext} */ #ctx;
  /** @type {(now: number) => void} */ #onTick;
  #intervalMs;
  /** @type {Worker|null} */ #worker = null;
  /** @type {ReturnType<typeof setInterval> | null} */ #timer = null;
  #running = false;
  #ticks = 0;
  #mode = /** @type {'worker'|'interval'|null} */ (null);

  /**
   * @param {{ ctx: BaseAudioContext, onTick: (now: number) => void, intervalMs?: number }} o
   */
  constructor({ ctx, onTick, intervalMs = TIMING.tickMs }) {
    if (typeof onTick !== 'function') throw new TypeError('Scheduler: onTick required');
    this.#ctx = ctx;
    this.#onTick = onTick;
    this.#intervalMs = intervalMs;
  }

  get running() { return this.#running; }
  /** Ticks delivered so far. */
  get ticks() { return this.#ticks; }
  /** 'worker' or 'interval' while running. */
  get mode() { return this.#mode; }

  #fire = () => {
    if (!this.#running) return;
    this.#ticks++;
    try {
      this.#onTick(this.#ctx.currentTime);
    } catch (e) {
      console.warn('Scheduler: tick failed', e);
    }
  };

  start() {
    if (this.#running) return;
    this.#running = true;
    if (typeof Worker === 'function') {
      try {
        if (!this.#worker) {
          this.#worker = new Worker(new URL('./tick-worker.js', import.meta.url), { type: 'module', name: 'engine-tick' });
          this.#worker.onmessage = this.#fire;
          this.#worker.onerror = (e) => {
            console.warn('Scheduler: tick worker failed, using setInterval', e.message ?? e);
            this.#worker?.terminate();
            this.#worker = null;
            if (this.#running) this.#startInterval();
          };
        }
        this.#worker.postMessage({ cmd: 'start', intervalMs: this.#intervalMs });
        this.#mode = 'worker';
        return;
      } catch (e) {
        console.warn('Scheduler: no tick worker, using setInterval', e);
        this.#worker = null;
      }
    }
    this.#startInterval();
  }

  #startInterval() {
    if (this.#timer === null) this.#timer = setInterval(this.#fire, this.#intervalMs);
    this.#mode = 'interval';
  }

  stop() {
    this.#running = false;
    this.#mode = null;
    this.#worker?.postMessage({ cmd: 'stop' });
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  /** Stop and release the worker. */
  dispose() {
    this.stop();
    this.#worker?.terminate();
    this.#worker = null;
  }
}
