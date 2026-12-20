// The Mixer card (ARCHITECTURE.md §2.10, §7.5, §8.6, §11.2, [UI §3c]).
//
// - One row per stem of the open song from `#tpl-mixer-row`, in model order with the instrument stem first,
//   flagged with `<mark>your part</mark>`. Each control is named by its column and row headers
//   (`aria-labelledby="mute-h mix-name-<stem>"` → "Mute Drums", "Volume Guitar", "Level Bass").
// - Mute and solo are checkboxes, volume a −60…+6 dB range with an `<output>` and a dB `aria-valuetext`; one
//   delegated `input` listener on `#stems` sends every change to `ctx.services.session.setStem`.
// - While Follow mode is on without headphones (§8.6) the instrument's mute box is checked and disabled with
//   the hint "Muted while following without headphones".
// - Fix round 4 (T4): the instrument row also says what muting "your part" takes away with it, worded per
//   separation model (`partNote`): SCNet's 4-stem "Other" is the guitar plus the keys and everything else except
//   drums, bass and vocals; HTDemucs's guitar stem can carry some keys and other instruments in the same range
//   (on a real multitrack, muting it removed about 29 % of the keys' energy). The note is a Femto tooltip on the
//   "your part" mark (`data-tooltip`, shown on hover and on focus, so the mark is focusable). Screen readers do
//   not read `data-tooltip`, so the same text also sits in a visually hidden `#mix-part-note`, which the mute box
//   names with `aria-describedby` ("mix-part-note", after "mix-guide-hint" while the guide is forced).
// - Instruments round (ARCHITECTURE §2.10 as built, D26, D31): the note is worded per instrument from the song's
//   own `store.song.instrument` (the setting it was opened with; `songPartNote`), grounded on a real multitrack:
//   HTDemucs's keys stem is mostly acoustic piano (a Rhodes and vibes went 52–60 % to Guitar), the bass stem takes a
//   synth bass too, the drums stem the percussion (a tambourine 88–97 %), the vocals stem every voice (harmonies
//   76–93 %). A part that is almost absent from its stem (`partMissing`) gets the empty-part note instead; the
//   legacy stem (guitar, or SCNet's "Other") keeps its text.
// - Level meters read the engine's per-stem analysers in requestAnimationFrame while the Play view shows.
// The footer's intensity controls belong to N3. No DOM access at import time.

import { STEM_LABELS } from '../contracts/stems.js';
import { MODELS } from '../contracts/models.js';
import { legacyRefStem, partMissing, partPresence } from '../contracts/instruments.js';
import { fmtDb } from './format.js';
import { onViewChange } from './router.js';

/** @typedef {import('../contracts/types.js').AppContext} AppContext */
/** @typedef {import('../contracts/types.js').StemName} StemName */
/** @typedef {import('../contracts/types.js').Intensity} Intensity */
/** @typedef {import('../play/session.js').SongSession} SongSession */

/** Meter floor (the `<meter min>`). */
const METER_MIN_DB = -60;
/** Text of the forced-mute hint (§2.10). */
export const FORCED_HINT = 'Muted while following without headphones';

/** Separation models by the name the Settings dialog uses for them. */
const MODEL_NAMES = Object.freeze({ htdemucs6s: 'HTDemucs', htdemucs6s_full: 'HTDemucs', scnet4: 'SCNet' });

/**
 * What muting "your part" also mutes, for the row's note (fix round 4). A 4-stem model (SCNet) has no guitar or keys
 * stem: the instrument stem is "Other", which is the instrument together with every instrument that is not drums,
 * bass or vocals. A 6-stem model (HTDemucs) separates the instrument, but its stem can also carry some of the
 * instruments that play in the same range (keys, other guitars, harmonica …). The bass, drums, vocals and keys
 * stems say what else they hold (instruments round); a part almost absent from a stem other than the legacy one
 * (`present` false) gets the empty-part text, with the share of bars where it reaches the stem.
 * @param {string|null|undefined} modelId the song's separation model
 * @param {StemName|null|undefined} stem the instrument stem
 * @param {string} [instrument] the player's instrument (the song's `instrument`): 'guitar', 'keys', …
 * @param {{ present?: boolean, share?: number|null }} [presence] `partPresence` of the stem (unknown = present)
 * @returns {string} empty when there is nothing to say (no instrument stem)
 */
