// Beat-grid tools in the Transport card (ARCHITECTURE.md §2.10, §4.5 `user`, §6.5, [ANA §2.5]).
//
// `<wa-details id="grid-tools">`: "Tempo ×2" / "Tempo ÷2" (`user.tempoScale` 2 · 1 · 0.5), the meter (`user.meter`:
// as detected, 3/4 or 4/4), "Shift the one a beat earlier/later" (`user.downbeatShift` −1/+1), and the
// "uncertain grid" notice from `analysis.gridFlags.uncertain` (the tools open by themselves then). Every edit
// goes through `ctx.services.session.regrid(patch)`, which patches `manifest.user`, runs the importer's queued
// regrid job and reloads the session with the new grid. No DOM access at import time.

import { EV, emit } from '../contracts/events.js';
import { wasReported } from '../import/pipeline.js';

/** @typedef {import('../contracts/types.js').AppContext} AppContext */
/** @typedef {import('../play/session.js').SongSession} SongSession */

/** Allowed `user.tempoScale` values in ascending order (§4.5). */
export const TEMPO_SCALES = Object.freeze([0.5, 1, 2]);

/**
 * The `manifest.user` patch for one grid action.
 * @param {'double'|'half'|'shift-back'|'shift-forward'} action
 * @param {{ tempoScale?: number, downbeatShift?: number, meter?: number|null }} user current manifest.user
 * @param {number} meter the grid's current meter (3 or 4)
 * @returns {{ tempoScale?: number, downbeatShift?: number } | null} null when the action is not possible
 */
export function gridPatch(action, user, meter) {
  const scale = TEMPO_SCALES.includes(Number(user.tempoScale)) ? Number(user.tempoScale) : 1;
  const i = TEMPO_SCALES.indexOf(scale);
  if (action === 'double') return i < TEMPO_SCALES.length - 1 ? { tempoScale: TEMPO_SCALES[i + 1] } : null;
  if (action === 'half') return i > 0 ? { tempoScale: TEMPO_SCALES[i - 1] } : null;
  const m = meter === 3 ? 3 : 4;
  const shift = Number.isInteger(user.downbeatShift) ? Number(user.downbeatShift) : 0;
  // A shift by a whole bar is no shift: keep the value in (−m, m).
  const wrap = (/** @type {number} */ v) => ((v % m) + m) % m === 0 ? 0 : v % m;
  if (action === 'shift-back') return { downbeatShift: wrap(shift - 1) };
  if (action === 'shift-forward') return { downbeatShift: wrap(shift + 1) };
  return null;
}

class GridTools {
  /** @type {AppContext} */ ctx;
  /** @type {SongSession} */ session;

  /**
   * @param {AppContext} ctx
   * @param {SongSession} session
   */
  constructor(ctx, session) {
    this.ctx = ctx;
    this.session = session;
    /** wa-details @type {any} */ this.details = document.getElementById('grid-tools');
    /** wa-select @type {any} */ this.meter = document.getElementById('meter-select');
    this.uncertain = document.getElementById('grid-uncertain');
    /** wa-buttons @type {any[]} */ this.buttons = [...(this.details?.querySelectorAll('wa-button[data-grid]') ?? [])];
  }

  mount() {
    if (!this.details) return;
    this.details.addEventListener('click', (e) => {
      // A wa-button's `disabled` is a property; the click's target is the host.
      const btn = /** @type {any} */ (/** @type {HTMLElement} */ (e.target)?.closest?.('wa-button[data-grid]'));
      if (!btn || btn.disabled) return;
      this.apply(/** @type {any} */ (btn.dataset.grid));
    });
    this.meter?.addEventListener('change', () => {
      const v = this.meter?.value;
      this.run({ meter: v === '3' ? 3 : v === '4' ? 4 : null });
    });
    const s = this.session;
    s.addEventListener('loaded', () => this.render({ fresh: true }));
    s.addEventListener('analysis', () => this.render({ fresh: false }));
    s.addEventListener('regrid', () => this.render({ fresh: false }));
    s.addEventListener('loading', () => this.setDisabled(true));
    s.addEventListener('closed', () => this.setDisabled(true));
    this.render({ fresh: true });
  }

  /** @param {boolean} on */
  setDisabled(on) {
    for (const b of this.buttons) b.disabled = on;
    if (this.meter) this.meter.disabled = on;
  }

  /** @param {{ fresh: boolean }} o `fresh`: a song was just opened */
  render({ fresh }) {
    const s = this.session;
    const a = s.analysis;
    const grid = s.grid;
    const user = s.manifest?.user;
    if (!s.loaded || !a || !grid || !user) {
      this.setDisabled(true);
      return;
    }
    const busy = s.regridding;
    const scale = Number(user.tempoScale ?? 1);
    for (const b of this.buttons) {
      const action = /** @type {any} */ (b.dataset.grid);
      b.disabled = busy || gridPatch(action, user, grid.meter) === null;
    }
    if (this.meter) {
      this.meter.disabled = busy;
      this.meter.value = user.meter === 3 || user.meter === 4 ? String(user.meter) : 'auto';
    }
    const uncertain = Boolean(a.gridFlags?.uncertain);
    if (this.uncertain) this.uncertain.hidden = !uncertain;
    if (fresh && uncertain) this.details.open = true;
    this.details.dataset.tempoScale = String(scale);
  }

  /** @param {'double'|'half'|'shift-back'|'shift-forward'} action */
  apply(action) {
    const s = this.session;
    const user = s.manifest?.user;
    const grid = s.grid;
    if (!user || !grid) return;
    const patch = gridPatch(action, user, grid.meter);
    if (patch) this.run(patch);
  }

  /** @param {Record<string, any>} patch */
  async run(patch) {
    this.setDisabled(true);
    try {
      await this.session.regrid(patch);
    } catch (e) {
      if (!wasReported(e)) emit(this.ctx.bus, EV.ERROR, {
        message: `The beat grid could not be updated: ${e instanceof Error ? e.message : String(e)}`,
        detail: e instanceof Error ? e : String(e), fatal: false,
      });
    } finally {
      this.render({ fresh: false });
    }
  }
}

/**
 * Feature entry point (js/features.js): binds `#grid-tools`.
 * @param {AppContext} ctx
 */
export function mount(ctx) {
  const session = /** @type {any} */ (ctx.services).session;
  if (!session) return;
  new GridTools(ctx, session).mount();
}
