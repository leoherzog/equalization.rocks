// A finished song as one file, in the Songs view (ARCHITECTURE.md §15.13).
//
// - "Save as file" in the song's row writes the file and then offers it: with the system's Share on an iPhone or iPad that
//   takes it, and as a download everywhere.
// - The file input and the drop target of Songs also take such a file. It is unpacked and checked beside the library, a song
//   that is there already is replaced only after a question, and the manifest comes last, from the song store.
// Each file has a card with its progress below the songs, and one is worked on at a time. The work is in
// workers/song-file-worker.js. No DOM access at import time.

import { getDevice } from '../../shared/device.js';
import { holdAwake } from '../../shared/wake-lock.js';
import { EV, emit } from '../contracts/events.js';
import { OP, WORKER } from '../contracts/messages.js';
import { holdsLock, onLockAsked } from '../lock.js';
import * as opfs from '../storage/opfs.js';
import { defaultManifest, songPaths } from '../storage/song-store.js';
import { getWorker, terminateWorker } from '../util/worker-pool.js';
import { fmtBytes } from './format.js';
import { confirmDialog } from './modal.js';
import { setInnerAria, setProgress, setText } from './wa.js';

/** @typedef {import('../contracts/types.js').AppContext} AppContext */
/** @typedef {import('../contracts/types.js').FileProgress} FileProgress */
/** @typedef {import('../contracts/types.js').FileReadResult} FileReadResult */
/** @typedef {import('../contracts/types.js').FileWriteResult} FileWriteResult */

/** The card of one file. */
class Card {
  el = document.createElement('wa-card');
  heading = document.createElement('h3');
  bar = /** @type {any} */ (document.createElement('wa-progress-bar'));
  text = document.createElement('p');
  buttons = document.createElement('div');

  /** @param {string} title @param {string} name what the buttons are about */
  constructor(title, name) {
    this.name = name;
    this.heading.slot = 'header';
    this.heading.className = 'wa-heading-m';
    this.heading.textContent = title;
    this.bar.setAttribute('label', title);
    const body = document.createElement('div');
    body.className = 'wa-stack wa-gap-s';
    body.append(this.bar, this.text);
    this.buttons.slot = 'footer';
    this.buttons.className = 'wa-cluster wa-gap-s';
    this.el.append(this.heading, body, this.buttons);
    document.getElementById('import-jobs')?.append(this.el);
  }

  /** Bring the whole card into view. */
  async show() {
    await Promise.all([this.el, ...this.buttons.children].map((el) => /** @type {any} */ (el).updateComplete));
    this.el.scrollIntoView({ block: 'nearest' });
  }

  /** @param {string} label @param {Record<string, string>} attributes @param {() => unknown} [act] */
  button(label, attributes, act) {
    const button = document.createElement('wa-button');
    button.textContent = label;
    for (const [name, value] of Object.entries(attributes)) button.setAttribute(name, value);
    if (act) button.addEventListener('click', act);
    void setInnerAria(button, { 'aria-description': this.name });
    this.buttons.append(button);
    return button;
  }

  /** @param {FileProgress} progress */
  async progress({ value, max }) {
    setProgress(this.bar, value / max);
    if (this.max) return;
    this.max = max;
    setText(this.text, `${fmtBytes(max)}.`);
    const { usage, quota } = await opfs.usage();
    // Browsers only estimate both numbers, so the work goes on.
    if (quota && max > quota - usage) this.text.textContent += ' This device may not have enough storage for it.';
  }

  remove() {
    if (this.el.contains(document.activeElement)) document.getElementById('song-file')?.focus();
    this.el.remove();
  }
}

class SongFiles {
  /** Songs whose analysis is done: on a computer a song is 'ready' before that. @type {Set<string>} */ analysed = new Set();
  /** Settles when the last file is done. */ #turn = Promise.resolve();
  /** @type {Set<AbortController>} */ #stops = new Set();
  /** Songs that are being saved, or whose file waits in its card. @type {Map<string, { card: Card, close?: () => Promise<unknown> }>} */ #saved = new Map();

