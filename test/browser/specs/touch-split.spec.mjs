// The Mixer splits a song without WebGPU: node tools/run-browser-tests.mjs touch-split
//
//  - The pickers name what a finger can do, and a phone asks before it downloads the model. Without a connection it says so.
//  - A split waits for the segment of an import that runs, and the import goes on after the split.
//  - It rests while the page is hidden, and only then another tab can work. After the system ended the page, after a reload and after a lost connection it goes on
//    at the next segment and gives the same audio. So it does after a full disk.
//  - It closes a large song that is open in Session Musician, and one that is opened later stops it.
//  - Before Safari 27.3 a page splits one song, and none after an import. An Android phone says that it is on mobile data and that it is warm.
//  - The stems are those of WebGPU, within what ONNX Runtime's two backends differ by.
//  - A computer without an adapter splits on the processor too, and a phone with too little memory says so.
//
// Chromium that looks like Safari on an iPhone (test/browser/fakes.js), with the real model and a song of 30 s.

import path from 'node:path';
import { ORT_BUILDS } from '../../../js/util/ort.js';
import { localModelPath } from '../../../js/contracts/models.js';
import { MODEL } from '../../../separation-model.js';
import { inViewport, noSidewaysScroll, tap } from '../touch.mjs';
import { selectTab, wantStep } from '../wa.mjs';

export const device = 'phone';
export const fakes = 'ios';
export const timeout = 420;

const SONGS = process.env.SESSION_TESTSONGS || path.join(process.env.S || path.dirname(process.env.SESSION_PW), 'testsongs');
const SONG = path.join(SONGS, 'short', 'mix.wav');
const SEGMENTS = 5;
const QUESTION = 'Splitting a song needs a 216 MB model from Hugging Face. It is downloaded once and stays on this device. Your song is never uploaded.';
const FROM_COMPUTER = 'use a computer: add the song in Session Musician there, choose “Save as file” and open that ZIP here.';
const LITTLE_MEMORY = `This device has too little memory to split songs. To mix the stems of a song, ${FROM_COMPUTER}`;
const OUT_OF_MEMORY = `This device ran out of memory while splitting. If that happens again, ${FROM_COMPUTER}`;
/**
 * How far below the mix the difference between the stems of WebGPU and of the processor stays, in dB. The processor's side is
 * the noisier one, by −60 to −80 dB (js/separation/policy.js), so a quiet stem cannot agree by 60 dB of its own level.
 */
const MAX_DIFFERENCE_DB = -55;

/** The stems of the last mix: its PCM file and where each stem is in it. */
async function stemsOf(p) {
  const { index, pcm } = await p.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const { name } = JSON.parse(localStorage.getItem('equalization.mix'));
    const file = async (n) => (await root.getFileHandle(n)).getFile();
    const url = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      file(name).then((f) => reader.readAsDataURL(f), reject);
    });
    return { index: await (await file(name.replace('.pcm', '.json'))).text(), pcm: url.slice(url.indexOf(',') + 1) };
  });
  return { ...JSON.parse(index), pcm: Buffer.from(pcm, 'base64') };
}

/** The difference of each stem in dB below the mix of the first. */
function difference(a, b) {
  const { total } = a.tracks[0];
  const mix = new Float64Array(total * 2);
  const read = ({ tracks, pieceFrames, pcm }, i, at) => {
    const { pieces, unit } = tracks[i];
    const frame = at >> 1;
    return pcm.readInt16LE(pieces[Math.floor(frame / pieceFrames)] + (frame % pieceFrames) * 4 + (at & 1) * 2) * unit;
  };
  const errors = a.tracks.map((_, i) => {
    let sum = 0;
    for (let at = 0; at < mix.length; at++) {
      const v = read(a, i, at);
      mix[at] += v;
      sum += (v - read(b, i, at)) ** 2;
    }
    return sum;
  });
  const energy = mix.reduce((sum, v) => sum + v * v, 0);
  return Object.fromEntries(a.tracks.map(({ name }, i) => [name, Math.round(100 * Math.log10(errors[i] / energy)) / 10]));
}