export function partNote(modelId, stem, instrument = 'guitar', { present = true, share = null } = {}) {
  if (!stem) return '';
  const spec = modelId && Object.hasOwn(MODELS, modelId) ? /** @type {any} */ (MODELS)[modelId] : null;
  const name = /** @type {Record<string, string>} */ (MODEL_NAMES)[/** @type {string} */ (modelId)] ?? 'The separation model';
  const label = STEM_LABELS[stem] ?? stem;
  // The legacy stem (guitar, SCNet's "Other") never gets the empty-part text, as it is exempt from part-missing.
  // The view decides with `partMissing` (`songPartNote`); this keeps a raw presence from any caller to that rule.
  const legacy = spec?.kind === 'separation' ? legacyRefStem(/** @type {any} */ (modelId)) : null;
  if (present === false && legacy !== null && stem !== legacy) {
    const pct = Math.round((Number.isFinite(share) ? Number(share) : 0) * 100);
    return `This song’s ${label} stem is almost silent (your part reaches it in only ${pct} % of bars): your part is probably in another stem, so muting it changes little and Follow mode cannot follow you.`;
  }
  const keys = instrument === 'keys' || instrument === 'piano';
  if (stem === 'other') {
    const four = spec?.stems === 4;
    const mine = keys ? 'keys' : instrument === 'guitar' || !instrument ? 'guitar' : instrument;
    const alongside = keys ? 'the guitars' : 'the keys';
    return four
      ? `${name} makes only 4 stems, so “Other” is your ${mine} together with ${alongside} and every other instrument except drums, bass and vocals: muting it mutes all of them.`
      : `“Other” holds your ${mine} together with every instrument the other stems do not: muting it mutes all of them.`;
  }
  const owner = spec ? `${name}’s ${label.toLowerCase()} stem` : `The ${label.toLowerCase()} stem`;
  if (stem === 'piano') {
    return `${owner} holds mostly acoustic piano. Electric piano and similar keyboards can land in Guitar or Other instead, so they keep playing when you mute your part.`;
  }
  if (stem === 'bass') return `${owner} holds everything low it hears as bass (a synth bass too), so muting it takes that away as well.`;
  if (stem === 'drums') return `${owner} holds all the percussion (tambourine, shakers …), so muting it mutes those too.`;
  if (stem === 'vocals') return `${owner} holds every voice, lead and backing, so muting it mutes the harmonies too.`;
  const others = stem === 'guitar' ? 'some keys and other instruments' : 'some other instruments';
  return `${owner} can also carry ${others} in the same range, so muting it takes part of those away too.`;
}

/**
 * The open song's note as the view renders it. It is worded for the song's own instrument (`store.song.instrument`,
 * the setting the song was opened with), so it matches the row's stem while a change of the setting reopens the
 * song; the setting, then guitar, only when the song has none. The empty-part text follows the part-missing rule
 * (`partMissing`, D31), with the share of bars where the part reaches its stem.
 * @param {{ modelId?: string|null, instrumentStem?: StemName|null, instrument?: string|null }} song `store.song`
 * @param {string|null|undefined} setting `settings.instrument`
 * @param {Intensity|null|undefined} intensity the open song's analysis intensity (`session.analysis.intensity`)
 * @returns {string}
 */
export function songPartNote(song, setting, intensity) {
  const instrument = song.instrument ?? setting ?? 'guitar';
  const stem = song.instrumentStem;
  if (!partMissing(intensity, stem, /** @type {any} */ (song.modelId))) return partNote(song.modelId, stem, instrument);
  const { share } = partPresence(intensity, /** @type {StemName} */ (stem));
  return partNote(song.modelId, stem, instrument, { present: false, share });
}

/**
 * Row order: the instrument stem first, then the others in model order.
 * @param {readonly StemName[]} stems
 * @param {StemName|null} instrument
 * @returns {StemName[]}
 */
export function mixerOrder(stems, instrument) {
  return instrument && stems.includes(instrument) ? [instrument, ...stems.filter((s) => s !== instrument)] : [...stems];
}

class MixerView {
  /** @type {AppContext} */ ctx;
  /** @type {SongSession} */ session;
  /** @type {Map<StemName, { row: HTMLTableRowElement, mute: HTMLInputElement, solo: HTMLInputElement, vol: HTMLInputElement, out: HTMLOutputElement, meter: HTMLMeterElement, hint: HTMLElement|null, note: HTMLElement|null }>} */
  rows = new Map();
  /** @type {number|null} */ raf = null;
  /** @type {string} */ renderedKey = '';

