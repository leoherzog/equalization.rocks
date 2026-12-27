// The Songs view (ARCHITECTURE.md §2.9, §11.1, §11.2).
//
// - Renders `store.library` into `#library-rows` from `#tpl-library-row`, filtered by `#library-filter`
//   (title or file name). Play → `ctx.services.session.open(songId)` and `#play`; it is disabled, with
//   the reason in the row, while a job holds the song or the song is not separated yet, but for a song that can
//   play as the full mix (`mixReady`). Delete → confirm → cancel the song's jobs (waiting until they have closed
//   their files) → `songs.delete`. Resume, or "Separate anyway" → `importer.continueJob(songId)`, which asks for
//   the original file when `mix.s16` is missing.
// - Puts first what waits for a tap (`#library-continue`): "Continue with <title>" while `ctx.services.restore` has a song of
//   a closed page, files that were not imported yet, and what to do after the page died in an import (§15.3).
// - Renders `store.imports` (queued, running and failed jobs) into `#import-jobs` from `#tpl-import-job`:
//   one wa-card per job, one `<li data-stage>` per §5.1 stage with a labelled wa-progress-bar and its state text. On a
//   phone or tablet the card also asks before the first download and says why the import waits.
// - Shows the storage in use (`#storage-use`) and the player's instrument under the file input.
// The importer (js/import/pipeline.js) wires the file input and the drop target. No DOM access at
// import time.

import { onViewChange, route, viewVisible } from './router.js';
import { confirmDialog } from './modal.js';
import { fmtBpm, fmtBytes, fmtIsoDuration, fmtPct, fmtTime } from './format.js';
import { EV, emit } from '../contracts/events.js';
import { INSTRUMENT_LABELS } from '../contracts/instruments.js';
import { stemsForModel } from '../contracts/stems.js';
import { getDevice } from '../../shared/device.js';
import { lastInput } from '../../shared/input-mode.js';
import { MODEL_NAMES, wasReported } from '../import/pipeline.js';
import { NO_ANALYSIS } from '../storage/song-store.js';
import { showStorage } from './storage-meter.js';
import { setInnerAria, setProgress, setText } from './wa.js';

/** "6 · HTDemucs" @param {string} modelId */
function stemsText(modelId) {
  let n = '?';
  try {
    n = String(stemsForModel(/** @type {any} */ (modelId)).length);
  } catch { /* not a separation model id */ }
  return `${n} · ${/** @type {Record<string, string>} */ (MODEL_NAMES)[modelId] ?? modelId}`;
}

/** @typedef {import('../contracts/types.js').AppContext} AppContext */

const ACTIVE = new Set(['queued', 'running', 'paused', 'cancelling']);

/** Whether to advise the Home Screen: only once it is known that Safari keeps the songs of such an app longer. */
const HOME_SCREEN_ADVICE = false;

/** Heading verb of a job card. @param {any} job */
function jobHeading(job) {
  if (job.status === 'failed') return job.kind === 'repair' ? 'Could not finish the analysis of ' : job.kind === 'regrid' ? 'Could not update the beat grid of ' : 'Could not import ';
  if (job.status === 'cancelling') return 'Cancelling ';
  if (job.kind === 'repair') return job.status === 'queued' ? 'Waiting to finish the analysis of ' : 'Finishing the analysis of ';
  if (job.kind === 'regrid') return job.status === 'queued' ? 'Waiting to update the beat grid of ' : 'Updating the beat grid of ';
  if (job.status === 'queued') return 'Waiting to import ';
  return job.kind === 'resume' ? 'Finishing the import of ' : 'Importing ';
}

/** Why a held song cannot be played. @param {any} job */
function holdReason(job) {
  if (job.status === 'queued') return job.kind === 'repair' || job.kind === 'regrid' ? 'Waiting for analysis' : 'Waiting to import';
  if (job.question) return 'Waiting for your answer below';
  if (job.kind === 'repair') return 'Finishing analysis';
  if (job.kind === 'regrid') return 'Updating the beat grid';
  return 'Still importing';
}