  /** @param {AppContext} ctx */
  constructor(ctx) {
    this.ctx = ctx;
    this.services = /** @type {any} */ (ctx.services);
    this.services.songs.addEventListener('change', (/** @type {CustomEvent} */ e) => this.note(e.detail.songId, e.detail.manifest));
    onLockAsked(() => {
      for (const stop of this.#stops) stop.abort();
      return this.#turn;
    });
  }

  /** @param {string} songId @param {any} manifest */
  note(songId, manifest) {
    if (manifest?.analysis?.status === 'done') this.analysed.add(songId);
    else this.analysed.delete(songId);
  }

  /**
   * Save a finished song as a file and offer it.
   * @param {string} songId
   */
  async save(songId) {
    const { title } = await this.services.songs.get(songId);
    const earlier = this.#saved.get(songId);
    if (earlier && !earlier.close) return void earlier.card.show();
    const closed = earlier?.close?.();
    const card = new Card(`Saving “${title}” as a file`, title);
    this.#saved.set(songId, { card });
    const saved = await this.#work(card, async (call) => {
      await closed;
      await this.services.session?.flush(); // the mix as it is now
      return /** @type {FileWriteResult} */ (await call(OP.FILE_WRITE, { songId }));
    });
    if (!saved) return void this.#saved.delete(songId);
    const { path, name, bytes } = saved;
    const file = new File([await opfs.getFile(path)], name, { type: 'application/zip' });
    const url = URL.createObjectURL(file);
    const close = async () => {
      this.#saved.delete(songId);
      card.remove();
      URL.revokeObjectURL(url);
      if (holdsLock()) await opfs.remove(path);
    };
    this.#saved.set(songId, { card, close });
    card.heading.textContent = `“${title}” as a file`;
    card.bar.remove();
    const { handheld, ios, webkit } = getDevice();
    card.text.textContent = `${fmtBytes(bytes)}. To play the song on another device, choose the file there under “Add a song”.${
      webkit && !handheld ? ' If Safari unpacks the file, switch off “Open “safe” files after downloading” in its settings and download it again.' : ''}`;
    // Chromium agrees to a ZIP in canShare() and refuses it in share().
    if (ios && navigator.canShare?.({ files: [file] })) {
      card.button('Share', { variant: 'brand', 'data-action': 'share' }, () => navigator.share({ files: [file] })
        .catch((err) => { if (err.name !== 'AbortError') this.#alert(title, err); }));
    }
    card.button('Download', { variant: 'brand', 'data-action': 'download', href: url, download: name });
    card.button('Close', { appearance: 'outlined', 'data-action': 'close' }, close);
    void card.show();
    this.ctx.announce(`The file of “${title}” is ready.`);
  }

  /**
   * Put the song of a file into the library.
   * @param {File} file
   */
  async open(file) {
    const { songs } = this.services;
    const card = new Card(`Opening “${file.name}”`, file.name);
    void opfs.persist();
    const title = await this.#work(card, async (call, signal) => {
      const { songId, manifest, path, files } = /** @type {FileReadResult} */ (await call(OP.FILE_READ, { file }));
      try {
        const old = await songs.get(songId);
        if (old && !(await confirmDialog({
          title: `Replace “${old.title}”?`,
          body: `This song is already on this device. The file replaces ${old.separation.status === 'done' ? 'its stems, its chords' : 'what is here of it'} and your settings for it.`,
          confirmLabel: 'Replace',
        }))) return null;
        signal.throwIfAborted();
        await this.#put(songId, manifest, path, files, old);
        return manifest.title;
      } finally {
        if (holdsLock()) await opfs.remove(path, { recursive: true });
      }
    });
    await this.services.importer?.refreshLibrary();
    if (title === null) return;
    card.remove();
    this.ctx.announce(`Ready to play: “${title}”.`);
  }

