// The Play view's header and Transport card (ARCHITECTURE.md §2.10, §7.7, §11.1–11.2, [UI §3d]).
//
// - Shows `#play-empty` while no song is open; otherwise `#transport` with the song title in `#play-song-title`
//   and the session's status ("Loading…", "Finishing analysis…") in `#play-status`.
// - Position: the timeline canvas, the `#position` scrubber and `#position-readout`, polled from
//   `engine.audibleState()` in requestAnimationFrame (§7.7). The scrubber's `aria-valuetext` changes at most
//   once per bar while playing.
// - Play/Pause (one button whose text changes, no aria-pressed), Stop, To start; the sections strip
//   (`aria-current` on the section being heard, `data-queued` from `store.cues`); tempo (50–150 %, a warning
//   under 75 %); the song's count-in override; the section loop.
// - `#debug-overlay` shows engine timing while Settings → `debugOverlay` is on.
// - Chords and key (added after integration round 4, §2.10 "As built: chord lane and key"): `renderSong` builds the
//   chord lane from `analysis.chords` and `analysis.key` (`chordLane`, chord-names.js) and hands it to the timeline,
//   so it appears, changes or goes with every 'loaded' and 'analysis' event (stage B after a repair, a regrid). The
//   chord at the position is the canvas's accessible equivalent: appended to `#position-readout` ("Bar 14.3 · 0:27.1
//   of 1:54 · B♭m7", with a spoken copy for screen readers; not during the count-in) and to the scrubber's
//   `aria-valuetext` ("…, chord B flat minor seven"). The header line under "Play" ends with the detected key
//   ("· C major"), whatever its confidence.
// Every action goes through `ctx.services.session`. No DOM access at import time.

import { EV, on } from '../contracts/events.js';
import { TEMPO_WARN_PCT } from '../play/session.js';
import { chordAt, chordLane, keyName, spokenNotes } from './chord-names.js';
import { barBeat, fmtBpm, fmtIsoDuration, fmtTime } from './format.js';
import { sessionActive } from './host-tab.js';
import { onViewChange } from './router.js';
import { TimelineCanvas } from './timeline-canvas.js';

/** @typedef {import('../contracts/types.js').AppContext} AppContext */
/** @typedef {import('../play/session.js').SongSession} SongSession */
/** @typedef {import('./chord-names.js').LaneChord} LaneChord */

/** Edge kinds drawn as markers on the timeline (the loop has its own range; seeks and ends are not cues). */
const MARKED_EDGES = new Set(['again', 'next', 'previous', 'vamp', 'out', 'improv']);