/** Give the focus to what stands in for a control that goes; after a touch the page stays where it is. @param {HTMLElement|null} el */
const focusInstead = (el) => el?.focus({ preventScroll: lastInput() === 'touch' });

/** Show or hide a part of an import card. @param {HTMLElement} card @param {HTMLElement} part @param {boolean} show */
function showPart(card, part, show) {
  const pressed = !show && part.contains(document.activeElement);
  part.hidden = !show;
  if (pressed) focusInstead(card.querySelector('h3'));
}

/** Queue order of a job id ("job-12" → 12). @param {string} id */
const numJob = (id) => Number(String(id).replace(/^job-/, '')) || 0;

class LibraryView {
  /** @type {AppContext} */ ctx;
  /** @type {Map<string, HTMLTableRowElement>} */ rows = new Map();
  /** @type {Map<string, HTMLElement>} */ cards = new Map();
  /** @type {any} */ usageTimer = null;

  /** @param {AppContext} ctx */
  constructor(ctx) {
    this.ctx = ctx;
    const $ = (/** @type {string} */ id) => document.getElementById(id);
    this.rowsEl = /** @type {HTMLTableSectionElement} */ ($('library-rows'));
    this.rowTpl = /** @type {HTMLTemplateElement} */ ($('tpl-library-row'));
    this.empty = $('library-empty');
    this.emptyText = this.empty?.textContent ?? '';
    this.filter = /** @type {HTMLInputElement|null} */ ($('library-filter'));
    this.waiting = $('library-continue');
    this.waitingTpl = /** @type {HTMLTemplateElement} */ ($('tpl-library-continue'));
    this.jobsEl = $('import-jobs');
    this.jobTpl = /** @type {HTMLTemplateElement} */ ($('tpl-import-job'));
    this.meter = /** @type {HTMLMeterElement|null} */ ($('storage-use'));
    this.meterText = $('storage-use-text');
    this.advice = $('storage-advice');
  }

  get importer() {
    return /** @type {any} */ (this.ctx.services).importer;
  }

  get songs() {
    return /** @type {any} */ (this.ctx.services).songs;
  }

  /** Active job (queued, running or cancelling) holding each song. */
  heldSongs() {
    /** @type {Map<string, any>} */
    const held = new Map();
    const jobs = Object.values(this.ctx.store.get('imports') ?? {}).sort((a, b) => numJob(a.jobId) - numJob(b.jobId));
    for (const j of jobs) {
      if (!j.songId || !ACTIVE.has(j.status)) continue;
      const cur = held.get(j.songId);
      if (!cur || (cur.status === 'queued' && j.status !== 'queued')) held.set(j.songId, j);
    }
    return held;
  }

  // ---- what waits for a tap -------------------------------------------------------------------------

  /** @returns {{ id: string, text: string, label?: string, act?: () => unknown, discard?: () => unknown }[]} */
  waitingItems() {
    const { restore } = /** @type {any} */ (this.ctx.services);
    const last = restore?.pending();
    const items = last ? [{ id: 'song', text: `Continue with “${last.title}”`, act: () => restore.open() }] : [];
    for (const r of this.importer?.resumable() ?? []) {
      const id = r.inboxId ?? r.songId;
      const act = () => this.importer.continueJob(id);
      const discard = () => this.importer.discard(id);
      if (r.killed === 'decode') {
        items.push({ id, text: `“${r.title}”: This file is too long for this device${r.seconds ? ` (${fmtTime(r.seconds, 0)})` : ''}. Try a shorter song.`, discard });
      } else if (r.inboxId) items.push({ id, text: `“${r.title}” is not imported yet.`, act, discard });
      else if (r.killed === 'separation') {
        items.push({ id, text: `“${r.title}”: This device ran out of memory while splitting.`, label: r.lighter ? 'Continue with the lighter model' : 'Try again', act });
      }
    }
    return items;
  }