  /**
   * Move the files of a song to their place, and its manifest last. A song that was there counts as not finished meanwhile, so
   * after a failure it is still in the library, and its takes stay.
   * @param {string} songId @param {any} manifest @param {string[]} from @param {string[]} files @param {any} old its manifest, or null
   */
  async #put(songId, manifest, from, files, old) {
    const { importer, session, songs } = this.services;
    await importer?.cancelSong(songId);
    if (session?.songId === songId) await session.close();
    if (!holdsLock()) throw new DOMException('Another page runs Session Musician now', 'AbortError');
    const { dir } = songPaths(songId);
    if (old) {
      const { separation, analysis, followerRefs } = defaultManifest(old, old.createdAt);
      await songs.patch(songId, { separation, analysis, followerRefs });
      for (const name of ['stems', 'analysis']) await opfs.remove([...dir, name], { recursive: true });
    } else await opfs.remove(dir, { recursive: true });
    try {
      for (const file of files) {
        const to = [...dir, ...file.split('/')];
        const name = to.pop();
        const handle = /** @type {any} */ (await opfs.fileHandle([...from, ...file.split('/')]));
        await handle.move(await opfs.dir(to, { create: true }), name);
      }
      await songs.create(manifest, { replace: true });
    } catch (err) {
      if (!old) await opfs.remove(dir, { recursive: true });
      throw err;
    }
  }

  /**
   * One file after the other. The card goes when there is no result: after a cancel, or with an alert that says why.
   * @template T
   * @param {Card} card
   * @param {(call: (op: string, args: any) => Promise<unknown>, signal: AbortSignal) => Promise<T|null>} fn
   * @returns {Promise<T|null>}
   */
  async #work(card, fn) {
    const stop = new AbortController();
    const cancel = card.button('Cancel', { appearance: 'outlined', 'data-action': 'cancel' }, () => stop.abort());
    void card.show();
    this.#stops.add(stop);
    const before = this.#turn;
    /** @type {() => void} */ let done = () => {};
    this.#turn = new Promise((resolve) => { done = resolve; });
    await before;
    const release = holdAwake('song-file');
    let result = null;
    try {
      stop.signal.throwIfAborted();
      result = await fn((op, args) => getWorker(WORKER.SONG_FILE).call(op, args, {
        signal: stop.signal, onEvent: (/** @type {FileProgress} */ progress) => void card.progress(progress),
      }), stop.signal);
    } catch (/** @type {any} */ err) {
      if (err.name === 'QuotaExceededError') this.#alert(card.name, new Error(`Not enough storage: this needs ${fmtBytes(card.max ?? 0)}. Delete a song and try again.${opfs.mixerSpace()}`, { cause: err }));
      else if (err.name !== 'AbortError') this.#alert(card.name, err);
    } finally {
      terminateWorker(WORKER.SONG_FILE);
      release();
      this.#stops.delete(stop);
      done();
    }
    if (result === null) card.remove();
    else cancel.remove();
    return result;
  }

  /** @param {string} name @param {Error} err */
  #alert(name, err) {
    emit(this.ctx.bus, EV.ERROR, { message: `“${name}”: ${err.message}`, detail: err.name === 'SongFileError' ? undefined : err, fatal: false });
  }
}

/** @param {AppContext} ctx */
export async function install(ctx) {
  const services = /** @type {any} */ (ctx.services);
  services.songFile = new SongFiles(ctx);
  for (const { songId, status } of ctx.store.get('library')) {
    services.songFile.note(songId, await services.songs.get(songId));
    // Stems without a manifest: the page ended while the files of a new song moved to their place. An import has its manifest first.
    const paths = songPaths(songId);
    if (status !== 'failed' || await opfs.exists(paths.manifest) || !await opfs.exists([...paths.dir, 'stems'])) continue;
    await opfs.remove(paths.dir, { recursive: true });
    await services.songs.refreshLibrary();
  }
}

/** @param {AppContext} ctx */
export function mount(ctx) {
  const { songFile, importer } = /** @type {any} */ (ctx.services);
  document.getElementById('library-rows')?.addEventListener('click', (e) => {
    const button = /** @type {Element} */ (e.target).closest('wa-button[data-action="save-file"]');
    const row = /** @type {HTMLElement|null|undefined} */ (button?.closest('tr[data-song-id]'));
    if (row) void songFile.save(row.dataset.songId);
  });
  importer?.registerFileHandler({ accepts: (/** @type {File} */ f) => /\.zip$/i.test(f.name), handle: (/** @type {File} */ f) => songFile.open(f) });
  const input = /** @type {HTMLInputElement|null} */ (document.getElementById('song-file'));
  if (input) input.accept += ',.zip';
  if (!getDevice().handheld) return;
  const hint = document.createElement('p');
  hint.className = 'wa-caption-s';
  hint.textContent = 'Separated on a computer? Save the song as a file there and open it here.';
  document.getElementById('import-form')?.after(hint);
}
