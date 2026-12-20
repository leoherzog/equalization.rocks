// The Songs view (ARCHITECTURE.md §2.9, §11.1, §11.2, [UI §3b]).
//
// - Renders `store.library` into `#library-rows` from `#tpl-library-row`, filtered by `#library-filter`
//   (title or file name). Play → `ctx.services.session.open(songId)` and `#play`; it is disabled, with
//   the reason in the row, while a job holds the song or the song is not separated yet. Delete →
//   confirm → cancel the song's jobs (waiting until they have closed their files) → `songs.delete`.
//   Resume → `importer.resume(songId)`, or, when `mix.s16` is missing, `importer.askForFile(songId)`
//   (the picked file's SHA-256 must be the song id).
// - Renders `store.imports` (queued, running and failed jobs) into `#import-jobs` from `#tpl-import-job`:
//   one card per job, one `<li data-stage>` per §5.1 stage with a labelled `<progress>`.
// - Shows the storage meter `#storage-use`.
// The importer (js/import/pipeline.js) wires the file input and the drop target. No DOM access at
// import time.

import { route } from './router.js';
import { confirmDialog } from './modal.js';
import { fmtBpm, fmtBytes, fmtIsoDuration, fmtPct, fmtTime } from './format.js';
import { EV, emit } from '../contracts/events.js';
import { stemsForModel } from '../contracts/stems.js';
import { MODEL_NAMES } from '../import/pipeline.js';

/** "6 · HTDemucs" @param {string} modelId */
function stemsText(modelId) {
  let n = '?';
  try {
    n = String(stemsForModel(/** @type {any} */ (modelId)).length);
  } catch { /* not a separation model id */ }
  return `${n} · ${/** @type {Record<string, string>} */ (MODEL_NAMES)[modelId] ?? modelId}`;
}

/** @typedef {import('../contracts/types.js').AppContext} AppContext */

