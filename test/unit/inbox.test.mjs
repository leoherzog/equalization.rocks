// The inbox of a phone or tablet (js/import/inbox.js, ARCHITECTURE.md §4.2). Run: node --test test/unit/inbox.test.mjs
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { Inbox } from '../../js/import/inbox.js';

/** The functions of js/storage/opfs.js that the inbox uses, in memory. */
function setup() {
  /** @type {Map<string, any>} */ const files = new Map();
  /** @type {string[]} */ const log = [];
  const key = (p) => p.join('/');
  const opfs = {
    writeJson: async (p, v) => { log.push(`json ${key(p)}`); files.set(key(p), structuredClone(v)); },
    readJson: async (p) => {
      const v = files.get(key(p));
      if (v === 'broken') throw new SyntaxError('no JSON');
      return v ?? null;
    },
    getFile: async (p) => files.get(key(p)),
    fileSize: async (p) => files.get(key(p))?.size ?? null,
    list: async (p) => [...files.keys()].filter((f) => f.startsWith(`${key(p)}/`)).map((f) => ({ name: f.split('/')[1], kind: 'file' })),
    remove: async (p) => { log.push(`remove ${key(p)}`); files.delete(key(p)); },
  };
  let allowed = true;
  const inbox = new Inbox({
    opfs, write: async (p, data) => { log.push(`write ${key(p)}`); files.set(key(p), data); },
    check: () => { if (!allowed) throw new Error('not here'); },
  });
  return { files, log, inbox, forbid: () => { allowed = false; } };
}

const song = (name = 'My song.m4a') => new File(['0123456789'], name, { type: 'audio/mp4' });

describe('Inbox', () => {
  test('the file comes before its JSON, and comes back under its own name', async () => {
    const { log, inbox } = setup();
    const entry = await inbox.add(song(), 63);
    assert.deepEqual(log, [`write inbox/${entry.id}`, `json inbox/${entry.id}.json`]);
    assert.deepEqual([entry.name, entry.size, entry.type, entry.seconds, typeof entry.at], ['My song.m4a', 10, 'audio/mp4', 63, 'number']);
    const file = await inbox.open((await inbox.list())[0]);
    assert.deepEqual([file.name, file.type, file.lastModified, await file.text()], ['My song.m4a', 'audio/mp4', entry.at, '0123456789']);
  });

  test('two files of the same name do not meet; the older one comes first', async () => {
    const { inbox } = setup();
    const [a, b] = [await inbox.add(song(), null), await inbox.add(song(), null)];
    assert.notEqual(a.id, b.id);
    await inbox.update({ ...b, at: a.at - 1 });
    assert.deepEqual((await inbox.list()).map((e) => e.id), [b.id, a.id]);
    await inbox.remove(b.id);
    assert.deepEqual((await inbox.list()).map((e) => e.id), [a.id]);
  });

  test('half a copy is cleared away: no JSON, a broken one, or too few bytes', async () => {
    const { files, inbox } = setup();
    const whole = await inbox.add(song(), null);
    files.set('inbox/half', new Blob(['01']));
    files.set('inbox/odd', new Blob(['01']));
    files.set('inbox/odd.json', 'broken');
    const cut = await inbox.add(song(), null);
    files.set(`inbox/${cut.id}`, new Blob(['0123']));
    assert.deepEqual((await inbox.list()).map((e) => e.id), [whole.id]);
    assert.deepEqual([...files.keys()].sort(), [`inbox/${whole.id}`, `inbox/${whole.id}.json`].sort());
  });

  test('a page that lost the lock changes nothing', async () => {
    const { files, inbox, forbid } = setup();
    const entry = await inbox.add(song(), null);
    forbid();
    await assert.rejects(inbox.update({ ...entry, name: 'x' }), { message: 'not here' });
    await assert.rejects(inbox.remove(entry.id), { message: 'not here' });
    assert.equal(files.size, 2);
  });
});
