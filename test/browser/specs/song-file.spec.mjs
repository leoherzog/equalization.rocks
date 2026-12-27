// song-file spec (ARCHITECTURE.md §15.13): a finished song goes through "Save as file" and the file input of Songs, on a
// computer and on Chromium that looks like Safari on an iPhone (test/browser/fakes.js). The saved file is left as
// song-file.session.zip in the folder of the test songs, for test/browser/song-file-engine.html in the other engines.
//
//   node tools/run-browser-tests.mjs song-file

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { noSidewaysScroll } from '../touch.mjs';
import { choose, dialogShown, openSession, selectTab, wantStep } from '../wa.mjs';

export const device = ['desktop', 'phone'];
export const timeout = 420;

const SONGS = process.env.SESSION_TESTSONGS || path.join(process.env.S || path.dirname(process.env.SESSION_PW), 'testsongs');
const TITLE = 'A Song / With “Signs”: 100%';
const NAME = 'A Song - With “Signs”- 100%.session.zip';
/** What the browser may take more while it opens a song of four minutes. */
const LONG_MB = 60;
const MODEL_FILES = /_models|huggingface|onnxruntime|\.wasm|\.onnx/;

export default async ({ page: first, baseURL, launch, log, device: on, profileDir }) => {
  const failures = [];
  const metrics = {};
  const check = (cond, msg) => { if (!cond) failures.push(msg); };
  const same = (got, want, what) => check(JSON.stringify(got) === JSON.stringify(want), `${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
  const step = async (name, fn) => {
    if (!wantStep(name)) return;
    const t0 = Date.now();
    try {
      await fn();
    } catch (e) {
      failures.push(`${name}: ${e?.stack ?? e}`);
    }
    log(`${name}: ${Date.now() - t0} ms`);
  };

  const phone = on === 'phone';
  const page = phone ? await (await launch({ device: 'phone', fakes: 'ios', contextOptions: { baseURL } })).newPage() : first;
  const press = (selector) => (phone ? page.tap(selector) : page.click(selector));
  const models = [];
  page.on('request', (r) => { if (MODEL_FILES.test(r.url())) models.push(r.url()); });

  const seed = (opts) => page.evaluate(async (o) => (await import('/test/browser/seed.js')).seedSong(window.__session, o), opts);
  const drop = (songId) => page.evaluate(async (id) => (await import('/test/browser/seed.js')).removeSeed(window.__session, id), songId);
  /** SHA-256 of every file below a folder of the storage. */
  const files = (below) => page.evaluate(async (from) => {
    const [opfs, { sha256Hex }] = await Promise.all([import('/js/storage/opfs.js'), import('/js/storage/hash.js')]);
    const out = {};
    const walk = async (at) => {
      for (const { name, kind } of await opfs.list(at)) {
        if (kind === 'directory') await walk([...at, name]);
        else out[[...at, name].slice(from.length).join('/')] = await sha256Hex(await opfs.readFile([...at, name]));
      }
    };
    await walk(from);
    return out;
  }, below);
  const manifestOf = (songId) => page.evaluate((id) => window.__session.services.songs.get(id), songId);
  const alerts = () => page.evaluate(() => [...document.querySelectorAll('#alerts > wa-callout')].map((c) => c.dataset.message));
  const button = (songId) => `tr[data-song-id="${songId}"] wa-button[data-action="save-file"]`;
  const CARD = '#import-jobs > wa-card';
  const noCard = () => page.waitForSelector(CARD, { state: 'detached', timeout: 60000 });
  const inCard = (action) => `${CARD} wa-button[data-action="${action}"]`;
  const heard = (text) => page.waitForFunction((t) => document.getElementById('announcer').textContent === t, text, { timeout: 60000 });

  /** "Save as file", and the download that it offers. */
  const save = async (songId, as = 'song-file') => {
    await press(button(songId));
    await page.waitForSelector(inCard('download'), { timeout: 60000 });
    const [download] = await Promise.all([page.waitForEvent('download'), press(inCard('download'))]);
    fs.mkdirSync(SONGS, { recursive: true });
    const to = path.join(SONGS, `${as}.session.zip`);
    await download.saveAs(to);
    return { name: download.suggestedFilename(), to };
  };
  const open = (file) => page.setInputFiles('#song-file', file);

  let songId = '';
  /** A song that was saved, with its file. @type {{ file: string, manifest: any, files: Record<string, string> }|undefined} */
  let saved;
  /** The file of the long song, which goes at the end. */
  let longFile = '';
  /** The song in the library, with a mix and a tempo of the player's own, and saved. */
  const need = async () => {
    if (saved) return;
    songId = await seed({ title: TITLE });
    await page.evaluate((id) => window.__session.services.songs.patch(id, { user: { tempoPct: 85, lastX: 12.5, mixPart: 'guitar', mix: { bass: { mute: false, solo: true, volDb: -3 } } } }), songId);
    saved = { manifest: await manifestOf(songId), files: await files(['songs', songId]), file: '' };
    // The seed's row and the storage lines above the card come a moment later, and would push the card down.
    await page.waitForFunction(([row, ios]) => document.querySelector(`${row} [data-field="size"]`)?.textContent && (!ios || !document.getElementById('storage-advice').hidden),
      [`tr[data-song-id="${songId}"]`, phone], { timeout: 10000 });
    const { name, to } = await save(songId);
    same(name, NAME, 'the name of the download');
    saved.file = to;
  };

  await openSession(page, baseURL);

  await step('button', async () => {
    const ids = [];
    for (const state of ['ready', 'stage-a', 'mix-only']) ids.push(await seed({ title: `Button ${state}`, state }));
    // Separated, and cancelled while the import looked for the chords.
    const late = await seed({ title: 'Button chords' });
    ids.push(late);
    const chords = (analysis) => page.evaluate(([id, a]) => window.__session.services.songs.patch(id, { analysis: a }), [late, analysis]);
    await chords({ status: 'stage-a', stageB: 'pending' });
    await page.waitForSelector(button(late), { state: 'hidden' });
    const shown = () => Promise.all(ids.map((id) => page.locator(button(id)).isVisible()));
    await page.waitForSelector(button(ids[0]));
    same(await shown(), [true, false, false, false], 'the button on a finished song, one that is only analysed, one that plays as a full mix, one without its chords');
    same(await page.textContent(button(ids[0])), 'Save as file', 'its text');
    await page.evaluate((id) => window.__session.store.set('imports', { 'job-99': { jobId: 'job-99', songId: id, status: 'running', kind: 'repair', title: 'x', stages: {} } }), ids[0]);
    await page.waitForSelector(button(ids[0]), { state: 'hidden' });
    same(await shown(), [false, false, false, false], 'the button while a job runs');
    await page.evaluate(() => window.__session.store.set('imports', {}));
    await openSession(page, baseURL);
    await page.waitForSelector(button(ids[0]));
    same(await shown(), [true, false, false, false], 'the button after a new start');
    await chords({ status: 'done', stageB: 'done' });
    await page.waitForSelector(button(late));
    if (phone) check(await noSidewaysScroll(page), 'Songs scrolls sideways');
    same((await page.getAttribute('#song-file', 'accept')).endsWith(',.zip'), true, 'the picker offers ZIP files');
    same(await page.getByText('Separated on a computer? Save the song as a file there and open it here.').count(), phone ? 1 : 0, 'the line under the form');
    for (const id of ids) await drop(id);
  });

  await step('save', async () => {
    if (phone) {
      await page.evaluate(() => {
        navigator.canShare = ({ files: [f] }) => f.type === 'application/zip';
        navigator.share = async ({ files: [f] }) => { window.__shared = [f.name, f.size]; };
      });
    }
    await need();
    const { size } = fs.statSync(saved.file);
    same((await page.textContent(`${CARD} p`)).startsWith(`${Math.round(size / 1e6)} MB. To play`), true, 'the size on the card');
    same(await page.locator(`${CARD} wa-button`).allTextContents(), phone ? ['Share', 'Download', 'Close'] : ['Download', 'Close'], 'the buttons of the card');
    await page.waitForTimeout(500);
    const [top, bottom, height] = await page.evaluate((s) => [document.querySelector(s).getBoundingClientRect().top, document.querySelector(s).getBoundingClientRect().bottom, innerHeight], CARD);
    check(top >= 0 && bottom <= height + 1, `the finished card is at ${top} to ${bottom} of ${height}`);
    if (phone) {
      check(await noSidewaysScroll(page), 'Songs scrolls sideways with the card');
      await press(inCard('share'));
      same(await page.evaluate(() => window.__shared), [NAME, size], 'what is shared');
    }
    // Two readers that this repository did not write.
    execFileSync('unzip', ['-tqq', saved.file]);
    execFileSync('python3', ['-I', '-c', 'import sys, wave, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None and z.namelist()[0] == "song.json"\nw = wave.open(z.open("stems/bass.wav"))\nassert w.getparams()[:4] == (2, 2, 44100, 1411200), w.getparams()', saved.file]);
    same(Object.keys(await files(['export'])), [`${songId}.zip`], 'the export while the card is there');
    // Saving again puts the new file in the place of the old one.
    await press(button(songId));
    await heard(`The file of “${TITLE}” is ready.`);
    await page.waitForSelector(inCard('download'));
    same(await page.locator(CARD).count(), 1, 'cards after a second save');
    await press(inCard('close'));
    await noCard();
    same(await files(['export']), {}, 'the export after Close');
  });

  await step('round trip', async () => {
    await need();
    await drop(songId);
    same(await files([]), {}, 'the storage without the song');
    models.length = 0;
    await open(saved.file);
    await heard(`Ready to play: “${TITLE}”.`);
    await page.waitForSelector(button(songId));
    same(await files(['songs', songId]), saved.files, 'the files of the song');
    same(await manifestOf(songId), saved.manifest, 'the manifest');
    same(Object.keys(await files([])).filter((f) => !f.startsWith('songs/')), [], 'what else is in the storage');
    await press(`tr[data-song-id="${songId}"] wa-button[data-action="open"]`);
    await page.waitForFunction((id) => window.__session.store.get('song')?.songId === id && !document.getElementById('play-pause').disabled, songId, { timeout: 60000 });
    same(await page.evaluate(() => Object.keys(window.__session.store.get('imports'))), [], 'jobs that the song needed');
    same(models, [], 'models and runtimes that were loaded');
    same(await alerts(), [], 'alerts');
  });

  await step('replace', async () => {
    await need();
    await openSession(page, baseURL);
    const { separation } = saved.manifest;
    const separate = (sep) => page.evaluate(([id, s]) => window.__session.services.songs.patch(id, { separation: s }), [songId, sep]);
    const asked = async () => {
      await open(saved.file);
      await dialogShown(page, 'confirm-dialog');
      return page.evaluate(() => [document.getElementById('confirm-dialog').label, document.getElementById('confirm-body').textContent]);
    };
    await separate({ status: 'skipped', modelId: null, modelSha256: null, backend: null, stems: [] });
    same(await asked(), [`Replace “${TITLE}”?`, 'This song is already on this device. The file replaces what is here of it and your settings for it.'], 'the question about a song without stems');
    await choose(page, 'confirm-dialog', 'cancel');
    await noCard();
    await separate(separation);
    await page.evaluate(async (id) => {
      await window.__session.services.songs.patch(id, { title: 'Changed' });
      await (await import('/js/storage/opfs.js')).writeJson(['takes', 't1', 'meta.json'], { songId: id });
      await window.__session.services.session.open(id);
    }, songId);
    const before = await files([]);
    same(await asked(), ['Replace “Changed”?', 'This song is already on this device. The file replaces its stems, its chords and your settings for it.'], 'the question');
    await choose(page, 'confirm-dialog', 'cancel');
    await noCard();
    same(await files([]), before, 'the storage after "Cancel"');
    await open(saved.file);
    await dialogShown(page, 'confirm-dialog');
    await choose(page, 'confirm-dialog', 'ok');
    await heard(`Ready to play: “${TITLE}”.`);
    same(await files(['songs', songId]), saved.files, 'the files of the song after "Replace"');
    same(Object.keys(await files([])).filter((f) => !f.startsWith('songs/')), ['takes/t1/meta.json'], 'the take stays');
    same(await page.evaluate(() => window.__session.store.get('song')), null, 'the open song');

    // The last write fails: the song stays with its take, waits for its import, and can be opened from the file again.
    const failing = () => page.evaluate(() => {
      window.__session.services.songs.create = async () => { throw new DOMException('full', 'QuotaExceededError'); };
    });
    const alerted = () => page.waitForSelector('#alerts > wa-callout');
    await failing();
    await open(saved.file);
    await dialogShown(page, 'confirm-dialog');
    await choose(page, 'confirm-dialog', 'ok');
    await alerted();
    await noCard();
    await page.waitForFunction((id) => window.__session.store.get('library').find((r) => r.songId === id)?.status === 'incomplete', songId, { timeout: 10000 });
    same(Object.keys(await files([])).filter((f) => !f.startsWith('songs/')), ['takes/t1/meta.json'], 'the take after a failure');
    await openSession(page, baseURL);
    await open(saved.file);
    await dialogShown(page, 'confirm-dialog');
    await choose(page, 'confirm-dialog', 'ok');
    await heard(`Ready to play: “${TITLE}”.`);
    same(await files(['songs', songId]), saved.files, 'the files of the song after a second try');
    same(await manifestOf(songId), saved.manifest, 'the manifest after a second try');
    await page.evaluate(async () => (await import('/js/storage/opfs.js')).remove(['takes'], { recursive: true }));

    // The same with a song that is new here leaves nothing.
    await drop(songId);
    await failing();
    await open(saved.file);
    await alerted();
    await noCard();
    same(await files([]), {}, 'the storage after a new song failed');
    await openSession(page, baseURL);
    await open(saved.file);
    await heard(`Ready to play: “${TITLE}”.`);
  });

  await step('full disk', async () => {
    await need();
    await openSession(page, baseURL);
    const size = `${Math.round(fs.statSync(saved.file).size / 1e6)} MB`;
    const cdp = await page.context().newCDPSession(page);
    /** Leave half a megabyte free, or take the limit away. */
    const limit = async (on) => cdp.send('Storage.overrideQuotaForOrigin', {
      origin: new URL(baseURL).origin, ...(on && { quotaSize: (await page.evaluate(() => navigator.storage.estimate())).usage + 5e5 }),
    });
    const before = await files(['songs']);
    for (const [what, name, act, mix] of [['saving', TITLE, () => press(button(songId)), ''], ['opening', path.basename(saved.file), () => open(saved.file), '{}']]) {
      await page.evaluate((entry) => localStorage.setItem('equalization.mix', entry), mix);
      await limit(true);
      try {
        await act();
        await page.waitForFunction((n) => [...document.querySelectorAll('#alerts > wa-callout')].some((c) => c.dataset.message.startsWith(`“${n}”`)), name, { timeout: 60000 });
        await noCard();
      } finally {
        await limit(false);
        await page.evaluate(() => localStorage.removeItem('equalization.mix'));
      }
      same((await alerts()).filter((m) => m.startsWith(`“${name}”`)), [`“${name}”: Not enough storage: this needs ${size}. Delete a song and try again.${mix && ' The last mix in the Mixer takes space too. After a reload, “Remove” there deletes it.'}`], `the alert after ${what}`);
      same([await files(['songs']), await files(['export'])], [before, {}], `the storage after ${what}`);
    }
    // The estimate is only a hint, and the work goes on.
    await page.evaluate(() => {
      navigator.storage.estimate = async () => ({ usage: 0, quota: 1e6 });
      const jobs = document.getElementById('import-jobs');
      window.__texts = [];
      new MutationObserver(() => window.__texts.push(jobs.querySelector('p')?.textContent)).observe(jobs, { childList: true, subtree: true, characterData: true });
    });
    await press(button(songId));
    await page.waitForSelector(inCard('download'), { timeout: 60000 });
    same(await page.evaluate(() => window.__texts.filter((t) => t?.includes('not have enough'))[0]), `${size}. This device may not have enough storage for it.`, 'the hint on the card');
    await press(inCard('close'));
    await noCard();
  });

  await step('hostile files', async () => {
    await need();
    await openSession(page, baseURL);
    await drop(songId);
    const good = fs.readFileSync(saved.file);
    /** The file with every `from` in it as `to`, of the same length. */
    const renamed = (from, to) => Buffer.from(good.toString('latin1').replaceAll(from, to), 'latin1');
    const flipped = Buffer.from(good);
    flipped[good.lastIndexOf('references/') - 5_000_000] ^= 1;
    const packed = Buffer.from(good);
    packed.writeUInt16LE(8, good.lastIndexOf('stems/bass.wav') - 46 + 10);
    const size = Buffer.from(good);
    size.writeUInt32LE(1000, good.lastIndexOf('stems/bass.wav') - 46 + 24);
    const damaged = 'This file is incomplete, or it was changed after it was saved.';
    const cases = {
      'cut.zip': [good.subarray(0, good.length >> 1), damaged],
      'changed.zip': [flipped, damaged],
      'path.zip': [renamed('stems/bass.wav', '../../bass.wav'), damaged],
      'name.zip': [renamed('stems/bass.wav', 'stems/evil.wav'), damaged],
      'size.zip': [size, damaged],
      'packed.zip': [packed, 'This song was unpacked and packed again, so it cannot be opened: use the file as it was saved.'],
      'tracks.zip': [renamed('song.json', 'info.json'), 'This ZIP is not a Session Musician song. The Mixer opens track ZIPs.'],
    };
    for (const [name, [buffer, sentence]] of Object.entries(cases)) {
      await open({ name, mimeType: 'application/zip', buffer });
      await page.waitForFunction((n) => [...document.querySelectorAll('#alerts > wa-callout')].some((c) => c.dataset.message.startsWith(`“${n}”`)), name, { timeout: 60000 });
      await noCard();
      same((await alerts()).filter((m) => m.startsWith(`“${name}”`)), [`“${name}”: ${sentence}`], `the alert for ${name}`);
      same(await files([]), {}, `the storage after ${name}`);
    }
    same(await page.evaluate(() => window.__session.store.get('library')), [], 'the library');
  });

  await step('an opening that was cut short', async () => {
    const ids = ['a', 'b'].map((c) => c.repeat(64));
    await page.evaluate(async ([a, b]) => {
      const { writeFile } = await import('/js/storage/opfs.js');
      const paths = [['export', 'open', 'mix.s16'], ['export', 'x.zip'], ['songs', a, 'stems', 'htdemucs6s', 'drums.s16'], ['songs', b, 'mix.s16']];
      for (const path of paths) await writeFile(path, 'part');
    }, ids);
    await openSession(page, baseURL);
    await page.waitForFunction(async () => (await (await import('/js/storage/opfs.js')).list(['export'])).every((e) => e.kind === 'directory'), null, { timeout: 5000 });
    same(Object.keys(await files([])).filter((f) => !f.includes(songId || 'none')), [`songs/${ids[1]}/mix.s16`], 'the storage after the next start: only what an import has left');
    same(await page.evaluate(() => window.__session.store.get('library').filter((r) => r.status === 'failed').length), 1, 'songs without a manifest');
    await drop(ids[1]);
  });

  await step('mixer', async () => {
    await need();
    await selectTab(page, 'mixer');
    await page.setInputFiles('#mx-load input[type=file]', saved.file);
    await page.waitForFunction(() => document.getElementById('mx-start') && !document.getElementById('mx-start').disabled, null, { timeout: 60000 });
    const names = await page.evaluate(() => [...document.querySelectorAll('#mx-strips .strip h2')].map((h) => h.textContent.trim()));
    same(names, ['bass', 'drums', 'guitar', 'other', 'piano', 'vocals'], 'the tracks of the Mixer');
    same(await page.evaluate(() => [...document.querySelectorAll('#mx-root wa-callout')].map((c) => c.textContent.trim())), [], 'messages of the Mixer');
  });

  // Four minutes with six stems: 296 MB.
  await step('long song', async () => {
    await openSession(page, baseURL);
    const long = await seed({ title: 'Long', seconds: 240 });
    const cancelled = async (what) => {
      await page.waitForFunction((s) => document.querySelector(s)?.value > 5, `${CARD} wa-progress-bar`, { timeout: 60000 });
      await press(inCard('cancel'));
      await noCard();
      same(await files(['export']), {}, `the export after a cancelled ${what}`);
    };
    await press(button(long));
    await cancelled('save');
    const { to: file } = await save(long, 'song-file-long');
    longFile = file;
    metrics.longFileMB = Math.round(fs.statSync(file).size / 1e6);
    await press(button(long));
    await page.waitForFunction((s) => document.querySelector(s)?.value > 5, `${CARD} wa-progress-bar`, { timeout: 60000 });
    await drop(long);
    await noCard();
    same(await alerts(), ['“Long”: This song was changed or deleted while it was being saved.'], 'the alert after the song was deleted');
    same(await files(['export']), {}, 'the export after the song was deleted');
    await open(file);
    await cancelled('opening');
    same(await page.evaluate((id) => window.__session.store.get('library').some((r) => r.songId === id), long), false, 'the song after a cancelled opening');

    const second = await page.context().newPage();
    await second.goto(baseURL);
    await second.waitForSelector('#gate wa-button[data-action="take-over"]', { timeout: 30000 });
    await open(file);
    await page.waitForFunction((s) => document.querySelector(s)?.value > 5, `${CARD} wa-progress-bar`, { timeout: 60000 });
    await second.evaluate(() => document.querySelector('#gate wa-button[data-action="take-over"]').click());
    await second.waitForFunction(() => window.__session?.store.get('library'), null, { timeout: 30000 });
    same(Object.keys(await files([])).filter((f) => !f.includes(songId || 'none')), [], 'the storage after another tab took over during an opening');
    same(await second.evaluate((id) => window.__session.store.get('library').some((r) => r.songId === id), long), false, 'the song in the other tab');
    await second.close();

    // A new page, so that nothing of the seed is in its memory; then what the browser takes while the file opens.
    await openSession(page, baseURL);
    await page.waitForTimeout(2000);
    const main = Number(execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 2 ** 26 }).split('\n')
      .find((l) => l.includes(`--user-data-dir=${phone ? `${profileDir}-aux1` : profileDir} `) && !l.includes('--type='))?.trim().split(' ')[0]);
    check(main > 0, 'no process of the browser found');
    /** The memory of the browser's processes in MB. */
    const memory = () => Object.fromEntries(execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' }).split('\n').map((l) => l.trim().split(/\s+/).map(Number))
      .filter(([pid, ppid]) => pid === main || ppid === main).map(([pid, , rss]) => [pid, rss / 1024]));
    const total = (m) => Object.values(m).reduce((a, b) => a + b, 0);
    const kind = (pid) => execFileSync('ps', ['-o', 'command=', '-p', pid], { encoding: 'utf8' }).match(/--(?:utility-sub-)?type=\S+/g)?.join(' ');
    const opened = async () => {
      const series = [];
      const before = memory();
      const kinds = Object.fromEntries(Object.keys(before).map((pid) => [pid, kind(pid)]));
      const timer = setInterval(() => { series.push(memory()); }, 50);
      const t0 = Date.now();
      await open(file);
      await heard('Ready to play: “Long”.');
      metrics.openMs = Date.now() - t0;
      clearInterval(timer);
      const peak = series.reduce((a, b) => (total(b) > total(a) ? b : a), before);
      for (const pid of Object.keys(peak)) log(`${kinds[pid]}: ${Math.round(before[pid] ?? 0)} -> ${Math.round(peak[pid])} MB`);
      log(`series: ${series.map((m) => Math.round(total(m) - total(before)))}`);
      return Math.round(total(peak) - total(before));
    };
    // Mostly 35 to 47 MB, and a stem that is held whole adds 42. A busy computer can only add to it, so the least of three counts.
    const tries = [await opened()];
    while (tries.at(-1) >= LONG_MB && tries.length < 3) {
      await drop(long);
      await openSession(page, baseURL);
      await page.waitForTimeout(2000);
      tries.push(await opened());
    }
    metrics.memoryMoreMB = tries;
    check(Math.min(...tries) < LONG_MB, `opening a song of four minutes took ${tries.join(', ')} MB more`);
    same((await manifestOf(long)).frames, 240 * 44100, 'its length');
    same(await alerts(), [], 'alerts');
    await drop(long);
  });
  if (longFile) fs.rmSync(longFile);

  if (songId) {
    await openSession(page, baseURL);
    await drop(songId);
  }
  return { ok: failures.length === 0, failures, metrics };
};