  renderWaiting() {
    if (!this.waiting) return;
    const list = /** @type {HTMLElement} */ (this.waiting.firstElementChild);
    const items = this.waitingItems();
    const key = JSON.stringify(items.map((i) => [i.id, i.text, i.label]));
    if (this.waiting.dataset.key === key) return;
    this.waiting.dataset.key = key;
    if (list.contains(document.activeElement)) this.filter?.focus();
    list.replaceChildren(...items.map(({ text, label = 'Continue', act, discard }) => {
      const li = /** @type {HTMLElement} */ (/** @type {DocumentFragment} */ (this.waitingTpl.content.cloneNode(true)).firstElementChild);
      /** @type {HTMLElement} */ (li.querySelector('[data-field="text"]')).textContent = text;
      for (const [action, fn] of /** @type {const} */ ([['continue', act], ['discard', discard]])) {
        const button = /** @type {HTMLElement} */ (li.querySelector(`[data-action="${action}"]`));
        button.hidden = !fn;
        if (action === 'continue') setText(button, label);
        void setInnerAria(button, { 'aria-description': text });
        button.addEventListener('click', () => this.attempt(text, async () => fn?.()));
      }
      return li;
    }));
    this.waiting.hidden = !items.length;
  }

  /** Run what a button asks for and show what goes wrong. @param {string} what @param {() => Promise<unknown>} fn */
  async attempt(what, fn) {
    try {
      await fn();
    } catch (err) {
      if (wasReported(err)) return;
      emit(this.ctx.bus, EV.ERROR, { message: `${what}: ${err instanceof Error ? err.message : String(err)}`, detail: err instanceof Error ? err : String(err), fatal: false });
    }
  }

  // ---- library rows --------------------------------------------------------------------------------

  renderRows() {
    const all = /** @type {any[]} */ (this.ctx.store.get('library') ?? []);
    // A wa-input that was never typed in has the value null, not ''.
    const typed = String(this.filter?.value ?? '').trim();
    const q = typed.toLocaleLowerCase();
    const shown = q ? all.filter((r) => `${r.title} ${r.fileName ?? ''}`.toLocaleLowerCase().includes(q)) : all;
    const held = this.heldSongs();
    const keep = new Set(shown.map((r) => r.songId));
    for (const [id, tr] of this.rows) {
      if (keep.has(id)) continue;
      if (tr.contains(document.activeElement)) this.filter?.focus();
      tr.remove();
      this.rows.delete(id);
    }
    let prev = /** @type {Element|null} */ (null);
    for (const r of shown) {
      let tr = this.rows.get(r.songId);
      if (!tr) {
        tr = this.newRow(r.songId);
        this.rows.set(r.songId, tr);
      }
      this.updateRow(tr, r, held.get(r.songId) ?? null);
      // Move a row only when the order changed (moving the focused row would drop its focus).
      const expected = prev ? prev.nextElementSibling : this.rowsEl.firstElementChild;
      if (expected !== tr) {
        if (prev) prev.after(tr);
        else this.rowsEl.prepend(tr);
      }
      prev = tr;
    }
    if (this.empty) {
      this.empty.hidden = shown.length > 0;
      this.empty.textContent = all.length ? `No songs match “${typed}”.` : this.emptyText;
    }
  }

  /** @param {string} songId */
  newRow(songId) {
    const tr = /** @type {HTMLTableRowElement} */ (/** @type {DocumentFragment} */ (this.rowTpl.content.cloneNode(true)).firstElementChild);
    const key = `song-${songId.slice(0, 16)}`;
    tr.dataset.songId = songId;
    const th = /** @type {HTMLElement} */ (tr.querySelector('[data-field="title"]'));
    th.id = key;
    th.replaceChildren(document.createElement('span'), document.createElement('br'), document.createElement('small'));
    /** @type {HTMLElement} */ (th.lastElementChild).id = `${key}-note`;
    return tr;
  }