const ACTIVE = new Set(['queued', 'running', 'cancelling']);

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
  if (job.kind === 'repair') return 'Finishing analysis';
  if (job.kind === 'regrid') return 'Updating the beat grid';
  return 'Still importing';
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
    this.jobsEl = $('import-jobs');
    this.jobTpl = /** @type {HTMLTemplateElement} */ ($('tpl-import-job'));
    this.meter = /** @type {HTMLMeterElement|null} */ ($('storage-use'));
    this.meterText = $('storage-use-text');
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

  // ---- library rows --------------------------------------------------------------------------------

  renderRows() {
    const all = /** @type {any[]} */ (this.ctx.store.get('library') ?? []);
    const q = (this.filter?.value ?? '').trim().toLocaleLowerCase();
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
      this.empty.textContent = all.length ? `No songs match “${this.filter?.value.trim()}”.` : this.emptyText;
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
    for (const b of tr.querySelectorAll('button[data-action]')) b.setAttribute('aria-describedby', key);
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

    const open = /** @type {HTMLButtonElement} */ (tr.querySelector('button[data-action="open"]'));
    open.disabled = !playable;
    open.setAttribute('aria-describedby', playable ? th.id : `${th.id} ${note.id}`);
    const resume = /** @type {HTMLButtonElement} */ (tr.querySelector('button[data-action="resume"]'));
    resume.hidden = !resumable;
    if (resume.hidden && resume === document.activeElement) open.focus();
  }

  /** @param {MouseEvent} e */
  async onRowClick(e) {
    const btn = /** @type {HTMLButtonElement|null} */ (/** @type {Element} */ (e.target).closest('button[data-action]'));
    const tr = /** @type {HTMLTableRowElement|null} */ (btn?.closest('tr[data-song-id]'));
    if (!btn || !tr || btn.disabled) return;
    const songId = /** @type {string} */ (tr.dataset.songId);
    const row = (this.ctx.store.get('library') ?? []).find((/** @type {any} */ r) => r.songId === songId);
    const title = row?.title ?? songId.slice(0, 12);
    try {
      if (btn.dataset.action === 'open') await this.play(songId);
      else if (btn.dataset.action === 'delete') await this.remove(songId, title);
      else if (btn.dataset.action === 'resume') await this.resume(songId);
    } catch (err) {
      emit(this.ctx.bus, EV.ERROR, { message: `“${title}”: ${err instanceof Error ? err.message : String(err)}`, detail: err instanceof Error ? err : String(err), fatal: false });
    }
  }

  /** @param {string} songId */
  async play(songId) {
    if (this.importer?.busy(songId)) return;
    route('play');
    await /** @type {any} */ (this.ctx.services).session?.open?.(songId);
  }

  /** @param {string} songId @param {string} title */
  async remove(songId, title) {
    const ok = await confirmDialog({
      title: `Delete “${title}”?`,
      body: this.importer?.busy(songId)
        ? 'Its import is stopped, and its stems and analysis are removed from this computer. You can import the file again later.'
        : 'Its stems and analysis are removed from this computer. You can import the file again later.',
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

  /** @param {string} songId */
  async resume(songId) {
    if (!this.importer) return;
    if (await this.importer.needsFile(songId)) this.importer.askForFile(songId);
    else this.importer.resume(songId);
  }

  // ---- job cards ---------------------------------------------------------------------------------------

  renderJobs() {
    const jobs = Object.values(this.ctx.store.get('imports') ?? {}).sort((a, b) => numJob(a.jobId) - numJob(b.jobId));
    const keep = new Set(jobs.map((j) => j.jobId));
    for (const [id, card] of this.cards) {
      if (keep.has(id)) continue;
      if (card.contains(document.activeElement)) /** @type {HTMLElement|null} */ (document.getElementById('song-file'))?.focus();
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
    const h2 = /** @type {HTMLElement} */ (card.querySelector('h2'));
    h2.id = `${key}-title`;
    card.setAttribute('aria-labelledby', h2.id);
    for (const li of card.querySelectorAll('li[data-stage]')) {
      const label = /** @type {HTMLLabelElement} */ (li.querySelector('label'));
      const progress = /** @type {HTMLProgressElement} */ (li.querySelector('progress'));
      progress.id = `${key}-${/** @type {HTMLElement} */ (li).dataset.stage}`;
      label.htmlFor = progress.id;
      const detail = document.createElement('small');
      detail.dataset.detail = '';
      label.append(' ', detail);
    }
    const err = document.createElement('p');
    err.dataset.field = 'error';
    err.hidden = true;
    /** @type {HTMLElement} */ (card.querySelector('ol')).after(err);
    /** @type {HTMLElement} */ (card.querySelector('button[data-action="cancel-import"]')).addEventListener('click', () => {
      this.importer?.cancel(jobId);
    });
    return card;
  }

  /** @param {HTMLElement} card @param {any} job */
  updateCard(card, job) {
    const h2 = /** @type {HTMLElement} */ (card.querySelector('h2'));
    const cite = /** @type {HTMLElement} */ (h2.querySelector('cite[data-field="title"]'));
    const lead = h2.firstChild;
    if (lead && lead.nodeType === Node.TEXT_NODE) lead.textContent = jobHeading(job);
    else h2.prepend(jobHeading(job));
    cite.textContent = job.title || job.fileName;
    card.dataset.status = job.status;
    const background = job.kind === 'repair' || job.kind === 'regrid';
    for (const li of /** @type {NodeListOf<HTMLElement>} */ (card.querySelectorAll('li[data-stage]'))) {
      const id = /** @type {string} */ (li.dataset.stage);
      const st = job.stages?.[id] ?? { state: 'waiting', value: 0, max: 1, label: '' };
      li.dataset.state = st.state;
      li.hidden = background && st.state === 'skipped';
      const label = /** @type {HTMLLabelElement} */ (li.querySelector('label'));
      const progress = /** @type {HTMLProgressElement} */ (li.querySelector('progress'));
      const detail = /** @type {HTMLElement} */ (label.querySelector('[data-detail]'));
      const running = st.state === 'running' && job.status !== 'queued';
      if (running) label.setAttribute('aria-busy', 'true');
      else label.removeAttribute('aria-busy');
      const max = st.max > 0 ? st.max : 1;
      if (st.state === 'done' || st.state === 'skipped') {
        progress.max = 1;
        progress.value = 1;
      } else if (running && (st.value === null || st.value === undefined)) {
        progress.removeAttribute('value'); // indeterminate while the step reports no progress
      } else {
        progress.max = max;
        progress.value = Math.max(0, Math.min(max, st.value ?? 0));
      }
      let text = st.label || '';
      if (!text && st.state === 'done') text = 'Done';
      if (st.state === 'running' && !text && st.value != null) text = fmtPct(Math.min(1, (st.value ?? 0) / max));
      if (st.state === 'waiting') text = '';
      detail.textContent = text;
    }
    const err = /** @type {HTMLElement} */ (card.querySelector('[data-field="error"]'));
    err.hidden = job.status !== 'failed';
    err.textContent = job.status === 'failed' ? job.error ?? 'The import failed.' : '';
    const btn = /** @type {HTMLButtonElement} */ (card.querySelector('button[data-action="cancel-import"]'));
    btn.textContent = job.status === 'failed' ? 'Dismiss' : job.status === 'cancelling' ? 'Cancelling…' : 'Cancel';
    btn.disabled = job.status === 'cancelling';
    btn.setAttribute('aria-describedby', h2.id);
  }

  // ---- storage meter ------------------------------------------------------------------------------

  scheduleUsage() {
    if (this.usageTimer) return;
    this.usageTimer = setTimeout(async () => {
      this.usageTimer = null;
      try {
        const { usage, quota } = await this.songs.usage();
        if (this.meter) {
          this.meter.max = 1;
          this.meter.value = quota > 0 ? Math.min(1, usage / quota) : 0;
        }
        if (this.meterText) this.meterText.textContent = quota > 0 ? `${fmtBytes(usage)} used of about ${fmtBytes(quota)} this site may use.` : `${fmtBytes(usage)} used.`;
      } catch (e) {
        console.warn('library: storage estimate failed', e);
      }
    }, 300);
  }
}

/**
 * Feature mount (js/features.js): shows the import and library cards, removes the view placeholder and
 * binds the library, the job cards, the filter and the storage meter.
 * @param {AppContext} ctx
 */
export function mount(ctx) {
  for (const id of ['import', 'library-card']) {
    const el = document.getElementById(id);
    if (el) el.hidden = false;
  }
  document.querySelector('#library [data-placeholder]')?.remove();
  const view = new LibraryView(ctx);
  view.rowsEl.addEventListener('click', (e) => view.onRowClick(e));
  view.filter?.addEventListener('input', () => view.renderRows());
  ctx.store.subscribe('library', () => {
    view.renderRows();
    view.scheduleUsage();
  });
  // Progress updates arrive several times a second: rows change only when the set of held songs does.
  let heldKey = '';
  ctx.store.subscribe('imports', () => {
    view.renderJobs();
    const key = [...view.heldSongs()].map(([id, j]) => `${id}:${j.kind}:${j.status}`).join('|');
    if (key !== heldKey) {
      heldKey = key;
      view.renderRows();
    }
  });
  view.renderJobs();
  view.renderRows();
  view.scheduleUsage();
}