/** Six minutes and 40 seconds of silence: 8 kHz, one channel, 8 bits. */
const LONG_SONG = (() => {
  const bytes = 400 * 8000;
  const wav = Buffer.alloc(44 + bytes, 0x80);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + bytes, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(bytes, 40);
  return { name: 'long.wav', mimeType: 'audio/wav', buffer: wav };
})();

/** Six minutes and 50 seconds of MP3 frames, 32 kbit/s, and no tag that says how many. */
const LONG_MP3 = (() => {
  const frame = Buffer.alloc(104);
  frame.writeUInt32BE(0xfffb1064, 0);
  return { name: 'long.mp3', mimeType: 'audio/mpeg', buffer: Buffer.concat(Array(Math.ceil(410 * 44100 / 1152)).fill(frame)) };
})();

export default async ({ page, baseURL, launch, log }) => {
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
  const downloads = [];
  page.on('request', (r) => { if (/_models|huggingface/.test(r.url())) downloads.push(r.url()); });

  /** Open the Mixer with the local copies of the model and of ONNX Runtime. `window.__split` is what the splitter is told and says. */
  const open = async (p = page, ort = 'wasm') => {
    await p.goto(`${baseURL}test/browser/seed.js`);
    await p.evaluate(([model, wasm]) => {
      localStorage.setItem('equalization.rocks:model-url', model);
      localStorage.setItem('equalization.rocks:ort-wasm-url', wasm);
    }, [localModelPath(MODEL), ORT_BUILDS[ort].localPath].map((file) => `${baseURL}_models/${file}`));
    await p.goto(new URL('#mixer', baseURL).href);
    await p.waitForFunction(() => customElements.get('wa-file-input') && document.getElementById('tabs')?.active === 'mixer'
      && !document.documentElement.classList.contains('wa-cloak'), null, { timeout: 30000 });
    await p.evaluate(() => {
      window.__locks = [];
      const { request } = WakeLock.prototype;
      WakeLock.prototype.request = async function (type) {
        const lock = await request.call(this, type);
        window.__locks.push(lock);
        return lock;
      };
      window.__split = { workers: 0, init: null, segments: [], times: [], done: false };
      const Real = Worker;
      window.Worker = function (url, options) {
        const worker = new Real(url, options);
        if (url !== 'separation-worker.js') return worker;
        const post = worker.postMessage.bind(worker);
        worker.postMessage = (msg, transfer) => {
          if (msg.type === 'init') Object.assign(window.__split, { init: msg, workers: window.__split.workers + 1 });
          post(msg, transfer);
        };
        worker.addEventListener('message', ({ data }) => {
          if (data.phase === 'separate') {
            window.__split.segments.push(data.segment);
            window.__split.times.push(performance.now());
          }
          if (data.type === 'resting') window.__split.rested?.();
          if (data.type === 'done') window.__split.done = true;
        });
        return worker;
      };
    });
  };
  const pick = (p = page) => p.setInputFiles('#mx-split input[type=file]', SONG);
  const ANSWER = '#mx-empty wa-callout wa-button';
  /** Pick the song, and allow the download where the phone asks. */
  const split = async (p = page) => {
    await pick(p);
    await p.waitForFunction((s) => document.querySelector(s) || !document.getElementById('mx-session').hidden, ANSWER, { timeout: 10000 });
    if (await p.locator(ANSWER).count()) await tap(p, `${ANSWER}:text-is("Download")`);
  };
  /** How many wake locks the page holds. */
  const locks = (p = page) => p.evaluate(() => window.__locks.filter((lock) => !lock.released).length);
  /** ONNX Runtime cannot be loaded, as without a network. A URL that is none logs no error. */
  const loseEngine = (p = page) => p.evaluate(() => {
    const key = 'equalization.rocks:ort-wasm-url';
    const url = localStorage.getItem(key);
    localStorage.setItem(key, 'http://');
    window.__findEngine = () => localStorage.setItem(key, url);
  });
  const ENGINE_LOST = 'The stem splitter’s engine could not be loaded. Check your connection and try again.';
  const GO_ON = '#mx-notices [variant="danger"] wa-button';
  const notices = (p = page) => p.evaluate(() => [...document.querySelectorAll('#mx-root wa-callout')].filter((c) => c.checkVisibility()).map((c) => (c.querySelector('span') ?? c).textContent.trim()));
  const segment = async (k, p = page) => {
    await p.waitForFunction((n) => window.__split.segments.includes(n) || document.querySelector('#mx-notices [variant="danger"]'), k, { timeout: 90000 });
    if (await p.locator('#mx-notices [variant="danger"]').count()) throw new Error((await notices(p)).join(' '));
  };
  const segments = (p = page) => p.evaluate(() => window.__split.segments);
  const finished = async (p = page) => {
    await p.waitForFunction(() => window.__split.done && document.getElementById('mx-unpack').hidden, null, { timeout: 120000 });
    await p.waitForFunction(async () => {
      const root = await navigator.storage.getDirectory();
      const names = await Array.fromAsync(root.keys());
      return names.some((n) => n.endsWith('.json')) && !names.some((n) => /\.(song|a|b)$/.test(n));
    }, null, { timeout: 10000 });
  };
  const status = () => page.textContent('#mx-status');
  const focused = () => page.evaluate(() => document.activeElement.id);

  /** The stems of a split that nothing disturbed. */
  let whole = null;

  await page.goto(`${baseURL}test/browser/seed.js`);
  await page.evaluate(async () => {
    localStorage.clear();
    const root = await navigator.storage.getDirectory();
    for await (const name of root.keys()) await root.removeEntry(name, { recursive: true });
  });

  await step('the pickers and the question', async () => {
    await open();
    for (const name of ['Load a session: Choose files', 'Split a song into stems: Choose a file']) {
      check(await page.getByRole('button', { name, exact: true }).count() === 1, `no file picker is named "${name}"`);
    }
    await selectTab(page, 'signal-chain');
    same(await page.textContent('.source-file-input span[slot="dropzone"]'), 'Choose an audio file', 'the picker of Signal Chain');
    await selectTab(page, 'mixer');
    const chooser = page.waitForEvent('filechooser', { timeout: 5000 });
    await tap(page, '#mx-split');
    const picker = await chooser;
    await page.waitForTimeout(200);
    same(await locks(), 1, 'wake locks while the picker is open');
    await picker.setFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not audio') });
    await page.waitForSelector('#mx-empty wa-callout', { timeout: 5000 });
    await page.waitForTimeout(200);
    same([await notices(), await locks()], [['notes.txt is not an audio file.'], 0], 'the message and the wake locks after a file that is no song');
    await pick();
    await page.waitForSelector(ANSWER, { timeout: 10000 });
    await page.waitForTimeout(500);
    same(await notices(), [QUESTION], 'the question');
    same(await page.locator(ANSWER).allTextContents(), ['Download', 'Cancel'], 'the answers');
    check(await inViewport(page, `${ANSWER} >> nth=1`) && await noSidewaysScroll(page), 'the question is out of sight');
    const heights = await page.locator(ANSWER).evaluateAll((all) => all.map((b) => b.getBoundingClientRect().height));
    check(heights.every((h) => h >= 44), `the answers are ${heights} px high`);
    await tap(page, `${ANSWER}:text-is("Cancel")`);
    await page.waitForTimeout(200);
    same([await notices(), await page.isVisible('#mx-empty'), downloads, await focused()], [[], true, [], 'mx-split'], 'after Cancel');
    // Without a connection this module, which is loaded only now, does not come. A script that throws logs no error.
    await page.route('**/separation-model.js', (route) => route.fulfill({ contentType: 'text/javascript', body: 'throw 0;' }));
    await open();
    await pick();
    await page.waitForSelector('#mx-empty wa-callout', { timeout: 10000 });
    same(await notices(), [ENGINE_LOST], 'without a connection');
    await page.unroute('**/separation-model.js');
    await open();
    await page.setInputFiles('#mx-split input[type=file]', LONG_SONG);
    await page.waitForSelector('#mx-empty wa-callout', { timeout: 10000 });
    same(await notices(), ['Songs up to 6 minutes long can be split. This one is 6:40.'], 'a long song');
    await page.setInputFiles('#mx-split input[type=file]', LONG_MP3);
    await page.waitForFunction(() => document.querySelector('#mx-empty wa-callout')?.textContent.includes('6:50'), null, { timeout: 10000 });
    // One that cannot be read, as from a cloud folder without a connection: the decode tells, after the question.
    await page.evaluate(() => { Blob.prototype.arrayBuffer = async () => { throw new DOMException('no', 'NotReadableError'); }; });
    await page.setInputFiles('#mx-split input[type=file]', LONG_MP3);
    await page.waitForSelector(ANSWER, { timeout: 10000 });
    await tap(page, `${ANSWER}:text-is("Download")`);
    const refused = page.locator('#mx-notices [variant="danger"]');
    await refused.waitFor({ timeout: 30000 });
    same((await refused.textContent()).trim(), 'This browser cannot read this song’s format.', 'a song that cannot be read');
  });

  await step('ended while it read the song', async () => {
    await page.goto(`${baseURL}test/browser/seed.js`);
    await page.evaluate(() => localStorage.setItem('equalization.attempts', JSON.stringify({ running: { split: { step: 'decode', rung: null, at: Date.now(), hidden: false } }, kills: {} })));
    await open();
    await page.waitForSelector(ANSWER, { timeout: 5000 });
    same([await notices(), await page.isVisible('#mx-last')], [[OUT_OF_MEMORY], false], 'the message without a split to go on with');
    const chooser = page.waitForEvent('filechooser', { timeout: 5000 });
    await tap(page, ANSWER);
    await chooser;
    same(await notices(), [], 'messages after "Try again"');
    await open();
    await page.waitForTimeout(500);
    same(await notices(), [], 'messages after the next start');
  });

  await step('an import beside it', async () => {
    await open();
    // As js/import does it: the lock for one segment at a time.
    await page.evaluate(async () => {
      const { withHeavyLock } = await import('/shared/heavy-lock.js');
      const job = window.__job = { segments: 0, hold: null };
      const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
      job.hold = new Promise((r) => { job.release = r; });
      (async () => {
        for (;;) {
          await withHeavyLock('import', async () => { await job.hold; await wait(200); });
          job.segments++;
          await wait(20);
        }
      })();
    });
    await split();
    await page.waitForFunction(() => document.getElementById('mx-status').textContent === 'Waiting for the import to pause', null, { timeout: 5000 });
    same(await focused(), 'mx-reload', 'the focus after "Download"');
    await page.waitForTimeout(1000);
    same([await status(), await segments()], ['Waiting for the import to pause', []], 'a split during a segment of the import');
    await page.evaluate(() => { window.__job.release(); window.__job.hold = null; });
    await segment(0);
    const before = await page.evaluate(() => window.__job.segments);
    await segment(2);
    check(/^Splitting 40% · about \d+ (s|min) left$/.test(await status()), `the status line: ${await status()}`);
    check(await page.evaluate(() => { const el = document.getElementById('mx-status'); return el.scrollWidth <= el.clientWidth; }), 'the status line is cut');
    check(await page.evaluate(() => !document.getElementById('mx-start').disabled), 'what is split does not play yet');
    await finished();
    await page.waitForTimeout(1500);
    const { init, times, during, after } = await page.evaluate((n) => ({ ...window.__split, during: n, after: window.__job.segments }), before);
    metrics.phone = { threads: init.threads, segmentMs: Math.round((times.at(-1) - times[0]) / SEGMENTS) };
    same([init.light, init.threads, init.maxPages], [true, 2, 16384], 'how an iPhone splits');
    same(during, 1, 'segments of the import until the split began');
    check(after - during >= 2, `the import did ${after - during} segments after the split`);
    same(await segments(), [0, 1, 2, 3, 4, 5], 'segments');
    whole = await stemsOf(page);
  });

  await step('another session while the song is read', async () => {
    await open();
    await page.evaluate(() => {
      const worker = new Worker('mixer-worker.js', { type: 'module' });
      worker.terminate();
      const real = Object.getPrototypeOf(worker);
      const { postMessage } = real;
      real.postMessage = function (msg, ...rest) {
        if (msg.type === 'as-wav') window.__asked = true; // and no answer comes
        else postMessage.call(this, msg, ...rest);
      };
    });
    const chooser = page.waitForEvent('filechooser', { timeout: 5000 });
    await tap(page, '#mx-split');
    await (await chooser).setFiles({ name: 'song.aiff', mimeType: 'audio/aiff', buffer: Buffer.from('FORM') });
    await page.waitForFunction(() => window.__asked, null, { timeout: 30000 });
    await page.setInputFiles('#mx-reload input[type=file]', SONG);
    await page.waitForFunction(() => !document.getElementById('mx-start').disabled && document.getElementById('mx-unpack').hidden, null, { timeout: 30000 });
    await page.waitForTimeout(300);
    same(await locks(), 0, 'wake locks once the other session is ready');
  });

  await step('hidden, ended, reloaded', async () => {
    await open();
    await split();
    await segment(1);
    await page.evaluate(() => window.__fakes.hide());
    await segment(2);
    const ms = await page.evaluate(() => { const { times } = window.__split; return times[2] - times[1]; });
    await page.waitForTimeout(2 * ms);
    same((await segments()).at(-1), 2, 'the last segment of a hidden page');
    check(await page.evaluate(() => new Promise((resolve) => {
      navigator.locks.request('equalization-heavy-work', { ifAvailable: true }, (lock) => {
        resolve(Boolean(lock));
        return lock && new Promise((end) => { window.__otherTab = end; });
      });
    })), 'a split that rests keeps another tab waiting');
    await page.evaluate(() => window.__fakes.show());
    await page.waitForFunction(() => document.getElementById('mx-status').textContent === 'Waiting for another tab: close it', null, { timeout: 5000 });
    await page.waitForTimeout(ms);
    same([(await segments()).at(-1), await page.evaluate(() => window.__fakes.awake())], [2, 0], 'the last segment and the wake locks while another tab works');
    check(await page.evaluate(() => { const el = document.getElementById('mx-status'); return el.scrollWidth <= el.clientWidth; }), 'the status line is cut while another tab works');
    await page.evaluate(() => window.__otherTab());
    await segment(3);
    same(await page.evaluate(() => window.__fakes.awake()), 1, 'wake locks when it goes on');
    await page.waitForTimeout(300);
    // A page that the system ends hears nothing: keep the record that `pagehide` would take back.
    const record = await page.evaluate(() => localStorage.getItem('equalization.attempts'));
    await page.goto(`${baseURL}test/browser/seed.js`);
    await page.evaluate((r) => localStorage.setItem('equalization.attempts', r), record);
    await open();
    await page.waitForSelector(ANSWER, { timeout: 5000 });
    await page.waitForTimeout(500);
    same([await notices(), await page.locator(ANSWER).allTextContents(), (await page.textContent('#mx-reopen')).trim()], [[OUT_OF_MEMORY], ['Try again'], 'Continue the split'], 'after the page was ended');
    check(await inViewport(page, ANSWER) && await page.isVisible('#mx-reopen'), 'the ways to go on are out of sight');
    await tap(page, ANSWER);
    await segment(4);
    same(await segments(), [3, 4], 'segments after "Try again"');
    await page.waitForTimeout(300);
    // The user goes to another app and closes the page there.
    await page.evaluate(() => window.__fakes.hide());
    await open();
    await page.waitForSelector('#mx-last', { timeout: 5000 });
    same(await notices(), [], 'messages after the page was closed');
    // The phone had no room to keep the model.
    await page.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry('models', { recursive: true }));
    const before = downloads.length;
    await tap(page, '#mx-reopen');
    await page.waitForSelector(ANSWER, { timeout: 5000 });
    same(await notices(), [QUESTION], 'the question before it goes on');
    await tap(page, `${ANSWER}:text-is("Cancel")`);
    await page.waitForTimeout(200);
    same([await notices(), await page.isVisible('#mx-reopen'), downloads.length - before], [[], true, 0], 'after Cancel, before it goes on');
    await loseEngine();
    await tap(page, '#mx-reopen');
    await tap(page, `${ANSWER}:text-is("Download")`);
    await page.waitForSelector(GO_ON, { timeout: 30000 });
    same([await notices(), await page.locator(GO_ON).allTextContents(), await segments()],
      [[`${ENGINE_LOST} What is already split still plays.`], ['Continue the split'], []], 'after the connection was lost');
    await page.evaluate(() => window.__findEngine());
    await tap(page, GO_ON);
    await finished();
    same(await segments(), [4, 5], 'segments after "Continue the split"');
    const stems = await stemsOf(page);
    if (whole) check(stems.pcm.equals(whole.pcm), 'the stems of a split in three parts are not those of one in a single run');
    whole ??= stems;
    await open();
    await page.waitForSelector('#mx-last', { timeout: 5000 });
    same((await page.textContent('#mx-reopen')).trim(), 'Open the last mix', 'the offer once the song is split');
  });

  await step('shown for a moment', async () => {
    await open();
    await split();
    await segment(0);
    // The page is shown and hidden again before it hears that its split rests, so the split runs one more segment.
    await page.evaluate(() => {
      const log = window.__split.log = [];
      const held = async () => (await navigator.locks.query()).held.some((lock) => lock.name === 'equalization-heavy-work');
      window.__split.rested = async () => {
        const { segments } = window.__split;
        if (!log.length) {
          window.__fakes.show();
          window.__fakes.hide();
        }
        const n = segments.length;
        log.push(null);
        const at = log.length - 1;
        await new Promise((r) => { setTimeout(r, 100); });
        log[at] = { held: await held(), segments: n };
      };
      window.__fakes.hide();
    });
    await page.waitForFunction(() => window.__split.log[1], null, { timeout: 60000 });
    const [first, second] = await page.evaluate(() => window.__split.log);
    same([first.held, second.held, second.segments - first.segments], [true, false, 1], 'the turn of the split at the first pause and at the second, and the segments between them');
  });

  await step('a song in Session Musician', async () => {
    await open();
    /** Opens a song of so many MB, as js/play/session.js does it. */
    const openSong = (mb) => page.evaluate(async (bytes) => {
      const { holdPlaying } = await import('/shared/heavy-lock.js');
      const song = window.__song = { closed: 0 };
      song.letGo = holdPlaying('session', bytes, async () => { song.closed++; song.letGo(); });
    }, mb * 2 ** 20);
    const closed = () => page.evaluate(() => window.__song.closed);
    await openSong(80);
    await split();
    await segment(0);
    same(await closed(), 1, 'how often the split closed the song');
    await openSong(40);
    await page.waitForFunction(() => !document.getElementById('mx-start').disabled, null, { timeout: 60000 });
    await openSong(80);
    await page.waitForSelector(GO_ON, { timeout: 5000 });
    same([await notices(), await closed()], [['The split stopped because a song was opened in Session Musician. What is already split still plays.'], 0], 'after a large song was opened');
    const n = (await segments()).length;
    await tap(page, GO_ON);
    await page.waitForFunction((k) => window.__split.segments.length > k, n, { timeout: 60000 });
    same([await notices(), await closed()], [[], 1], 'after "Continue the split"');
  });

  await step('a full disk', async () => {
    await open();
    await split();
    await segment(1);
    const cdp = await page.context().newCDPSession(page);
    const { origin } = new URL(baseURL);
    await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1e6 });
    await page.waitForSelector(GO_ON, { timeout: 60000 });
    same(await notices(), ['The browser ran out of storage space for the split stems, so splitting stopped. What is already split still plays. (QuotaExceededError)'], 'on a full disk');
    await cdp.send('Storage.overrideQuotaForOrigin', { origin });
    await tap(page, GO_ON);
    await finished();
    same((await segments()).at(-1), SEGMENTS, 'the last segment once there is room');
    if (whole) check((await stemsOf(page)).pcm.equals(whole.pcm), 'the stems after a full disk are not those of a single run');
  });

  await step('a computer', async () => {
    const context = await launch({ device: 'desktop', fakes: null });
    try {
      const p = context.pages()[0] ?? await context.newPage();
      await open(p, 'webgpu');
      const chooser = p.waitForEvent('filechooser', { timeout: 5000 });
      await p.click('#mx-split');
      await chooser;
      await p.waitForTimeout(200);
      same(await locks(p), 0, 'wake locks of a computer while the picker is open');
      await pick(p);
      await finished(p);
      same(await p.evaluate(() => window.__split.init.light), false, 'a computer with an adapter uses the light way');
      if (whole) {
        metrics.differenceDb = difference(await stemsOf(p), whole);
        const worst = Math.max(...Object.values(metrics.differenceDb));
        check(worst <= MAX_DIFFERENCE_DB, `a stem differs from WebGPU's by ${worst} dB of the mix`);
      }
      await open(p);
      await p.evaluate(() => { navigator.gpu.requestAdapter = async () => null; });
      await pick(p);
      await segment(1, p);
      check(await p.evaluate(() => {
        const el = document.getElementById('mx-status');
        el.textContent = 'Splitting 20% · about 12 min left';
        return el.scrollWidth <= el.clientWidth;
      }), 'the time left is cut');
      const { light, threads, maxPages } = await p.evaluate(() => window.__split.init);
      same([light, threads, maxPages, await notices(p)], [true, 4, null, []], 'a computer without an adapter');
    } finally {
      await context.close();
    }
  });

  await step('before Safari 27.3', async () => {
    const context = await launch({ fakes: 'ios' });
    try {
      const p = context.pages()[0] ?? await context.newPage();
      await p.addInitScript(() => { WebAssembly.validate = () => false; });
      await open(p);
      const heapOf = (who) => p.evaluate(async (w) => (await import('/shared/heavy-lock.js')).setHeapOwner(w), who);
      await heapOf('import');
      await pick(p);
      await p.waitForSelector('#mx-empty wa-callout', { timeout: 10000 });
      same(await notices(p), ['In this version of iOS a tab cannot split a song after an import. Close this tab and open the site again.'], 'after an import');
      await heapOf(null);
      await loseEngine(p);
      await split(p);
      await p.waitForSelector(GO_ON, { timeout: 30000 });
      same(await notices(p), [ENGINE_LOST], 'a split without the engine');
      await p.evaluate(() => window.__findEngine());
      await tap(p, GO_ON);
      await segment(1, p);
      await p.setInputFiles('#mx-resplit input[type=file]', SONG);
      await p.waitForSelector('#mx-notices [variant="danger"]', { timeout: 5000 });
      same(await notices(p), ['In this version of iOS a tab can split only once. Close this tab and open the site again.'], 'a second song');
      await p.waitForFunction(() => window.__split.segments.includes(2), null, { timeout: 60000 });
      same([await segments(p), await p.evaluate(() => window.__split.workers)], [[0, 1, 2], 2], 'the split that runs');
    } finally {
      await context.close();
    }
  });

  await step('an Android phone', async () => {
    const context = await launch({ fakes: 'android' });
    try {
      const p = context.pages()[0] ?? await context.newPage();
      await p.addInitScript(() => {
        Object.defineProperty(navigator.connection, 'type', { get: () => 'cellular' });
        const { setTimeout: real } = window;
        window.setTimeout = (fn, ms, ...args) => {
          if (ms !== 45000) return real(fn, ms, ...args);
          window.__rest = () => fn(...args);
          return 0;
        };
        const now = performance.now.bind(performance);
        window.__late = 0;
        performance.now = () => now() + window.__late;
      });
      await open(p);
      await pick(p);
      await p.waitForSelector(ANSWER, { timeout: 10000 });
      same(await notices(p), [`${QUESTION} You are on mobile data.`], 'the question on mobile data');
      await tap(p, `${ANSWER}:text-is("Download")`);
      await segment(1, p);
      const ms = await p.evaluate(() => {
        window.__late = 60000;
        const { times } = window.__split;
        return times[1] - times[0];
      });
      await segment(2, p);
      same(await notices(p), ['This takes longer now because the device is warm.'], 'after a segment of a minute');
      await p.evaluate(() => window.__fakes.hide());
      await segment(3, p);
      await p.evaluate(() => window.__rest());
      await p.waitForTimeout(3 * ms);
      same((await segments(p)).at(-1), 4, 'the last segment after 45 s in the background');
      await p.evaluate(() => window.__fakes.show());
      await finished(p);
      same(await notices(p), [], 'messages at the end');
    } finally {
      await context.close();
    }
  });

  await step('too little memory', async () => {
    const context = await launch({ fakes: 'android-small' });
    try {
      const p = context.pages()[0] ?? await context.newPage();
      await open(p);
      const shown = await p.evaluate(() => { const el = document.getElementById('mx-split'); return [el.disabled, el.checkVisibility(), el.hint]; });
      same(shown, [true, true, LITTLE_MEMORY], 'the picker of a small phone');
    } finally {
      await context.close();
    }
  });

  return { ok: failures.length === 0, failures, metrics };
};