  /**
   * @param {HTMLTableRowElement} tr
   * @param {any} r SongSummary + fileName
   * @param {any|null} job active job holding the song
   */
  updateRow(tr, r, job) {
    const th = /** @type {HTMLElement} */ (tr.querySelector('[data-field="title"]'));
    const [titleEl, , note] = /** @type {HTMLElement[]} */ ([...th.children]);
    titleEl.textContent = r.title;
    // The group names the song for every button in it: an id reference on a wa-button would not reach the
    // button inside its shadow root.
    const group = /** @type {any} */ (tr.querySelector('wa-button-group'));
    const groupLabel = `Actions for ${r.title}`;
    if (group && group.label !== groupLabel) group.label = groupLabel;
    let noteText = r.fileName ?? '';
    let playable = r.status === 'ready';
    let resumable = false;
    if (job) {
      noteText = holdReason(job);
      playable = false;
    } else if (r.status === 'importing') {
      noteText = 'Still importing';
      playable = false;
    } else if (r.status === 'cancelled') {
      noteText = 'Import cancelled. Resume to finish it.';
      resumable = true;
    } else if (r.status === 'failed') {
      noteText = 'Import failed. Resume to try again.';
      resumable = true;
    } else if (r.status === 'incomplete') {
      noteText = 'Import not finished. Resume to finish it.';
      resumable = true;
    }
    const noBars = !job && r.error === NO_ANALYSIS && Boolean(r.modelId || r.skipped);
    if (noBars) {
      noteText = NO_ANALYSIS;
      resumable = true;
    }
    // Before its stems are done, or without them, the song plays as the full mix; without its bars, on a grid that is made up.
    const canPlay = r.mixReady && !['repair', 'regrid'].includes(job?.kind);
    const importing = Boolean(job) || r.status === 'importing';
    const fullMix = canPlay && !playable && (importing || !r.modelId);
    if (fullMix) {
      if (!importing && r.error === NO_ANALYSIS) noteText = NO_ANALYSIS;
      else if (!importing && r.skipped) noteText = 'Not separated.';
      noteText = `${noteText.replace(/\.?$/, '.')} You can play the full mix.`;
    }
    playable ||= canPlay;
    note.textContent = noteText;
    tr.dataset.status = job ? 'importing' : r.status;

    const length = /** @type {HTMLElement} */ (tr.querySelector('[data-field="length"]'));
    if (r.durationS > 0) {
      const t = document.createElement('time');
      t.dateTime = fmtIsoDuration(r.durationS);
      t.textContent = fmtTime(r.durationS, 0);
      length.replaceChildren(t);
    } else length.textContent = '—';

    const tempo = /** @type {HTMLElement} */ (tr.querySelector('[data-field="tempo"]'));
    if (Number.isFinite(r.bpm)) {
      const d = document.createElement('data');
      d.value = String(Math.round(r.bpm * 10) / 10);
      d.textContent = fmtBpm(r.bpm);
      tempo.replaceChildren(d);
    } else tempo.textContent = '—';

    /** @type {HTMLElement} */ (tr.querySelector('[data-field="stems"]')).textContent = r.modelId
      ? stemsText(r.modelId) : '—';

    const size = /** @type {HTMLElement} */ (tr.querySelector('[data-field="size"]'));
    const d = document.createElement('data');
    d.value = String(r.bytes ?? 0);
    d.textContent = fmtBytes(r.bytes ?? 0);
    size.replaceChildren(d);

    const open = /** @type {any} */ (tr.querySelector('wa-button[data-action="open"]'));
    open.disabled = !playable;
    // Why Play is disabled is read with the button; the inner control keeps it across re-renders.
    const reason = playable ? '' : noteText;
    if (open.dataset.reason !== reason) {
      open.dataset.reason = reason;
      void setInnerAria(open, { 'aria-description': reason || null });
    }
    const resume = /** @type {any} */ (tr.querySelector('wa-button[data-action="resume"]'));
    resume.hidden = !resumable;
    setText(resume, noBars ? 'Try again' : fullMix && r.skipped ? 'Separate anyway' : 'Resume');
    if (resume.hidden && resume === document.activeElement) open.focus();
    /** @type {HTMLElement} */ (tr.querySelector('wa-button[data-action="save-file"]')).hidden = !(/** @type {any} */ (this.ctx.services).songFile?.analysed.has(r.songId) && r.modelId && r.status === 'ready' && !job);
  }