  /**
   * @param {AppContext} ctx
   * @param {SongSession} session
   */
  constructor(ctx, session) {
    this.ctx = ctx;
    this.session = session;
    const $ = (/** @type {string} */ id) => /** @type {any} */ (document.getElementById(id));
    this.card = $('mixer-card');
    this.form = $('stems');
    this.body = $('mixer-rows');
    /** @type {HTMLTemplateElement} */ this.tpl = $('tpl-mixer-row');
    this.view = $('play');
  }

  mount() {
    if (!this.card || !this.body || !this.tpl) return;
    this.form?.addEventListener('input', (e) => this.onInput(/** @type {HTMLInputElement} */ (e.target)));
    const { store, settings } = this.ctx;
    store.subscribe('song', () => this.render());
    store.subscribe('mix', () => this.sync());
    store.subscribe('follow', () => this.sync());
    store.subscribe('transport', () => this.kick());
    settings.subscribe('headphones', () => this.sync());
    settings.subscribe('instrument', () => this.render());
    this.session.addEventListener('closed', () => this.render());
    onViewChange(() => this.kick());
    this.render();
  }

  /** Build the rows for the open song (once per song and stem set). */
  render() {
    const song = this.ctx.store.get('song');
    if (!song) {
      this.card.hidden = true;
      this.body.replaceChildren();
      this.rows.clear();
      this.renderedKey = '';
      return;
    }
    const order = mixerOrder(song.stems, song.instrumentStem);
    const note = songPartNote(song, this.ctx.settings.get('instrument'), this.session.analysis?.intensity);
    const key = `${song.songId}|${order.join()}|${song.instrumentStem}|${note}`;
    if (key !== this.renderedKey) {
      this.renderedKey = key;
      this.rows.clear();
      const trs = order.map((stem) => this.buildRow(stem, stem === song.instrumentStem, note));
      this.body.replaceChildren(...trs);
    }
    this.card.hidden = false;
    this.sync();
    this.kick();
  }

  /**
   * @param {StemName} stem
   * @param {boolean} isInstrument
   * @param {string} [noteText] what muting "your part" also mutes (`partNote`)
   */
  buildRow(stem, isInstrument, noteText = '') {
    const tr = /** @type {HTMLTableRowElement} */ (this.tpl.content.firstElementChild?.cloneNode(true));
    tr.dataset.stem = stem;
    const nameId = `mix-name-${stem}`;
    const th = /** @type {HTMLElement} */ (tr.querySelector('[data-field="name"]'));
    const name = document.createElement('span');
    name.id = nameId;
    name.textContent = STEM_LABELS[stem] ?? stem;
    th.replaceChildren(name);
    /** @type {HTMLElement|null} */
    let hint = null;
    /** @type {HTMLElement|null} */
    let note = null;
    if (isInstrument) {
      const mark = document.createElement('mark');
      mark.id = 'mix-part-mark';
      mark.textContent = 'your part';
      // The row header is named by the stem and the mark only (integration round 4): the guide hint and the
      // part note below describe the mute box (aria-describedby), so screen readers do not repeat them as the
      // header of every cell in the row.
      th.setAttribute('aria-labelledby', `${nameId} ${mark.id}`);
      hint = document.createElement('small');
      hint.id = 'mix-guide-hint';
      hint.hidden = true;
      hint.textContent = FORCED_HINT;
      th.append(' ', mark, hint);
      if (noteText) {
        // Femto tooltip on the mark: hover or focus shows it, so the mark takes keyboard focus. Femto's tooltip is
        // CSS-only and screen readers skip it, so the visually hidden copy below describes the mute box.
        mark.dataset.tooltip = noteText;
        mark.dataset.placement = 'bottom';
        mark.tabIndex = 0;
        note = document.createElement('span');
        note.id = 'mix-part-note';
        note.className = 'visually-hidden';
        note.textContent = noteText;
        th.append(note);
      }
    }
    const mute = /** @type {HTMLInputElement} */ (tr.querySelector('input[name="mute"]'));
    const solo = /** @type {HTMLInputElement} */ (tr.querySelector('input[name="solo"]'));
    const vol = /** @type {HTMLInputElement} */ (tr.querySelector('input[name="vol"]'));
    const out = /** @type {HTMLOutputElement} */ (tr.querySelector('output'));
    const meter = /** @type {HTMLMeterElement} */ (tr.querySelector('meter'));
    mute.id = `mix-mute-${stem}`;
    mute.value = stem;
    mute.setAttribute('aria-labelledby', `mute-h ${nameId}`);
    solo.id = `mix-solo-${stem}`;
    solo.value = stem;
    solo.setAttribute('aria-labelledby', `solo-h ${nameId}`);
    vol.id = `mix-vol-${stem}`;
    vol.dataset.stem = stem;
    vol.setAttribute('aria-labelledby', `vol-h ${nameId}`);
    out.htmlFor.value = vol.id;
    meter.id = `mix-level-${stem}`;
    meter.setAttribute('aria-labelledby', `lvl-h ${nameId}`);
    if (note) mute.setAttribute('aria-describedby', note.id);
    this.rows.set(stem, { row: tr, mute, solo, vol, out, meter, hint, note });
    return tr;
  }

