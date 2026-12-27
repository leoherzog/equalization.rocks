// The Play view's header and Transport card (ARCHITECTURE.md §2.10, §7.7, §11.1–11.2).
//
// - Shows `#play-empty` while no song is open; otherwise `#transport` and `#practice` (tempo, count-in,
//   loop, beat grid, keys) with the song title in `#play-song-title` and the session's status ("Loading…",
//   "Finishing analysis…") in `#play-status`.
// - Position: the timeline canvas, the `#position` scrubber and `#position-readout`, polled from
//   `engine.audibleState()` in requestAnimationFrame (§7.7). The scrubber is a wa-slider: its spoken value comes
//   from its `valueFormatter`, which changes its text at most once per bar while playing. During a drag on either the
//   readout names the beat where the seek will land. The arrow keys on it go bar by bar.
// - Play/Pause (one button whose text changes, no aria-pressed), Stop, To start; the sections strip of wa-buttons
//   (accent look and `aria-current` on the section being heard; `data-queued` plus a clock icon from `store.cues`;
//   the bar range as a tooltip and a description); tempo (50–150 %, a warning under 75 % in the slider's
//   hint); the song's count-in override; the section loop.
// - For fingers, where the keys are missing: Play again in the Cues card and, while another view shows, beside Settings
//   (`#mini-play`); steps by a bar and of the tempo; `#quick-keys` (loop this section, hear my part, Previous, Tap tempo).
//   styles.css shows them on coarse pointers only.
// - What the system does to the sound (`store.audioLife`) goes to `#play-status` too, and to `#alerts` when a Play beside
//   Settings finds it taken; `#play-empty` offers the song of the last visit (`services.restore`); a sound that crackles
//   brings the offer of a larger buffer in `#alerts`.
// - `#debug-overlay` shows engine timing while Settings → `debugOverlay` is on.
// - Chords and key (§2.10): `renderSong` builds the
//   chord lane from `analysis.chords` and `analysis.key` (`chordLane`, chord-names.js) and hands it to the
//   chord strip (chord-strip.js) and to the timeline's hover title,
//   so it appears, changes or goes with every 'loaded' and 'analysis' event (stage B after a repair, a regrid). The
//   chord at the position is the strip's accessible equivalent: appended to `#position-readout` ("Bar 14.3 · 0:27.1
//   of 1:54 · B♭m7", with a spoken copy for screen readers; not during the count-in) and to the scrubber's
//   spoken value ("…, chord B flat minor seven"). The header line under "Play" ends with the detected key
//   ("· C major"), whatever its confidence.
// - What a song cannot do is off, with the reason in its description: your part without the stems (`session.mixOnly`);
//   the cues, the bar steps and the count-in without bars (`session.noBars`), where the readout names the part instead of
//   the bar.
// Every action goes through `ctx.services.session`. No DOM access at import time.

import { isCoarse, onCoarseChange } from '../../shared/device.js';
import { lastInput } from '../../shared/input-mode.js';
import { EV, emit, on } from '../contracts/events.js';
import { snapToGrid } from '../engine/planner.js';
import { NEEDS_STEMS, NO_BARS } from '../play/bare-grid.js';
import { ANNOUNCED, AUDIO_TEXT, TEMPO_WARN_PCT } from '../play/session.js';
import { chordAt, chordLane, keyName, spokenNotes } from './chord-names.js';
import { barBeat, fmtBpm, fmtIsoDuration, fmtTime } from './format.js';
import { sessionActive } from './host-tab.js';
import { currentView, onViewChange } from './router.js';
import { ChordStrip } from './chord-strip.js';
import { TimelineCanvas } from './timeline-canvas.js';
import { applyInnerAria, setInnerAria, setOptions, setPressed, setText } from './wa.js';

/** @typedef {import('../contracts/types.js').AppContext} AppContext */
/** @typedef {import('../play/session.js').SongSession} SongSession */
/** @typedef {import('./chord-names.js').LaneChord} LaneChord */

/** Edge kinds drawn as markers on the timeline (the loop has its own range; seeks and ends are not cues). */
const MARKED_EDGES = new Set(['again', 'next', 'previous', 'vamp', 'out', 'improv']);

/** The slider keys that go to the bar before or after. */
const BAR_KEYS = Object.freeze({ ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 });

/** The tempo buttons announce the tempo at most this often. */
const TEMPO_SAY_MS = 1000;

/** The bar range of a section for its button's tooltip and description: "Bars 18–33" or "Bar 5". @param {{ startBar: number, endBar: number }} sec */
function barsText(sec) {
  return sec.endBar - sec.startBar > 1 ? `Bars ${sec.startBar + 1}–${sec.endBar}` : `Bar ${sec.startBar + 1}`;
}