  /** @param {MouseEvent} e */
  async onRowClick(e) {
    const btn = /** @type {any} */ (/** @type {Element} */ (e.target).closest('wa-button[data-action]'));
    const tr = /** @type {HTMLTableRowElement|null} */ (btn?.closest('tr[data-song-id]'));
    if (!btn || !tr || btn.disabled) return;
    const songId = /** @type {string} */ (tr.dataset.songId);
    const row = (this.ctx.store.get('library') ?? []).find((/** @type {any} */ r) => r.songId === songId);
    const title = row?.title ?? songId.slice(0, 12);
    await this.attempt(`“${title}”`, async () => {
      if (btn.dataset.action === 'open') await this.play(songId);
      else if (btn.dataset.action === 'delete') await this.remove(songId, title);
      else if (btn.dataset.action === 'resume') await this.importer?.continueJob(songId);
    });
  }

  /** @param {string} songId */
  async play(songId) {
    route('play');
    await /** @type {any} */ (this.ctx.services).session?.open?.(songId);
  }

  /** @param {string} songId @param {string} title */
  async remove(songId, title) {
    const ok = await confirmDialog({
      title: `Delete “${title}”?`,
      body: this.importer?.busy(songId)
        ? 'Its import is stopped, and its stems and analysis are removed from this device. You can import the file again later.'
        : 'Its stems and analysis are removed from this device. You can import the file again later.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    // Cancel first and wait until the job has closed its files (§5.1), then remove the folder.
    await this.importer?.cancelSong(songId);
    const session = /** @type {any} */ (this.ctx.services).session;
    if (this.ctx.store.get('song')?.songId === songId) await session?.close?.();
    const res = await this.songs.delete(songId);
    if (res?.ok === false) {
      const why = res.reason === 'locked' ? 'its files are still in use. Try again in a moment.' : 'it is still being imported.';
      throw new Error(`could not be deleted: ${why}`);
    }
    await this.importer?.refreshLibrary();
    this.ctx.announce(`Deleted “${title}”.`);
  }

  // ---- job cards ---------------------------------------------------------------------------------------

  renderJobs() {
    const jobs = Object.values(this.ctx.store.get('imports') ?? {}).sort((a, b) => numJob(a.jobId) - numJob(b.jobId));
    const keep = new Set(jobs.map((j) => j.jobId));
    for (const [id, card] of this.cards) {
      if (keep.has(id)) continue;
      if (card.contains(document.activeElement)) focusInstead(document.getElementById('song-file'));
      card.remove();
      this.cards.delete(id);
    }
    let prev = /** @type {Element|null} */ (null);
    for (const job of jobs) {
      let card = this.cards.get(job.jobId);
      if (!card) {
        card = this.newCard(job.jobId);
        this.cards.set(job.jobId, card);
        if (prev) prev.after(card);
        else this.jobsEl?.prepend(card);
      }
      this.updateCard(card, job);
      prev = card;
    }
  }

  /** @param {string} jobId */
  newCard(jobId) {
    const card = /** @type {HTMLElement} */ (/** @type {DocumentFragment} */ (this.jobTpl.content.cloneNode(true)).firstElementChild);
    const key = `import-${jobId}`;
    card.id = key;
    card.dataset.jobId = jobId;
    const heading = /** @type {HTMLElement} */ (/** @type {HTMLElement} */ (card.querySelector('[data-field="title"]')).parentElement);
    heading.id = `${key}-title`;
    for (const li of card.querySelectorAll('li[data-stage]')) {
      /** @type {HTMLElement} */ (li.querySelector('wa-progress-bar')).id = `${key}-${/** @type {HTMLElement} */ (li).dataset.stage}`;
    }
    /** @type {HTMLElement} */ (card.querySelector('wa-button[data-action="cancel-import"]')).addEventListener('click', () => {
      this.importer?.cancel(jobId);
    });
    const goOn = /** @type {HTMLElement} */ (card.querySelector('wa-button[data-action="go-on"]'));
    goOn.addEventListener('click', () => void this.importer?.continueJob(jobId));
    return card;
  }

  /** @param {HTMLElement} card @param {any} job */
  updateCard(card, job) {
    const cite = /** @type {HTMLElement} */ (card.querySelector('cite[data-field="title"]'));
    const heading = /** @type {HTMLElement} */ (cite.parentElement);
    const lead = heading.firstChild;
    if (lead && lead.nodeType === Node.TEXT_NODE) setText(lead, jobHeading(job));
    else heading.prepend(jobHeading(job));
    const title = job.title || job.fileName;
    setText(cite, title);
    card.dataset.status = job.status;
    const background = job.kind === 'repair' || job.kind === 'regrid';
    for (const li of /** @type {NodeListOf<HTMLElement>} */ (card.querySelectorAll('li[data-stage]'))) {
      const id = /** @type {string} */ (li.dataset.stage);
      const st = job.stages?.[id] ?? { state: 'waiting', value: 0, max: 1, label: '' };
      li.dataset.state = st.state;
      li.hidden = background && st.state === 'skipped'; // the li is class-less, so `hidden` hides it
      const bar = /** @type {any} */ (li.querySelector('wa-progress-bar'));
      const state = /** @type {HTMLElement} */ (li.querySelector('[data-field="state"]'));
      const running = st.state === 'running' && job.status !== 'queued';
      if (running) li.setAttribute('aria-busy', 'true');
      else li.removeAttribute('aria-busy');
      const max = st.max > 0 ? st.max : 1;
      if (st.state === 'done' || st.state === 'skipped') setProgress(bar, 1);
      else if (running && (st.value === null || st.value === undefined)) setProgress(bar, null); // the step reports no progress
      else setProgress(bar, Math.max(0, Math.min(max, st.value ?? 0)) / max);
      let text = st.label || '';
      if (!text && st.state === 'done') text = 'Done';
      if (st.state === 'running' && !text && st.value != null) text = fmtPct(Math.min(1, (st.value ?? 0) / max));
      if (st.state === 'waiting') text = 'Waiting';
      setText(state, text);
    }
    const line = (/** @type {string} */ field, /** @type {string} */ text) => {
      const p = /** @type {HTMLElement} */ (card.querySelector(`[data-field="${field}"]`));
      p.hidden = !text;
      if (text) setText(p, text);
    };
    line('error', job.status === 'failed' ? job.error ?? 'The import failed.' : '');
    line('note', job.status === 'failed' ? '' : job.note ?? '');
    line('keep-open', job.keepOpen ? 'Keep this page open.' : '');
    this.updateQuestion(card, job);
    const goOn = /** @type {HTMLElement} */ (card.querySelector('wa-button[data-action="go-on"]'));
    showPart(card, goOn, Boolean(job.songOpen));
    const btn = /** @type {any} */ (card.querySelector('wa-button[data-action="cancel-import"]'));
    setText(btn, job.status === 'failed' ? 'Dismiss' : job.status === 'cancelling' ? 'Cancelling…' : 'Cancel');
    btn.disabled = job.status === 'cancelling';
    // The button says which song it cancels; only written when the title changes (updates come several times a second).
    if (btn.dataset.describes !== title) {
      btn.dataset.describes = title;
      void setInnerAria(btn, { 'aria-description': title });
    }
  }

  /** The question before the first download. @param {HTMLElement} card @param {any} job */
  updateQuestion(card, { jobId, question }) {
    const box = /** @type {HTMLElement} */ (card.querySelector('[data-field="question"]'));
    if (box.hidden === !question) return;
    showPart(card, box, Boolean(question));
    if (!question) return;
    /** @type {HTMLElement} */ (box.querySelector('[data-field="question-text"]')).textContent = question.text;
    /** @type {HTMLElement} */ (box.querySelector('ul')).replaceChildren(...question.options.map((/** @type {any} */ { rung, label, hint }) => {
      const li = document.createElement('li');
      li.className = 'wa-stack wa-gap-2xs wa-align-items-start';
      const button = document.createElement('wa-button');
      button.textContent = label;
      button.dataset.rung = rung ?? '';
      button.addEventListener('click', () => this.importer?.answer(jobId, rung));
      li.append(button);
      if (hint) {
        const small = document.createElement('small');
        small.textContent = hint;
        li.append(small);
        void setInnerAria(button, { 'aria-description': hint });
      }
      return li;
    }));
    void this.showQuestion();
  }

  /** Scroll to an open question: the card lies below the songs, and nothing goes on without the answer. */
  async showQuestion() {
    const box = this.jobsEl?.querySelector('[data-field="question"]:not([hidden])');
    if (!box) return;
    // The buttons get their size, and the panel of the view shows, when they are drawn.
    const drawn = [document.getElementById('session-views'), ...box.querySelectorAll('wa-button')];
    await Promise.all(drawn.map((/** @type {any} */ el) => el?.updateComplete));
    await new Promise((resolve) => { requestAnimationFrame(resolve); });
    box.scrollIntoView({ block: 'center' });
  }

  // ---- storage --------------------------------------------------------------------------------------

  scheduleUsage() {
    if (this.usageTimer) return;
    this.usageTimer = setTimeout(async () => {
      this.usageTimer = null;
      try {
        showStorage(this.meter, this.meterText, await this.songs.usage());
        if (this.advice) {
          const lose = getDevice().webkit && this.rows.size > 0 && await navigator.storage?.persisted?.() === false;
          this.advice.hidden = !lose;
          this.advice.textContent = 'Safari may delete these songs if you do not visit for a week or more. Keep the original files.'
            + `${HOME_SCREEN_ADVICE ? ' Add this site to the Home Screen to keep them longer.' : ''}`;
        }
      } catch (e) {
        console.warn('library: storage estimate failed', e);
      }
    }, 300);
  }
}

/**
 * Feature mount (js/features.js): shows the library card and binds the library, the job cards,
 * the filter and the storage meter.
 * @param {AppContext} ctx
 */
export function mount(ctx) {
  const card = document.getElementById('library-card');
  if (card) card.hidden = false;
  const instrument = document.getElementById('import-instrument');
  const showInstrument = () => { if (instrument) setText(instrument, INSTRUMENT_LABELS[ctx.settings.get('instrument')]); };
  ctx.settings.subscribe('instrument', showInstrument);
  showInstrument();
  const view = new LibraryView(ctx);
  view.rowsEl.addEventListener('click', (e) => view.onRowClick(e));
  view.filter?.addEventListener('input', () => view.renderRows());
  ctx.store.subscribe('song', () => view.renderWaiting());
  ctx.store.subscribe('library', () => {
    view.renderRows();
    view.renderWaiting();
    view.scheduleUsage();
  });
  // Progress updates arrive several times a second: rows change only when the set of held songs does.
  let heldKey = '';
  ctx.store.subscribe('imports', () => {
    view.renderJobs();
    const key = [...view.heldSongs()].map(([id, j]) => `${id}:${j.kind}:${j.status}:${Boolean(j.question)}`).join('|');
    if (key !== heldKey) {
      heldKey = key;
      view.renderRows();
    }
    view.renderWaiting();
  });
  onViewChange(() => { if (viewVisible('library')) void view.showQuestion(); });
  view.renderJobs();
  view.renderRows();
  view.renderWaiting();
  view.scheduleUsage();
}
