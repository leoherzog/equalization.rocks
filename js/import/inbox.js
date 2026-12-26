// The inbox (ARCHITECTURE.md §4.2): on a phone or tablet a picked file is copied to `inbox/<id>` before anything else, with
// `inbox/<id>.json` beside it. A page that dies before the song exists then loses no choice, and the original, which an
// Android picker may lend only for a moment, is not needed again. Pure at import time.

/**
 * @typedef {{ id: string, name: string, size: number, type: string, at: number, seconds: number|null, decoding?: boolean,
 *             died?: boolean }} InboxEntry
 *  at: when the file was picked; seconds: its length as far as known; decoding: its decode has begun; died: the page died in it
 */

const DIR = 'inbox';

export class Inbox {
  #opfs;
  #write;
  #check;

  /**
   * @param {{ opfs: typeof import('../storage/opfs.js'), write: (path: string[], data: Blob) => Promise<unknown>, check: () => void }} o
   *  write: writes a large file; check: throws when this page may not write (as `write` does)
   */
  constructor({ opfs, write, check }) {
    this.#opfs = opfs;
    this.#write = write;
    this.#check = check;
  }

  /**
   * @param {File} file
   * @param {number|null} seconds
   * @returns {Promise<InboxEntry>}
   */
  async add(file, seconds) {
    const entry = { id: crypto.randomUUID(), name: file.name, size: file.size, type: file.type ?? '', at: Date.now(), seconds };
    await this.#write([DIR, entry.id], file);
    await this.update(entry); // last: only a whole copy has its JSON
    return entry;
  }

  /** The copy, under the name that the file had. @param {InboxEntry} entry @returns {Promise<File>} */
  async open({ id, name, type, at }) {
    return new File([await this.#opfs.getFile([DIR, id])], name, { type, lastModified: at });
  }

  /** @param {InboxEntry} entry the changed entry */
  async update(entry) {
    this.#check();
    await this.#opfs.writeJson([DIR, `${entry.id}.json`], entry);
  }

  /** @param {string} id */
  async remove(id) {
    this.#check();
    await this.#opfs.remove([DIR, `${id}.json`]);
    await this.#opfs.remove([DIR, id]);
  }

  /**
   * What an earlier page left behind, the oldest first. Half a copy is removed. Call it before the first `add()`.
   * @returns {Promise<InboxEntry[]>}
   */
  async list() {
    /** @type {InboxEntry[]} */ const entries = [];
    for (const { name } of await this.#opfs.list([DIR])) {
      if (name.endsWith('.json')) continue;
      const entry = await this.#opfs.readJson([DIR, `${name}.json`]).catch(() => null);
      if (entry && await this.#opfs.fileSize([DIR, name]) === entry.size) entries.push(entry);
      else await this.remove(name);
    }
    return entries.sort((a, b) => a.at - b.at);
  }
}