/** "1 minute 2 seconds" @param {number} s */
export function spokenTime(s) {
  const t = Math.max(0, Math.floor(s));
  const m = Math.floor(t / 60);
  const sec = t % 60;
  const part = (/** @type {number} */ n, /** @type {string} */ unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  return m ? `${part(m, 'minute')} ${part(sec, 'second')}` : part(sec, 'second');
}

/**
 * The start of the bar before or after the one at x, or null when there is none. The pickup before the first bar
 * counts as one.
 * @param {import('../contracts/grid.js').Grid} grid
 * @param {number} x
 * @param {number} dir −1 or 1
 * @returns {number|null}
 */
export function barStep(grid, x, dir) {
  const bar = grid.barAt(x).bar + dir;
  if (bar >= grid.nBars || bar < (grid.barStart(0) > 0 ? -1 : 0)) return null;
  return grid.barStart(bar);
}

/**
 * Text as shown, with a spoken copy for screen readers when the two differ ("B♭m7" / "B flat minor seven"): the
 * shown text is aria-hidden and the spoken one visually hidden. Plain text when they are equal.
 * @param {string} shown
 * @param {string} spoken
 * @returns {(string|HTMLElement)[]}
 */
function withSpoken(shown, spoken) {
  if (shown === spoken) return [shown];
  const a = document.createElement('span');
  a.setAttribute('aria-hidden', 'true');
  a.textContent = shown;
  const b = document.createElement('span');
  b.className = 'wa-visually-hidden';
  b.textContent = spoken;
  return [a, b];
}

class PlayView {
  /** @type {AppContext} */ ctx;
  /** @type {SongSession} */ session;
  /** @type {TimelineCanvas|null} */ timeline = null;
  /** A drag on the scrubber; `dragging`: on the timeline. */
  scrubbing = false;
  dragging = false;
  /** Where the last bar step lands, and when that is heard (Infinity: not known yet). @type {{ x: number, t: number }|null} */ step = null;
  /** The song that last began to load. @type {string|null} */ songId = null;
  /** Whether the timeline and the chord strip are in the window. */ inWindow = true;
  /** What `setPressed` last wrote. @type {Map<object, boolean>} */ pressed = new Map();
  /** Whether the larger buffer has been offered. */ offered = false;
  /** The session's status text. */ status = '';
  tempoSaid = -Infinity;
  /** @type {any} */ tempoTimer = null;
  /** @type {number|null} */ raf = null;
  lastReadout = '';
  lastValueText = '';
  /** @type {number|null} */ lastBar = null;
  /** Whether the last frame saw the transport moving (the scrubber's spoken value then changes once per bar). */
  playingNow = false;
  /** The tempo slider's spoken value last given, to re-render it only when the song's BPM changes it. */
  lastTempoText = '';
  /** @type {number} */ currentSection = -2;
  lastDebug = 0;
  /** @type {Map<string, { x: number, kind: string }>} */ committed = new Map();
  /** The chord lane of the open song (empty without chords). @type {LaneChord[]} */ chords = [];

  /**
   * @param {AppContext} ctx
   * @param {SongSession} session
   */
  constructor(ctx, session) {
    this.ctx = ctx;
    this.session = session;
    const $ = (/** @type {string} */ id) => /** @type {any} */ (document.getElementById(id));
    this.view = $('play');
    this.empty = $('play-empty');
    this.statusEl = $('play-status');
    this.titleEl = $('play-song-title');
    /** Transport, and the tempo, count-in and loop card below the cues. */
    this.cards = [$('transport'), $('practice')].filter(Boolean);
    /** @type {HTMLCanvasElement} */ this.canvas = $('timeline');
    this.chordStrip = new ChordStrip($('chord-strip'));
    /** wa-slider @type {any} */ this.position = $('position');
    this.readout = $('position-readout');
    /** wa-button @type {any} */ this.playBtn = $('play-pause');
    /** wa-button @type {any} */ this.miniPlay = $('mini-play');
    /** wa-buttons @type {any[]} */ this.playBtns = [this.playBtn, $('cue-play'), this.miniPlay].filter(Boolean);
    this.tempoSteps = $('tempo-steps');
    /** wa-button @type {any} */ this.loopHere = $('loop-here');
    /** wa-button @type {any} */ this.partMute = $('part-mute');
    /** The buttons for fingers: wa-buttons. @type {any[]} */
    this.touchBtns = [...document.querySelectorAll('#cue-play, #bar-steps > *, #quick-keys > *, #tempo-steps > *')];
    /** What works by bars: wa-buttons. @type {any[]} */
    this.barBtns = [...document.querySelectorAll('#bar-steps > *, #quick-keys > [data-cue], #cue-buttons [data-cue]')];
    /** wa-button @type {any} */ this.stopBtn = $('stop');
    /** wa-button @type {any} */ this.startBtn = $('to-start');
    this.sectionList = $('section-list');
    /** @type {HTMLTemplateElement} */ this.sectionTpl = $('tpl-section-item');
    /** wa-slider @type {any} */ this.tempo = $('tempo');
    this.tempoReadout = $('tempo-readout');
    this.tempoWarning = $('tempo-warning');
    /** wa-switch @type {any} */ this.countIn = $('count-in');
    /** wa-select @type {any} */ this.countInBars = $('count-in-bars');
    /** wa-switch @type {any} */ this.loop = $('loop');
    /** wa-select @type {any} */ this.loopFrom = $('loop-from');
    /** wa-select @type {any} */ this.loopTo = $('loop-to');
    this.debug = $('debug-overlay');
  }

  /** Controls that need a loaded song. */
  get controls() {
    return [this.playBtn, this.stopBtn, this.startBtn, this.position, this.tempo, this.countIn, this.countInBars,
      this.loop, this.loopFrom, this.loopTo].filter(Boolean);
  }

  mount() {
    if (this.canvas) {
      this.timeline = new TimelineCanvas(this.canvas, {
        onSeek: (x) => this.session.seek(x, { quantize: 'beat' }),
        onScrub: (x) => {
          this.dragging = x !== null;
          if (x !== null) this.renderReadout(this.landing(x));
        },
      });
      // Drawing them costs a phone much of its processor, and there they are often scrolled away.
      new IntersectionObserver((entries) => { this.inWindow = entries[entries.length - 1].isIntersecting; })
        .observe(/** @type {Element} */ (this.canvas.parentElement));
    }
    // The song of the last visit, offered under the empty view.
    /** wa-button @type {any} */ this.resumeBtn = document.createElement('wa-button');
    this.resumeBtn.hidden = true;
    this.resumeBtn.setAttribute('variant', 'brand');
    this.empty?.append(' ', this.resumeBtn);
    this.bind();
    // The key hints are declared on the hosts (data-aria-keyshortcuts); they belong on the controls inside.
    for (const card of this.cards) applyInnerAria(card);
    // The sliders speak their own text: the kit renders the formatter's result on the inner role=slider element.
    if (this.position) this.position.valueFormatter = (/** @type {number} */ x) => this.positionText(x);
    if (this.tempo) this.tempo.valueFormatter = (/** @type {number} */ v) => this.tempoText(v);
    const s = this.session;
    s.addEventListener('status', (e) => this.setStatus(/** @type {CustomEvent} */ (e).detail.text));
    s.addEventListener('loading', (e) => this.onLoading(/** @type {CustomEvent} */ (e).detail));
    s.addEventListener('loaded', () => this.onLoaded());
    s.addEventListener('analysis', () => this.onAnalysis());
    s.addEventListener('peaks', () => this.timeline?.setPeaks(s.peaks));
    s.addEventListener('closed', () => this.onClosed());
    const { store, settings, bus } = this.ctx;
    store.subscribe('transport', (t) => this.onTransport(t));
    store.subscribe('countIn', (c) => this.renderCountIn(c));
    store.subscribe('loop', (l) => { this.renderLoop(l); this.renderKeys(); });
    store.subscribe('cues', () => this.renderQueued());
    store.subscribe('mix', () => this.renderKeys());
    store.subscribe('follow', () => this.renderKeys());
    settings.subscribe('headphones', () => this.renderKeys());
    store.subscribe('audioLife', () => this.renderStatus());
    on(bus, EV.AUDIO_LIFE, (d) => { if (/** @type {any} */ (d).crackling) this.offerBuffer(); });
    settings.subscribe('debugOverlay', (v) => this.setDebug(Boolean(v)));
    on(bus, EV.EDGE_COMMITTED, (d) => this.onEdge(/** @type {any} */ (d).edge, true));
    on(bus, EV.EDGE_PASSED, (d) => this.onEdge(/** @type {any} */ (d).edge, false));
    on(bus, EV.EDGE_CANCELLED, (d) => this.onEdge(/** @type {any} */ (d).edge, false));
    onViewChange(() => {
      this.renderMini();
      this.renderEmpty();
      this.kick();
    });
    onCoarseChange(() => this.renderMini());
    this.setDebug(Boolean(settings.get('debugOverlay')));
    this.setStatus(s.status);
    if (s.loaded) this.onLoaded();
    else this.onClosed();
  }

  bind() {
    for (const btn of this.playBtns) btn.addEventListener('click', () => this.togglePlay());
    this.stopBtn?.addEventListener('click', () => this.session.stop());
    this.startBtn?.addEventListener('click', () => this.session.toStart());

    document.getElementById('bar-back')?.addEventListener('click', () => this.stepBar(-1));
    document.getElementById('bar-forward')?.addEventListener('click', () => this.stepBar(1));
    this.loopHere?.addEventListener('click', () => this.session.toggleLoopSection(!this.loopsHere));
    this.partMute?.addEventListener('click', () => this.session.toggleGuide());
    this.tempoSteps?.addEventListener('click', (e) => {
      const btn = /** @type {any} */ (/** @type {HTMLElement} */ (e.target)?.closest?.('wa-button[data-tempo]'));
      if (btn && !btn.disabled) this.stepTempo(Number(btn.dataset.tempo));
    });
    this.resumeBtn.addEventListener('click', () => {
      document.getElementById('play-title')?.focus(); // the button goes as soon as a song opens
      /** @type {any} */ (this.ctx.services).restore.open();
    });

    // `scroll-padding` in styles.css keeps the focus above the dock, but WebKit does not scroll for a wa-select. Not after a
    // touch: when the page moves under the finger, the tap misses.
    this.view?.addEventListener('focusin', (/** @type {FocusEvent} */ e) => {
      const el = /** @type {HTMLElement} */ (e.target);
      if (el.localName === 'wa-select' && isCoarse() && lastInput() !== 'touch') el.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    });

    const pos = this.position;
    if (pos) {
      pos.addEventListener('pointerdown', () => { this.scrubbing = true; });
      pos.addEventListener('input', () => {
        if (this.scrubbing) this.renderReadout(this.landing(Number(pos.value)));
      });
      // Before the kit's own handler: its step of 0.01 s ends on the beat that is already playing.
      pos.addEventListener('keydown', (e) => {
        const dir = Object.hasOwn(BAR_KEYS, e.key) ? BAR_KEYS[/** @type {keyof typeof BAR_KEYS} */ (e.key)] : 0;
        if (!dir || e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || pos.disabled) return;
        e.preventDefault();
        e.stopPropagation();
        // A held key runs through a song that stands still; a song that plays takes one step for each press.
        if (!e.repeat || !this.session.playing) this.stepBar(dir);
      }, { capture: true });
      pos.addEventListener('change', () => {
        this.scrubbing = false;
        this.session.seek(Number(pos.value), { quantize: 'beat' });
      });
      // A press that did not change the value fires no change event. A second finger that lifts ends no scrub.
      for (const type of ['pointerup', 'pointercancel']) {
        pos.addEventListener(type, () => queueMicrotask(() => { this.scrubbing = pos.hasAttribute('data-dragging'); }));
      }
      // A finger's pointerdown never arrives here (shared/touch-sliders.js).
      pos.addEventListener('slider-drag-start', () => { this.scrubbing = true; });
      pos.addEventListener('slider-drag-end', () => { this.scrubbing = false; });
    }

    this.sectionList?.addEventListener('click', (e) => {
      const btn = /** @type {any} */ (/** @type {HTMLElement} */ (e.target)?.closest?.('wa-button[data-section]'));
      if (!btn || btn.disabled) return;
      this.session.seekToSection(Number(btn.dataset.section));
    });

    this.tempo?.addEventListener('input', () => {
      if (!this.session.loaded) return;
      this.session.setTempo(Number(this.tempo.value));
      this.renderTempo(Number(this.tempo.value));
    });
    this.countIn?.addEventListener('change', () => this.session.setCountIn({ enabled: this.countIn.checked }));
    this.countInBars?.addEventListener('change', () => this.session.setCountIn({ bars: Number(this.countInBars.value) }));
    this.loop?.addEventListener('change', () => this.session.setLoop({
      enabled: this.loop.checked, fromSection: this.selectValue(this.loopFrom), toSection: this.selectValue(this.loopTo),
    }));
    this.loopFrom?.addEventListener('change', () => this.session.setLoop({ fromSection: this.selectValue(this.loopFrom) }));
    this.loopTo?.addEventListener('change', () => this.session.setLoop({ toSection: this.selectValue(this.loopTo) }));
  }

  /** @param {any} sel a wa-select (its value is null while nothing is selected) */
  selectValue(sel) {
    if (!sel || sel.value === null || sel.value === undefined || sel.value === '') return undefined;
    const n = Number(sel.value);
    return Number.isInteger(n) ? n : undefined;
  }

  /** Go to the start of the bar before or after this one. @param {number} dir −1 or 1 */
  stepBar(dir) {
    const grid = this.session.grid;
    const st = this.session.position();
    if (!grid || !st) return;
    // Quick presses count from where the last one goes, until that jump is heard.
    const x = barStep(grid, this.step && st.t < this.step.t ? this.step.x : st.x, dir);
    if (x === null) return;
    // On the beat: a jump that waits for the bar line would find the next bar already there.
    void this.session.seek(x, { quantize: 'beat' }).then((r) => { if (!r?.edge) this.step = null; });
    if (this.session.playing) this.step = { x: this.landing(x), t: Infinity };
  }

  /** Where a seek to x lands: on the nearest beat while the song plays, on x itself while it stands. @param {number} x */
  landing(x) {
    const grid = this.session.grid;
    return grid && this.session.playing ? Math.min(snapToGrid(grid, x, 'beat'), grid.duration - 0.01) : x;
  }

  /** Every tap counts at once, but only the last tempo of a quick run is spoken. @param {number} delta percent */
  stepTempo(delta) {
    clearTimeout(this.tempoTimer);
    const wait = this.tempoSaid + TEMPO_SAY_MS - performance.now();
    if (wait <= 0) {
      this.tempoSaid = performance.now();
      this.session.nudgeTempo(delta); // announces it
      return;
    }
    const pct = () => this.ctx.store.get('transport').tempoPct;
    this.session.setTempo(pct() + delta);
    this.tempoTimer = setTimeout(() => {
      this.tempoSaid = performance.now();
      this.ctx.announce(`Tempo ${pct()}%`);
    }, wait);
  }

  /** Play or pause. In another view a message says that the sound is taken: the two status lines are here. */
  async togglePlay() {
    await this.session.togglePlay();
    if (this.ctx.store.get('audioLife').state === 'blocked' && currentView() !== 'play') {
      emit(this.ctx.bus, EV.ERROR, { message: AUDIO_TEXT.blocked, fatal: false });
    }
  }

  /** @param {string} text */
  setStatus(text) {
    this.status = text ?? '';
    this.renderStatus();
  }

  /** What stopped the sound comes first, but Play cannot help a song that is still loading. */
  renderStatus() {
    const { state } = this.ctx.store.get('audioLife');
    const stopped = this.session.loaded ? AUDIO_TEXT[/** @type {keyof typeof AUDIO_TEXT} */ (state)] : '';
    const text = stopped || this.status;
    if (!this.statusEl) return;
    this.statusEl.setAttribute('aria-live', ANNOUNCED.includes(text) ? 'off' : 'polite'); // never said twice
    setText(this.statusEl, text);
  }

  /** The offer to go on with the song of the last visit. */
  renderEmpty() {
    const last = /** @type {any} */ (this.ctx.services).restore?.pending() ?? null;
    this.resumeBtn.hidden = !last;
    if (last) setText(this.resumeBtn, `Continue with ${last.title}`);
  }

  /** Play beside Settings: on a touch screen, while a song is open and another view shows. */
  renderMini() {
    if (this.miniPlay) this.miniPlay.hidden = !(this.session.loaded && isCoarse() && currentView() !== 'play');
  }

  /** Whether the loop repeats the section that sounds: only there "Loop here" ends it. */
  get loopsHere() {
    const { enabled, fromSection, toSection } = this.ctx.store.get('loop');
    const here = Math.max(0, this.currentSection);
    return enabled && here >= fromSection && here <= toSection;
  }

  /** The buttons for fingers: off without a song, and each where it can do nothing. */
  renderKeys() {
    const { session } = this;
    const { store } = this.ctx;
    const noPart = !session.canMutePart || session.guideForced;
    for (const btn of new Set([...this.touchBtns, ...this.barBtns])) {
      const why = session.noBars && this.barBtns.includes(btn) ? NO_BARS : session.mixOnly && btn === this.partMute ? NEEDS_STEMS : '';
      btn.disabled = Boolean(why) || (this.touchBtns.includes(btn) && !session.loaded) || (btn === this.partMute && noPart)
        || (btn.dataset.cue === 'tap-tempo' && Boolean(store.get('follow').enabled));
      if ((btn.dataset.reason ?? '') === why) continue;
      btn.dataset.reason = why;
      void setInnerAria(btn, { 'aria-description': why || null });
    }
    this.press(this.loopHere, this.loopsHere);
    // Pressed while you hear your part.
    this.press(this.partMute, !noPart && store.get('mix')[/** @type {string} */ (session.instrumentStem)]?.mute === false);
  }

  /** Show a toggle's state; nothing on no change, since the button would render again. @param {any} btn @param {boolean} on */
  press(btn, on) {
    if (!btn || this.pressed.get(btn) === on) return;
    this.pressed.set(btn, on);
    void setPressed(btn, on);
  }

  /** Once per page: the sound has gaps, and the setting that ends them costs some delay. */
  offerBuffer() {
    const alerts = document.getElementById('alerts');
    if (!alerts || this.offered) return;
    this.offered = true;
    const callout = document.createElement('wa-callout');
    callout.setAttribute('variant', 'warning');
    callout.setAttribute('size', 's');
    callout.setAttribute('role', 'alert');
    const row = document.createElement('div');
    row.className = 'wa-split wa-gap-s';
    const text = document.createElement('p');
    text.textContent = 'The sound crackles. Use a larger buffer?';
    const buttons = document.createElement('div');
    buttons.className = 'wa-cluster wa-gap-xs';
    for (const [label, appearance] of [['Use a larger buffer', 'accent'], ['Dismiss', 'plain']]) {
      const btn = document.createElement('wa-button');
      btn.setAttribute('size', 's');
      btn.setAttribute('appearance', appearance);
      btn.dataset.action = 'dismiss-alert'; // js/ui/errors.js takes the callout away
      btn.textContent = label;
      buttons.append(btn);
    }
    buttons.firstElementChild?.addEventListener('click', () => {
      this.ctx.settings.set('audioBuffer', 'steady');
      void /** @type {any} */ (this.session).restartAudio();
    });
    row.append(text, buttons);
    callout.append(row);
    alerts.prepend(callout);
  }

  /** @param {boolean} on */
  setDisabled(on) {
    for (const el of this.controls) el.disabled = on;
    for (const b of this.sectionList?.querySelectorAll('wa-button[data-section]') ?? []) /** @type {any} */ (b).disabled = on;
  }

  /** @param {{ songId: string, title: string }} d */
  onLoading(d) {
    if (this.empty) this.empty.hidden = true;
    for (const card of this.cards) card.hidden = false;
    if (this.titleEl) this.titleEl.textContent = d.title ?? '';
    this.setDisabled(true);
    this.renderKeys();
    this.renderMini();
    // On a stand the chords and the sections of a new song should show without a swipe, and above them what it waits for.
    if (d.songId !== this.songId && isCoarse()) this.statusEl.scrollIntoView({ block: 'start', behavior: 'instant' });
    this.songId = d.songId;
  }

  onLoaded() {
    const s = this.session;
    const song = this.ctx.store.get('song');
    if (!s.loaded || !song) return;
    if (this.empty) this.empty.hidden = true;
    for (const card of this.cards) card.hidden = false;
    this.renderTitle();
    this.committed.clear();
    this.renderSong();
    this.setDisabled(false);
    this.renderCountIn(this.ctx.store.get('countIn'));
    this.renderLoop(this.ctx.store.get('loop'));
    this.renderKeys();
    this.renderMini();
    this.onTransport(this.ctx.store.get('transport'));
    this.kick();
  }

  onAnalysis() {
    if (!this.session.loaded) return;
    this.renderTitle();
    this.renderSong();
    this.renderLoop(this.ctx.store.get('loop'));
    this.kick();
  }

  onClosed() {
    if (this.raf !== null) cancelAnimationFrame(this.raf);
    this.raf = null;
    if (this.empty) this.empty.hidden = false;
    for (const card of this.cards) card.hidden = true;
    if (this.titleEl) this.titleEl.textContent = '';
    this.songId = null;
    this.renderStatus();
    // The song that the page opened by itself may have failed: js/play/restore.js offers it once the session has let it go.
    void this.session.settled.then(() => setTimeout(() => this.renderEmpty()));
    this.renderKeys();
    this.renderMini();
    this.sectionList?.replaceChildren();
    for (const sel of [this.loopFrom, this.loopTo]) if (sel) void setOptions(sel, []);
    this.committed.clear();
    this.chords = [];
    this.timeline?.setSong({ grid: null });
    this.chordStrip.setSong([], 0);
    // The cards are hidden now; their controls go back to the markup's state (disabled only while loading).
    this.setDisabled(false);
    if (this.readout) this.readout.textContent = '';
    this.lastReadout = '';
  }

  renderTitle() {
    const song = this.ctx.store.get('song');
    const grid = this.session.grid;
    const a = this.session.analysis;
    if (!this.titleEl || !song) return;
    const meta = [fmtTime(song.durationS ?? grid?.duration ?? 0, 0)];
    if (a?.tempo?.songBpm) meta.push(fmtBpm(a.tempo.songBpm, 0));
    if (grid && !this.session.noBars) meta.push(`${grid.meter}/4`);
    const small = document.createElement('small');
    small.textContent = ` · ${meta.join(' · ')}`;
    // The detected key, not gated on key.conf (on real songs a right key can come with a confidence near 0); none
    // before stage B.
    const key = keyName(a?.key);
    if (key) small.append(' · ', ...withSpoken(key, spokenNotes(key)));
    this.titleEl.replaceChildren(document.createTextNode(song.title), small);
  }

  /** Sections strip, loop selects, scrubber range and the timeline for the current grid. */
  renderSong() {
    const grid = this.session.grid;
    if (!grid) return;
    const sections = grid.sections;
    const range = this.session.noBars ? (/** @type {{ start: number, end: number }} */ sec) => `${fmtTime(sec.start, 0)}–${fmtTime(sec.end, 0)}` : barsText;
    /** @type {any[]} */
    const buttons = [];
    const items = sections.map((sec, i) => {
      const li = /** @type {HTMLElement} */ (this.sectionTpl.content.firstElementChild?.cloneNode(true));
      const btn = /** @type {any} */ (li.querySelector('wa-button'));
      btn.id = `section-${i}`;
      btn.dataset.section = String(i);
      // The full name, never shortened here (the timeline canvas abbreviates).
      btn.textContent = sec.name;
      const tip = /** @type {HTMLElement} */ (li.querySelector('wa-tooltip'));
      tip.setAttribute('for', btn.id);
      tip.textContent = range(sec);
      buttons.push(btn);
      return li;
    });
    this.sectionList?.replaceChildren(...items);
    // A tooltip is not read with the button: the bar range is its description too.
    buttons.forEach((btn, i) => { void setInnerAria(btn, { 'aria-description': range(sections[i]) }); });
    this.currentSection = -2;
    void this.fillLoopSelects(sections);
    if (this.position) this.position.max = grid.duration;
    const a = this.session.analysis;
    this.chords = chordLane(a?.chords, a?.key);
    this.timeline?.setSong({ grid, peaks: this.session.peaks, chords: this.chords, bars: !this.session.noBars });
    this.chordStrip.setSong(this.chords, a?.tempo?.songBpm ?? 0);
    this.renderQueued();
    this.lastReadout = '';
    this.lastValueText = '';
    this.lastBar = null;
    // A new grid or chord lane changes the scrubber's spoken value at the same position: render it again.
    this.position?.requestUpdate?.();
  }

  /**
   * The loop selects get one option per section. A wa-select shows a value only once it has rendered the option,
   * so the loop is drawn again after the options are in place.
   * @param {{ name: string }[]} sections
   */
  async fillLoopSelects(sections) {
    const items = sections.map((sec, i) => ({ value: String(i), label: sec.name }));
    const here = String(Math.max(0, this.currentSection));
    const sels = [this.loopFrom, this.loopTo].filter(Boolean);
    await Promise.all(sels.map((sel) => setOptions(sel, items, sel.value ?? here)));
    if (this.session.grid?.sections === sections) this.renderLoop(this.ctx.store.get('loop'));
  }

  /** @param {any} t store.transport */
  onTransport(t) {
    if (!t || !this.session.loaded) return;
    const playing = t.state === 'playing' || t.state === 'count-in';
    if (!playing) this.step = null;
    for (const btn of this.playBtns) setText(btn, playing ? 'Pause' : 'Play');
    if (this.tempo && Number(this.tempo.value) !== t.tempoPct) this.tempo.value = Number(t.tempoPct);
    this.renderTempo(t.tempoPct);
    this.kick();
  }

  /** @param {number} pct */
  renderTempo(pct) {
    const bpm = this.session.analysis?.tempo?.songBpm;
    const bpmNow = bpm ? bpm * (pct / 100) : null;
    const text = bpmNow ? `${pct}% · ${fmtBpm(bpmNow, 0)}` : `${pct}%`;
    if (this.tempoReadout && this.tempoReadout.textContent !== text) this.tempoReadout.textContent = text;
    // The formatter reads the song's BPM; the slider re-renders by itself on a value change, not on a new song.
    const spoken = this.lastTempoText;
    if (this.tempo && this.tempoText(pct) !== spoken) this.tempo.requestUpdate?.();
    // The warning sits in the slider's hint slot, which the kit links to the slider as its description.
    const warn = pct < TEMPO_WARN_PCT;
    if (this.tempoWarning) {
      this.tempoWarning.hidden = !warn;
      this.tempoWarning.textContent = warn ? `Below ${TEMPO_WARN_PCT}% the stretched sound gets smeared and grainy.` : '';
    }
  }

  /** The tempo slider's spoken value: "80 percent, 96 BPM" (without the BPM before the analysis knows it). @param {number} pct */
  tempoText(pct) {
    const bpm = this.session.analysis?.tempo?.songBpm;
    const text = bpm ? `${pct} percent, ${Math.round(bpm * (pct / 100))} BPM` : `${pct} percent`;
    this.lastTempoText = text;
    return text;
  }

  /** @param {{ enabled: boolean, bars: number }} c effective count-in */
  renderCountIn(c) {
    if (!c) return;
    if (this.countIn) this.countIn.checked = Boolean(c.enabled);
    if (this.countInBars) this.countInBars.value = String(c.bars);
    const { noBars } = this.session;
    for (const el of [this.countIn, this.countInBars]) if (el && noBars) el.disabled = true;
    if (this.countIn) this.countIn.hint = noBars ? NO_BARS : '';
  }

  /** @param {{ enabled: boolean, fromSection: number|null, toSection: number|null }} l */
  renderLoop(l) {
    const grid = this.session.grid;
    if (!l || !grid) return;
    if (this.loop) this.loop.checked = Boolean(l.enabled);
    const here = Math.max(0, this.currentSection);
    if (this.loopFrom && grid.nSections) this.loopFrom.value = String(l.fromSection ?? here);
    if (this.loopTo && grid.nSections) this.loopTo.value = String(l.toSection ?? l.fromSection ?? here);
    if (l.enabled && l.fromSection !== null && l.toSection !== null && grid.nSections) {
      const a = grid.section(l.fromSection);
      const b = grid.section(l.toSection);
      this.timeline?.setLoop({ x0: a.start, x1: Math.min(b.end, grid.duration) });
    } else this.timeline?.setLoop(null);
  }

  /** `data-queued` on the target sections of queued cues, and timeline markers. */
  renderQueued() {
    const grid = this.session.grid;
    if (!grid) return;
    const pending = this.ctx.store.get('cues')?.pending ?? [];
    const queued = new Set();
    /** @type {{ x: number, kind: string }[]} */
    const markers = [];
    for (const p of pending) {
      let idx = Number.isInteger(p.section) ? p.section : grid.sections.findIndex((s) => s.name === p.label);
      if (idx < 0 && Number.isInteger(p.atBar)) idx = grid.sectionAtBar(p.atBar);
      if (idx >= 0) queued.add(idx);
      if (Number.isInteger(p.atBar) && p.atBar >= 0 && p.atBar <= grid.nBars) markers.push({ x: grid.barStart(p.atBar), kind: p.cue ?? 'cue' });
    }
    for (const m of this.committed.values()) markers.push(m);
    for (const btn of this.sectionList?.querySelectorAll('wa-button[data-section]') ?? []) {
      const el = /** @type {HTMLElement} */ (btn);
      const icon = el.querySelector(':scope > wa-icon[slot="end"]');
      if (queued.has(Number(el.dataset.section))) {
        el.dataset.queued = '';
        // A cue that is not only a colour: a clock at the end of the button, named for screen readers.
        if (!icon) {
          const clock = document.createElement('wa-icon');
          clock.slot = 'end';
          clock.setAttribute('name', 'clock');
          clock.setAttribute('label', 'queued');
          el.append(clock);
        }
      } else {
        delete el.dataset.queued;
        icon?.remove();
      }
    }
    this.timeline?.setMarkers(markers);
  }

  /** @param {any} edge @param {boolean} add */
  onEdge(edge, add) {
    if (!edge?.id) return;
    // The jump of the last bar step, not of an earlier one, which can be heard while the last is on its way.
    if (edge.kind === 'seek' && edge.landX === this.step?.x) this.step = edge.status === 'cancelled' ? null : { x: edge.landX, t: edge.tOut };
    if (add && MARKED_EDGES.has(edge.kind)) this.committed.set(edge.id, { x: edge.cutX, kind: edge.kind });
    else if (!this.committed.delete(edge.id)) return;
    this.renderQueued();
  }

  /** @param {boolean} on */
  setDebug(on) {
    if (!this.debug) return;
    this.debug.hidden = !on;
    if (!on) this.debug.textContent = '';
    this.kick();
  }

  /** Start the frame loop if a song is loaded. */
  kick() {
    if (this.raf === null && this.session.loaded) this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  /**
   * One animation frame: position readout, scrubber, current section, timeline, debug overlay.
   * @param {number} now
   */
  frame(now) {
    this.raf = null;
    const s = this.session;
    const engine = s.engine;
    if (!s.loaded || !engine) return;
    const visible = this.view && !this.view.hidden;
    const debugOn = this.debug && !this.debug.hidden;
    // The next view change or transport change restarts the loop. On a host tab the debug overlay is not
    // showing either, so it must not keep the loop alive.
    if ((!visible && !debugOn) || !sessionActive()) return;
    const st = s.position() ?? engine.audibleState();
    const playing = st.state === 'playing' || st.state === 'count-in';
    this.playingNow = playing;
    if (visible) {
      if (this.inWindow) this.timeline?.draw({ x: st.x, playing });
      if (!this.scrubbing && this.position) {
        // On the slider's 0.01 s step grid (an off-step value is invalid), and only when that value changes:
        // each write re-renders the slider.
        const max = Number(this.position.max);
        const v = Math.min(Math.round(Math.max(0, st.x) * 100) / 100, Number.isFinite(max) ? Math.floor(max * 100) / 100 : Infinity);
        if (Number(this.position.value) !== v) this.position.value = v;
      }
      if (!this.scrubbing && !this.dragging) this.renderReadout(st.x, { state: st.state, bar: st.bar, beat: st.beat, playing });
      if (st.section !== this.currentSection) {
        this.currentSection = st.section;
        for (const btn of this.sectionList?.querySelectorAll('wa-button[data-section]') ?? []) {
          const el = /** @type {HTMLElement} */ (btn);
          const current = Number(el.dataset.section) === st.section;
          el.setAttribute('appearance', current ? 'accent' : 'outlined');
          el.setAttribute('variant', current ? 'brand' : 'neutral');
          void setInnerAria(el, { 'aria-current': current ? 'true' : null });
          if (current) this.showSection(el);
        }
        this.press(this.loopHere, this.loopsHere);
      }
    }
    if (debugOn && now - this.lastDebug > 200) {
      this.lastDebug = now;
      this.renderDebug(st);
    }
    this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  /** Bring the current section into the row, where it is one row that scrolls (styles.css); the page stays. @param {HTMLElement} btn */
  showSection(btn) {
    const list = /** @type {HTMLElement} */ (this.sectionList);
    if (list.scrollWidth <= list.clientWidth) return;
    const row = list.getBoundingClientRect();
    const box = btn.getBoundingClientRect();
    list.scrollLeft += box.left + box.width / 2 - row.left - row.width / 2;
  }

  /**
   * Position readout "Bar 12.3 · 1:02.5 of 3:42 · Am7" (with the chord at the position when the song has chords:
   * the chord strip in text). The scrubber speaks `positionText` through its formatter.
   * @param {number} x
   * @param {{ state?: string, bar?: number, beat?: number, playing?: boolean }} [o]
   */
  renderReadout(x, o = {}) {
    const grid = this.session.grid;
    if (!grid || !this.readout) return;
    if (this.inWindow) this.chordStrip.draw(x);
    const mp = o.bar === undefined ? grid.musicalPos(x) : { bar: o.bar, beat: o.beat ?? 0 };
    const D = grid.duration;
    const prefix = o.state === 'count-in' ? 'Counting in · ' : '';
    const pos = this.session.noBars ? grid.section(grid.sectionAt(x)).name : barBeat(mp.bar, mp.beat);
    const chord = chordAt(this.chords, x)?.name ?? null;
    // Not during the count-in: with its prefix and a long symbol the line would wrap at 390 px and move the buttons.
    const shownChord = prefix ? null : chord;
    const key = `${prefix}${pos}|${fmtTime(x)}|${D}|${shownChord?.symbol ?? ''}`;
    if (key !== this.lastReadout) {
      this.lastReadout = key;
      const t1 = document.createElement('time');
      t1.dateTime = fmtIsoDuration(Math.max(0, x));
      t1.textContent = fmtTime(Math.max(0, x));
      const t2 = document.createElement('time');
      t2.dateTime = fmtIsoDuration(D);
      t2.textContent = fmtTime(D, 0);
      this.readout.replaceChildren(`${prefix}${pos} · `, t1, ' of ', t2);
      if (shownChord) this.readout.append(' · ', ...withSpoken(shownChord.symbol, `chord ${shownChord.spoken}`));
    }
  }

  /**
   * The scrubber's spoken value, "Bar 12 of 40, 1 minute 2 seconds, chord A minor seven". While the song plays
   * it changes at most once per bar, so a screen reader is not flooded; while paused or scrubbing it follows x, and
   * a drag names the beat where the seek will land.
   * @param {number} x
   */
  positionText(x) {
    const grid = this.session.grid;
    if (!grid) return spokenTime(x);
    if (this.scrubbing) x = this.landing(x);
    const { noBars } = this.session;
    const bar = noBars ? grid.sectionAt(x) : grid.musicalPos(x).bar;
    if (this.playingNow && !this.scrubbing && bar === this.lastBar && this.lastValueText) return this.lastValueText;
    this.lastBar = bar;
    const chord = chordAt(this.chords, x)?.name ?? null;
    const barText = noBars ? grid.section(bar).name : bar < 0 ? 'Pickup' : `Bar ${bar + 1} of ${grid.nBars}`;
    this.lastValueText = `${barText}, ${spokenTime(x)}${chord ? `, chord ${chord.spoken}` : ''}`;
    return this.lastValueText;
  }

  /** @param {any} st engine.audibleState() */
  renderDebug(st) {
    const engine = this.session.engine;
    if (!engine || !this.debug) return;
    const p = engine.planner;
    const b = engine.clipBudget;
    const ac = /** @type {any} */ (engine.context);
    const stats = ac?.playbackStats;
    const sec = st.section >= 0 && this.session.grid ? this.session.grid.section(st.section).name : '—';
    const ms = (/** @type {number} */ v) => `${(v * 1000).toFixed(0)} ms`;
    const lines = [
      `state ${st.state}  run ${st.runId}  tempo ${engine.tempoPct}%`,
      `x ${st.x.toFixed(3)} s  a ${st.a.toFixed(3)} s  rate ${st.rate.toFixed(4)}`,
      `${barBeat(st.bar, st.beat)}  section ${st.section} ${sec}`,
      `t ${st.t.toFixed(3)}  latency ${ms(engine.latencyS)}  L_sched ${p ? ms(p.lSched) : '—'}`,
      `clips ${b.clips}/${b.maxClips}  seeks ${b.seekClips}/${b.maxSeekClips}${b.resetPending ? '  reset pending' : ''}`,
      `output ${ms(ac?.outputLatency ?? 0)}  base ${ms(ac?.baseLatency ?? 0)}${stats ? `  underruns ${stats.underrunEvents}` : ''}`,
    ];
    this.debug.textContent = lines.join('\n');
  }
}

/**
 * Feature entry point (js/features.js): binds the Play view and the Transport card.
 * @param {AppContext} ctx
 */
export function mount(ctx) {
  const session = /** @type {any} */ (ctx.services).session;
  if (!session) return; // js/play/session.js failed to load or install
  new PlayView(ctx, session).mount();
}