  /** @param {HTMLInputElement} el */
  onInput(el) {
    const stem = /** @type {StemName} */ (el?.closest('tr')?.dataset.stem);
    if (!stem || !this.rows.has(stem)) return;
    if (el.name === 'mute') this.session.setStem(stem, { mute: el.checked });
    else if (el.name === 'solo') this.session.setStem(stem, { solo: el.checked });
    else if (el.name === 'vol') {
      const db = Number(el.value);
      this.session.setStem(stem, { volDb: db });
      this.renderVol(stem, db);
    }
  }

  /** @param {StemName} stem @param {number} db */
  renderVol(stem, db) {
    const r = this.rows.get(stem);
    if (!r) return;
    // Whole dB without a decimal ("−12 dB", "−11.5 dB"): the volume cell is narrow.
    const text = fmtDb(db, { decimals: Number.isInteger(db) ? 0 : 1 });
    if (r.out.textContent !== text) r.out.textContent = text;
    r.vol.setAttribute('aria-valuetext', text);
  }

  /** Reflect `store.mix` and the forced guide mute in the controls. */
  sync() {
    const mix = this.ctx.store.get('mix') ?? {};
    const song = this.ctx.store.get('song');
    const forced = this.session.guideForced;
    for (const [stem, r] of this.rows) {
      const m = mix[stem];
      if (!m) continue;
      const isInst = stem === song?.instrumentStem;
      const lock = isInst && forced;
      r.mute.checked = lock ? true : Boolean(m.mute);
      r.mute.disabled = lock;
      if (r.hint) r.hint.hidden = !lock;
      if (isInst) {
        const ids = [lock ? 'mix-guide-hint' : '', r.note ? r.note.id : ''].filter(Boolean).join(' ');
        if (ids) r.mute.setAttribute('aria-describedby', ids);
        else r.mute.removeAttribute('aria-describedby');
      }
      r.solo.checked = Boolean(m.solo);
      if (Number(r.vol.value) !== m.volDb) r.vol.value = String(m.volDb);
      this.renderVol(stem, m.volDb);
    }
  }

  /** Start the meter loop while a song is open and the Play view shows. */
  kick() {
    if (this.raf === null && this.rows.size && this.view && !this.view.hidden) this.raf = requestAnimationFrame(() => this.frame());
  }

  frame() {
    this.raf = null;
    const engine = this.session.engine;
    if (!this.rows.size || !engine || !this.view || this.view.hidden) return;
    const levels = engine.mixer.levels();
    let any = false;
    for (const [stem, r] of this.rows) {
      const db = levels[stem] ?? -Infinity;
      const v = Number.isFinite(db) ? Math.max(METER_MIN_DB, Math.min(0, db)) : METER_MIN_DB;
      if (Math.abs(r.meter.value - v) > 0.05) r.meter.value = v;
      if (v > METER_MIN_DB) any = true;
    }
    const st = this.ctx.store.get('transport')?.state;
    // Keep polling while playing, and until the meters have fallen back after a stop.
    if (st === 'playing' || st === 'count-in' || any) this.raf = requestAnimationFrame(() => this.frame());
  }
}

/**
 * Feature entry point (js/features.js): binds the Mixer card.
 * @param {AppContext} ctx
 */
export function mount(ctx) {
  const session = /** @type {any} */ (ctx.services).session;
  if (!session) return;
  new MixerView(ctx, session).mount();
}