/** "1 minute 2 seconds" @param {number} s */
export function spokenTime(s) {
  const t = Math.max(0, Math.floor(s));
  const m = Math.floor(t / 60);
  const sec = t % 60;
  const part = (/** @type {number} */ n, /** @type {string} */ unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  return m ? `${part(m, 'minute')} ${part(sec, 'second')}` : part(sec, 'second');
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
  b.className = 'visually-hidden';
  b.textContent = spoken;
  return [a, b];
}

class PlayView {
  /** @type {AppContext} */ ctx;
  /** @type {SongSession} */ session;
  /** @type {TimelineCanvas|null} */ timeline = null;
  scrubbing = false;
  /** @type {number|null} */ raf = null;
  lastReadout = '';
  lastValueText = '';
  /** @type {number|null} */ lastBar = null;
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
    this.card = $('transport');
    /** @type {HTMLCanvasElement} */ this.canvas = $('timeline');
    /** @type {HTMLInputElement} */ this.position = $('position');
    this.readout = $('position-readout');
    /** @type {HTMLButtonElement} */ this.playBtn = $('play-pause');
    /** @type {HTMLButtonElement} */ this.stopBtn = $('stop');
    /** @type {HTMLButtonElement} */ this.startBtn = $('to-start');
    this.sectionList = $('section-list');
    /** @type {HTMLTemplateElement} */ this.sectionTpl = $('tpl-section-item');
    /** @type {HTMLInputElement} */ this.tempo = $('tempo');
    this.tempoReadout = $('tempo-readout');
    this.tempoWarning = $('tempo-warning');
    /** @type {HTMLInputElement} */ this.countIn = $('count-in');
    /** @type {HTMLSelectElement} */ this.countInBars = $('count-in-bars');
    /** @type {HTMLInputElement} */ this.loop = $('loop');
    /** @type {HTMLSelectElement} */ this.loopFrom = $('loop-from');
    /** @type {HTMLSelectElement} */ this.loopTo = $('loop-to');
    this.debug = $('debug-overlay');
  }

  /** Controls that need a loaded song. */
  get controls() {
    return [this.playBtn, this.stopBtn, this.startBtn, this.position, this.tempo, this.countIn, this.countInBars,
      this.loop, this.loopFrom, this.loopTo].filter(Boolean);
  }

  mount() {
    this.view?.querySelector('[data-placeholder]')?.remove();
    if (this.canvas) {
      this.timeline = new TimelineCanvas(this.canvas, { onSeek: (x) => this.session.seek(x, { quantize: 'beat' }) });
    }
    this.bind();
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
    store.subscribe('loop', (l) => this.renderLoop(l));
    store.subscribe('cues', () => this.renderQueued());
    settings.subscribe('debugOverlay', (v) => this.setDebug(Boolean(v)));
    on(bus, EV.EDGE_COMMITTED, (d) => this.onEdge(/** @type {any} */ (d).edge, true));
    on(bus, EV.EDGE_PASSED, (d) => this.onEdge(/** @type {any} */ (d).edge, false));
    on(bus, EV.EDGE_CANCELLED, (d) => this.onEdge(/** @type {any} */ (d).edge, false));
    onViewChange(() => this.kick());
    this.setDebug(Boolean(settings.get('debugOverlay')));
    this.setStatus(s.status);
    if (s.loaded) this.onLoaded();
    else this.onClosed();
  }

  bind() {
    this.playBtn?.addEventListener('click', () => this.session.togglePlay());
    this.stopBtn?.addEventListener('click', () => this.session.stop());
    this.startBtn?.addEventListener('click', () => this.session.toStart());

    const pos = this.position;
    if (pos) {
      pos.addEventListener('pointerdown', () => { this.scrubbing = true; });
      pos.addEventListener('input', () => {
        if (this.scrubbing) this.renderReadout(Number(pos.value), { preview: true });
      });
      pos.addEventListener('change', () => {
        this.scrubbing = false;
        this.session.seek(Number(pos.value), { quantize: 'beat' });
      });
      pos.addEventListener('pointerup', () => {
        // A click that did not change the value fires no change event.
        queueMicrotask(() => { this.scrubbing = false; });
      });
    }

    this.sectionList?.addEventListener('click', (e) => {
      const btn = /** @type {HTMLElement} */ (e.target)?.closest?.('button[data-section]');
      if (!btn || /** @type {HTMLButtonElement} */ (btn).disabled) return;
      this.session.seekToSection(Number(/** @type {HTMLElement} */ (btn).dataset.section));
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

  /** @param {HTMLSelectElement|null} sel */
  selectValue(sel) {
    if (!sel || sel.value === '') return undefined;
    const n = Number(sel.value);
    return Number.isInteger(n) ? n : undefined;
  }

  /** @param {string} text */
  setStatus(text) {
    if (this.statusEl) this.statusEl.textContent = text ?? '';
  }

  /** @param {boolean} on */
  setDisabled(on) {
    for (const el of this.controls) el.disabled = on;
    for (const b of this.sectionList?.querySelectorAll('button') ?? []) /** @type {HTMLButtonElement} */ (b).disabled = on;
  }

  /** @param {{ songId: string, title: string }} d */
  onLoading(d) {
    if (this.empty) this.empty.hidden = true;
    if (this.card) this.card.hidden = false;
    if (this.titleEl) this.titleEl.textContent = d.title ?? '';
    this.setDisabled(true);
  }

  onLoaded() {
    const s = this.session;
    const song = this.ctx.store.get('song');
    if (!s.loaded || !song) return;
    if (this.empty) this.empty.hidden = true;
    if (this.card) this.card.hidden = false;
    this.renderTitle();
    this.committed.clear();
    this.renderSong();
    this.setDisabled(false);
    this.renderCountIn(this.ctx.store.get('countIn'));
    this.renderLoop(this.ctx.store.get('loop'));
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
    if (this.card) this.card.hidden = true;
    if (this.titleEl) this.titleEl.textContent = '';
    this.sectionList?.replaceChildren();
    this.loopFrom?.replaceChildren();
    this.loopTo?.replaceChildren();
    this.committed.clear();
    this.chords = [];
    this.timeline?.setSong({ grid: null });
    // The card is hidden now; its controls go back to the markup's state (disabled only while loading).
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
    if (grid) meta.push(`${grid.meter}/4`);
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
    const items = sections.map((sec, i) => {
      const li = /** @type {HTMLElement} */ (this.sectionTpl.content.firstElementChild?.cloneNode(true));
      const btn = /** @type {HTMLButtonElement} */ (li.querySelector('button'));
      btn.dataset.section = String(i);
      // The full name, never shortened here (the timeline canvas abbreviates; fix round 4).
      btn.textContent = sec.name;
      const bars = sec.endBar - sec.startBar;
      btn.dataset.tooltip = bars > 1 ? `Bars ${sec.startBar + 1}–${sec.endBar}` : `Bar ${sec.startBar + 1}`;
      btn.dataset.placement = 'bottom';
      return li;
    });
    this.sectionList?.replaceChildren(...items);
    this.currentSection = -2;
    for (const sel of [this.loopFrom, this.loopTo]) {
      if (!sel) continue;
      sel.replaceChildren(...sections.map((sec, i) => new Option(sec.name, String(i))));
    }
    if (this.position) {
      this.position.max = String(grid.duration);
      this.position.step = '0.01';
    }
    const a = this.session.analysis;
    this.chords = chordLane(a?.chords, a?.key);
    this.timeline?.setSong({ grid, peaks: this.session.peaks, chords: this.chords });
    this.renderQueued();
    this.lastReadout = '';
    this.lastValueText = '';
    this.lastBar = null;
  }

  /** @param {any} t store.transport */
  onTransport(t) {
    if (!t || !this.session.loaded) return;
    const playing = t.state === 'playing' || t.state === 'count-in';
    if (this.playBtn) this.playBtn.textContent = playing ? 'Pause' : 'Play';
    if (this.tempo && Number(this.tempo.value) !== t.tempoPct) this.tempo.value = String(t.tempoPct);
    this.renderTempo(t.tempoPct);
    this.kick();
  }

  /** @param {number} pct */
  renderTempo(pct) {
    const bpm = this.session.analysis?.tempo?.songBpm;
    const bpmNow = bpm ? bpm * (pct / 100) : null;
    const text = bpmNow ? `${pct}% · ${fmtBpm(bpmNow, 0)}` : `${pct}%`;
    if (this.tempoReadout && this.tempoReadout.textContent !== text) this.tempoReadout.textContent = text;
    if (this.tempo) this.tempo.setAttribute('aria-valuetext', bpmNow ? `${pct} percent, ${Math.round(bpmNow)} BPM` : `${pct} percent`);
    const warn = pct < TEMPO_WARN_PCT;
    if (this.tempoWarning) {
      this.tempoWarning.hidden = !warn;
      this.tempoWarning.textContent = warn ? `Below ${TEMPO_WARN_PCT}% the stretched sound gets smeared and grainy.` : '';
    }
    if (this.tempo) {
      if (warn) this.tempo.setAttribute('aria-describedby', 'tempo-warning');
      else this.tempo.removeAttribute('aria-describedby');
    }
  }

  /** @param {{ enabled: boolean, bars: number }} c effective count-in */
  renderCountIn(c) {
    if (!c) return;
    if (this.countIn) this.countIn.checked = Boolean(c.enabled);
    if (this.countInBars) this.countInBars.value = String(c.bars);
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
    for (const btn of this.sectionList?.querySelectorAll('button[data-section]') ?? []) {
      const el = /** @type {HTMLElement} */ (btn);
      if (queued.has(Number(el.dataset.section))) el.dataset.queued = '';
      else delete el.dataset.queued;
    }
    this.timeline?.setMarkers(markers);
  }

  /** @param {any} edge @param {boolean} add */
  onEdge(edge, add) {
    if (!edge?.id) return;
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
    if (visible) {
      this.timeline?.draw({ x: st.x, playing });
      if (!this.scrubbing && this.position) {
        if (Math.abs(Number(this.position.value) - st.x) > 0.005) this.position.value = String(st.x);
      }
      if (!this.scrubbing) this.renderReadout(st.x, { state: st.state, bar: st.bar, beat: st.beat, playing });
      if (st.section !== this.currentSection) {
        this.currentSection = st.section;
        for (const btn of this.sectionList?.querySelectorAll('button[data-section]') ?? []) {
          if (Number(/** @type {HTMLElement} */ (btn).dataset.section) === st.section) btn.setAttribute('aria-current', 'true');
          else btn.removeAttribute('aria-current');
        }
      }
    }
    if (debugOn && now - this.lastDebug > 200) {
      this.lastDebug = now;
      this.renderDebug(st);
    }
    this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  /**
   * Position readout "Bar 12.3 · 1:02.5 of 3:42 · Am7" and the scrubber's aria-valuetext (both with the chord at
   * the position when the song has chords: the timeline's chord lane in text).
   * @param {number} x
   * @param {{ preview?: boolean, state?: string, bar?: number, beat?: number, playing?: boolean }} [o]
   */
  renderReadout(x, o = {}) {
    const grid = this.session.grid;
    if (!grid || !this.readout) return;
    const mp = o.bar === undefined ? grid.musicalPos(x) : { bar: o.bar, beat: o.beat ?? 0 };
    const D = grid.duration;
    const prefix = o.state === 'count-in' ? 'Counting in · ' : '';
    const pos = barBeat(mp.bar, mp.beat);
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
    // aria-valuetext: at most once per bar while playing.
    if (this.position && (!o.playing || mp.bar !== this.lastBar)) {
      this.lastBar = mp.bar;
      const barText = mp.bar < 0 ? 'Pickup' : `Bar ${mp.bar + 1} of ${grid.nBars}`;
      const text = `${barText}, ${spokenTime(x)}${chord ? `, chord ${chord.spoken}` : ''}`;
      if (text !== this.lastValueText) {
        this.lastValueText = text;
        this.position.setAttribute('aria-valuetext', text);
      }
    }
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
  if (!session) return; // js/play/session.js failed: the placeholder stays
  new PlayView(ctx, session).mount();
}
