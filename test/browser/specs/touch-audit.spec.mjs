// Every view, card and dialog in the five window sizes of phones and tablets: node tools/run-browser-tests.mjs touch-audit
//
//  - A finger meets each control on 44 px, inside a table on 24 px. A link inside a text is as high as its line.
//  - No text is smaller than 11 px.
//  - Nothing scrolls sideways but what is made for it, no control is cut off at the side, no button or select
//    cuts its text without a "…", and joined buttons stand in one row.
//  - On the Play view the transport and the dock are in the window together when a song opens, and the dock stays there at
//    every scroll position, whatever is open.
//  - In the Mixer no strip that scrolls below the toolbar takes its taps.
//
// The states are those of a musician at work: songs in all conditions, an import with its question and its progress, a song
// with six stems and one without, a full chain, six tracks in the Mixer, every dialog and every open list. Each is measured
// in all sizes; a picture of each, also in dark colours, goes to $S/shots/touch-audit. No models.

import fs from 'node:fs';
import path from 'node:path';
import { encodeWav } from '../../../js/dsp/wav.js';
import { noSidewaysScroll, tap } from '../touch.mjs';
import { choose, dialogHidden, dialogShown, openSession, openSong, selectTab, selectView, setValue, toggleDetails, wantStep } from '../wa.mjs';

export const device = 'phone';
export const fakes = 'android';
export const timeout = 900;

const SIZES = [[320, 568], [390, 844], [844, 390], [768, 1024], [1024, 768]];
const DARK = [[390, 844], [1024, 768]];
/** A phone held sideways, with the bars of its browser. */
const LOW = [844, 340];
/** What a finger swipes sideways: tabs, sections, the bands of the equalizer, the strips of the Mixer, a developer's table. */
const SIDEWAYS = ['tabs', 'session-views', 'section-list', 'effects-container', 'mx-desk', 'selftests'];
const SHOTS = process.env.S ? path.join(process.env.S, 'shots', 'touch-audit') : null;

/** A quiet tone as a WAV file for a picker. */
const tone = (name, seconds, hz = 220) => {
  const y = Float32Array.from({ length: seconds * 44100 }, (_, i) => 0.1 * Math.sin((2 * Math.PI * hz * i) / 44100));
  return { name, mimeType: 'audio/wav', buffer: Buffer.from(encodeWav([y], 44100, { format: 'pcm16' })) };
};
const TRACKS = ['Bass', 'Drums', 'Keys', 'Lead Guitar Double', 'Percussion', 'Vocals'];

/** The import worker of this spec: it finds the bars, and stays in the third segment of the separation. */
const standIn = (base) => `
import { serveRpc } from '${base}js/util/rpc.js';
import { readJson, writeJson } from '${base}js/storage/opfs.js';
const basic = await (await fetch('${base}test/fixtures/analysis-basic.json')).json();
const done = async () => ({});
serveRpc(self, {
  'sep/fetch': done, 'sep/init': done, 'sep/release': done, 'sep/throttle': done, 'an/init': done, 'an/throttle': done,
  'an/stage-a': async ({ songId, dir }) => {
    await writeJson([...dir, 'analysis.json'], { ...basic, songId, stageB: 'pending', chords: null, key: null, jump: null, intensity: null,
      inputs: { ...basic.inputs, stemsModelId: null, models: { ...basic.inputs.models, chordmini: null } } });
    return { tempo: basic.tempo, sections: basic.sections };
  },
  'an/stage-b': async ({ dir, modelId }) => {
    const a = await readJson([...dir, 'analysis.json']);
    await writeJson([...dir, 'analysis.json'], { ...a, chords: basic.chords, key: basic.key, jump: basic.jump, inputs: { ...basic.inputs, stemsModelId: modelId } });
    return { followerRef: null };
  },
  'sep/separate': (_, { signal, emit }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
    for (const segment of [1, 2, 3]) setTimeout(emit, 300 * segment, 'sep/progress', { phase: 'separate', segment, segments: 48 });
  }),
});`;

/**
 * What a finger or an eye misses in the part of the page that shows. Runs in the page.
 * @returns {Promise<{ controls: number, small: string[], text: string[], outside: string[], cut: string[], sideways: string[] }>}
 */
async function look() {
  const FINGER = 44;
  const IN_TABLE = 24;
  const TEXT = 11;
  /** The controls, and the part that a finger has to meet where that is not the whole element. */
  const CONTROLS = {
    'wa-button': null, 'wa-tab': null, 'wa-switch': '[part~="switch"]', 'wa-checkbox': null, 'wa-radio': null, 'wa-select': '[part~="combobox"]',
    'wa-input': '[part~="base"]', 'wa-number-input': '[part~="base"]', 'wa-slider': '[part~="thumb"]', 'wa-details': '[part~="header"]',
    'wa-file-input': '[part~="dropzone"]', 'wa-dropdown-item': null, 'wa-option': null, a: null, button: null, input: null, audio: null,
  };
  /** Where a control shows a text that it can cut off. */
  const TEXTS = { 'wa-button': '[part~="label"]', 'wa-select': '[part~="display-input"]' };
  const parent = (n) => n.assignedSlot ?? n.parentNode ?? n.host;
  const within = (n, test) => { for (let e = n; e; e = parent(e)) if (e.nodeType === 1 && test(e)) return e; return null; };
  const deepest = (x, y) => {
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  const name = (el) => `${el.id || el.getAttribute('data-action') || el.getAttribute('data-cue') || el.getAttribute('label') || el.textContent.trim().replace(/\s+/g, ' ').slice(0, 30) || el.localName}`;
  const scrolls = (el) => ['auto', 'scroll'].includes(getComputedStyle(el).overflowX) && el.scrollWidth > el.clientWidth;
  /** The nearest box that cuts what is inside it, or that scrolls sideways. */
  const frame = (el) => within(parent(el), (e) => e !== document.body && getComputedStyle(e).overflowX !== 'visible') ?? document.documentElement;
  const out = { controls: 0, small: [], text: [], outside: [], cut: [], sideways: [] };
  // An open dialog makes the page behind it inert, and an open list covers it.
  const top = document.querySelector('wa-select[open], wa-dropdown[open]') ?? [...document.querySelectorAll('wa-dialog')].findLast((d) => d.open);
  const controls = [];

  const walk = (root) => {
    for (const el of root.children) {
      if (['SCRIPT', 'STYLE', 'TEMPLATE'].includes(el.tagName) || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
        // A slot and a host with `display: contents` have no box, their content has.
        if (getComputedStyle(el).display !== 'contents') continue;
      }
      const box = el.getBoundingClientRect();
      const words = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data.trim()).join(' ').trim();
      if ((words || el.localName === 'canvas') && box.width > 1 && box.height > 1) {
        const px = parseFloat(getComputedStyle(el).fontSize);
        if (px < TEXT) out.text.push(`${px} px: ${words || name(el)}`);
      }
      if (scrolls(el) && box.width > 1) {
        out.sideways.push(within(el, (e) => e.id && e.getRootNode() === document)?.id);
      }
      if (el.localName === 'wa-button-group' && getComputedStyle(el.shadowRoot.querySelector('[part~="button-group"]')).rowGap === 'normal') {
        const rows = new Set([...el.children].filter((b) => b.checkVisibility()).map((b) => Math.round(b.getBoundingClientRect().top)));
        if (rows.size > 1) out.cut.push(`${name(el)}, joined in ${rows.size} rows`);
      }
      // What a control is made of is the control's; the two buttons of a number field are controls of their own. The kit's
      // buttons at the ends of a row of tabs only fade it.
      const host = el.getRootNode().host?.localName;
      const part = host === 'wa-tab-group' || (host in CONTROLS && host !== 'wa-number-input') || el.localName === 'input' && host;
      if (el.localName in CONTROLS && !el.disabled && !part) controls.push(el);
      if (el.shadowRoot) walk(el.shadowRoot);
      walk(el);
    }
  };
  walk(top ?? document.body);

  for (const el of controls) {
    const inside = CONTROLS[el.localName];
    const target = inside ? el.shadowRoot?.querySelector(inside) : el;
    if (!target) throw new Error(`${el.localName} has no ${inside}`);
    const box = target.getBoundingClientRect();
    if (box.width <= 1 || box.height <= 1) continue; // only for a screen reader
    out.controls++;
    const edge = frame(el);
    const { left, right } = edge === document.documentElement ? { left: 0, right: edge.clientWidth } : edge.getBoundingClientRect();
    if ((box.left < left - 1 || box.right > right + 1) && !scrolls(edge)) out.outside.push(`${name(el)}: ${Math.round(box.left)} to ${Math.round(box.right)} in ${Math.round(left)} to ${Math.round(right)}`);
    const text = el.localName in TEXTS && el.shadowRoot.querySelector(TEXTS[el.localName]);
    if (text?.clientWidth > 1 && text.scrollWidth > text.clientWidth + 1 && getComputedStyle(text).textOverflow !== 'ellipsis') out.cut.push(name(el));

    const line = el.localName === 'a' && within(parent(el), (e) => ['p', 'li', 'figcaption'].includes(e.localName));
    if (line) continue;
    const need = within(el, (e) => e.localName === 'table') ? IN_TABLE : FINGER;
    // A finger drags a slider from anywhere but the texts below its track (shared/touch-sliders.js). The words of a switch
    // are the element's own.
    const area = { 'wa-slider': target.closest('[part~="slider"]'), 'wa-switch': el }[el.localName] ?? target;
    /** Another control can lie over a large one, so its size is no proof: how far around a place does a finger meet it? */
    const reach = (what, x, y) => {
      const meets = (dx, dy) => {
        const hit = deepest(x + dx, y + dy);
        return within(hit, (e) => e === area) && !within(hit, (e) => ['hint', 'references'].includes(e.id));
      };
      const span = (along) => {
        let n = 0;
        for (const way of [1, -1]) for (let d = 0.5; d < need && meets(...along(way * d)); d++) n++;
        return n;
      };
      const met = [span((d) => [d, 0]), span((d) => [0, d])];
      if (Math.min(...met) < need - 1) out.small.push(`${what}: ${met.join('x')}`);
    };
    target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const { x, y, width, height } = target.getBoundingClientRect();
    reach(name(el), x + width / 2, y + height / 2);
    if (el.dataset.tap === 'set') {
      // A tap sets the value anywhere on the track: look halfway between the thumb and the end that is farther from it.
      const track = el.shadowRoot.querySelector('[part~="track"]').getBoundingClientRect();
      const middle = x + width / 2;
      const end = middle - track.left > track.right - middle ? track.left : track.right;
      reach(`${name(el)}, its track`, (middle + end) / 2, track.top + track.height / 2);
    }
  }
  return out;
}

export default async ({ page, baseURL, launch, log }) => {
  const failures = [];
  const metrics = {};
  const check = (cond, msg) => { if (!cond) failures.push(msg); };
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
  const sizeTo = async ([width, height], p = page) => {
    await p.setViewportSize({ width, height });
    await p.waitForTimeout(300); // the Mixer draws another desk
  };
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const shot = async (name, p, fullPage) => {
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage });
  };

  /** Measure what shows now in all sizes. `ready` brings back what a change of the size closes. */
  const audit = async (name, { p = page, full = true, ready = async () => {} } = {}) => {
    const found = {};
    for (const size of SIZES) {
      const at = size.join('x');
      await sizeTo(size, p);
      await ready();
      if (!(await noSidewaysScroll(p))) (found['the page scrolls sideways'] ??= []).push(at);
      const r = await p.evaluate(look);
      check(r.controls > 1, `${name}, ${at}: ${r.controls} controls`);
      r.sideways = r.sideways.filter((id) => !SIDEWAYS.includes(id));
      for (const kind of ['small', 'text', 'outside', 'cut', 'sideways']) for (const what of r[kind]) (found[`${kind}: ${what}`] ??= []).push(at);
      metrics[name] = Math.max(metrics[name] ?? 0, r.controls);
      await p.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
      await shot(`${name}-${at}`, p, full);
    }
    await p.emulateMedia({ colorScheme: 'dark' });
    for (const size of DARK) {
      await sizeTo(size, p);
      await ready();
      await shot(`${name}-${size.join('x')}-dark`, p, full);
    }
    await p.emulateMedia({ colorScheme: 'light' });
    for (const [what, sizes] of Object.entries(found)) failures.push(`${name}: ${what} (${sizes.join(', ')})`);
  };
  /** The dock is in the window at every place of the page, and does not cover the Position slider when a song `opened`. */
  const dock = async (name, { opened = false } = {}) => {
    for (const size of [...SIZES, LOW]) {
      await sizeTo(size);
      const seen = await page.evaluate(async () => {
        const at = (id) => document.getElementById(id).getBoundingClientRect();
        const lost = [];
        document.getElementById('play-status').scrollIntoView({ block: 'start', behavior: 'instant' });
        const [slider, cues] = [at('position'), at('cues')];
        for (let y = 0; ; y += 150) {
          scrollTo({ top: y, behavior: 'instant' });
          await new Promise(requestAnimationFrame);
          const { top, bottom } = at('cues');
          if (top < 0 || bottom > innerHeight + 1) lost.push(Math.round(scrollY));
          if (scrollY < y) break;
        }
        return { covered: Math.round(slider.bottom - cues.top), lost };
      });
      metrics[`${name} ${size.join('x')}`] = seen;
      check(!opened || seen.covered <= 0, `${name}, ${size.join('x')}: the dock covers ${seen.covered} px of the Position slider when a song opens`);
      check(seen.lost.length === 0, `${name}, ${size.join('x')}: the dock is out of the window at ${seen.lost}`);
    }
  };
  /** An empty profile. */
  const wipe = async (p = page) => {
    await p.goto(`${baseURL}test/browser/seed.js`);
    await p.evaluate(async () => {
      localStorage.clear();
      const root = await navigator.storage.getDirectory();
      for await (const name of root.keys()) await root.removeEntry(name, { recursive: true });
    });
  };
  const seed = (title, state = 'ready', p = page) => p.evaluate(async (o) => {
    const { seedSong } = await import('/test/browser/seed.js');
    return seedSong(window.__session, o);
  }, { title, state });
  const openAll = (selector, p = page) => p.evaluate((s) => { for (const d of document.querySelectorAll(`${s} wa-details`)) d.open = true; }, selector);

  await wipe();
  await openSession(page, baseURL);
  await step('Songs', async () => {
    await audit('songs-empty');
  });

  const songs = [await seed('A Song With a Rather Long Title for a Small Phone'), await seed('Only a Mix', 'mix-only'), await seed('Left in the Middle', 'stage-a')];
  await page.evaluate(() => window.__session.settings.set('countIn', false));

  await step('Songs in all conditions', async () => {
    // A song was open when the page was closed.
    await openSong(page, songs[0]);
    await page.evaluate(() => window.__session.services.session.seek(12));
    await openSession(page, baseURL);
    await page.waitForSelector('#library-continue li', { timeout: 10000 });
    await page.evaluate(() => { document.getElementById('about').open = true; });
    await audit('songs');
    await page.evaluate(() => { document.getElementById('about').open = false; });
  });

  await step('Import', async () => {
    await page.evaluate(async (source) => {
      const { setWorkerFactory } = await import('/js/util/worker-pool.js');
      setWorkerFactory((name, url) => new Worker(name === 'import' ? URL.createObjectURL(new Blob([source], { type: 'text/javascript' })) : url, { type: 'module', name }));
    }, standIn(baseURL));
    await page.setInputFiles('#song-file', tone('My New Song With Another Long Name.wav', 32));
    await page.waitForSelector('#import-jobs [data-field="question"] wa-button', { timeout: 30000 });
    await audit('import-question');
    await tap(page, '#import-jobs wa-button[data-rung="cpu6"]');
    await page.waitForFunction(() => /^Segment 3 of 48/.test(document.querySelector('#import-jobs li[data-stage="separate"] [data-field="state"]').textContent), null, { timeout: 30000 });
    await audit('import-progress');
    await page.evaluate(() => window.__session.services.importer.cancelAll());
  });

  await step('Play without a song', async () => {
    await openSession(page, baseURL, 'play');
    await audit('play-empty');
  });

  await step('Play with six stems', async () => {
    await openSong(page, songs[0]);
    await page.waitForTimeout(500);
    await dock('six stems', { opened: true });
    const follow = (o) => page.evaluate(async (more) => {
      const { store } = window.__session;
      const { SETUP_TEXT } = await import('/js/follow/setup.js');
      const { warning, ...rest } = more;
      store.update('follow', (f) => ({ ...f, warning, setup: rest.setup ? { step: 'headphones', text: SETUP_TEXT.headphones, error: 'The microphone is off.', busy: false } : null, warningCodes: warning ? ['no-calibration'] : [] }));
    }, o);
    await follow({ setup: true, warning: null });
    await audit('play-follow-setup');
    await follow({ setup: false, warning: 'Measure the latency first.' });
    await openAll('#play');
    await page.evaluate(async () => {
      const { EV, emit } = await import('/js/contracts/events.js');
      emit(window.__session.bus, EV.ERROR, { message: 'Could not open the microphone: another app uses it.', fatal: false });
    });
    await page.waitForSelector('#alerts wa-callout', { timeout: 5000 });
    await audit('play');
    await page.evaluate(() => { document.getElementById('about').open = true; });
    await dock('everything open');
  });

  await step('Play with a full mix', async () => {
    await openSession(page, baseURL);
    await openSong(page, songs[1]);
    await audit('play-mix');
    await page.evaluate(async ([other, id]) => {
      const { songs: store, importer } = window.__session.services;
      const { separation } = await store.get(other);
      await store.patch(id, { separation });
      await importer.refreshLibrary();
    }, songs);
    await page.waitForSelector('#stems-ready:not([hidden])', { timeout: 5000 });
    await audit('play-stems-ready');
  });

  await step('Footswitch', async () => {
    await selectView(page, 'footswitch');
    await page.keyboard.press('PageDown');
    await page.waitForSelector('#devices-rows tr', { timeout: 5000 });
    await openAll('#footswitch');
    await tap(page, '#mapping-rows [data-learn="vamp"]');
    await audit('footswitch');
  });

  await step('Test bench', async () => {
    await page.evaluate(async (songId) => {
      const { writeJson } = await import('/js/storage/opfs.js');
      const alignment = { median: 0.0412, p95: 0.1234, max: 1.2345, lostRate: 0.012 };
      for (const [takeId, extra] of [['take-20261226-120000', {}], ['take-20261226-130000', { invalid: 'interrupted' }]]) {
        await writeJson(['takes', takeId, 'meta.json'], { takeId, songId, createdAt: '2026-12-26T12:00:00.000Z', complete: true, ...extra });
        await writeJson(['takes', takeId, 'score.json'], { alignment, tempo: { medianPct: 0.42 } });
      }
    }, songs[0]);
    await openSession(page, baseURL, 'bench');
    await page.waitForSelector('#results-rows tr:nth-child(2)', { timeout: 10000 });
    await toggleDetails(page, '#developer-tools', true);
    await audit('bench');
  });

  await step('Dialogs', async () => {
    await tap(page, '#open-settings');
    await dialogShown(page, 'settings');
    await openAll('#settings');
    await audit('settings', { full: false });
    await audit('settings-list', {
      full: false,
      ready: async () => {
        await page.evaluate(() => {
          const select = document.getElementById('instrument');
          select.scrollIntoView({ block: 'center', behavior: 'instant' });
          return select.show();
        });
        await page.waitForFunction(() => {
          const { top, bottom } = document.querySelector('#instrument wa-option').getBoundingClientRect();
          return top >= 0 && bottom <= innerHeight;
        }, null, { timeout: 5000 });
      },
    });
    await page.evaluate(() => document.getElementById('instrument').hide());
    await choose(page, 'settings', 'cancel');
    await dialogHidden(page, 'settings');
    await selectView(page, 'library');
    await tap(page, '#library-rows wa-button[data-action="delete"]');
    await dialogShown(page, 'confirm-dialog');
    await audit('confirm', { full: false });
    await choose(page, 'confirm-dialog', 'cancel');
    await dialogHidden(page, 'confirm-dialog');
    await page.evaluate(() => { document.querySelector('wa-page > header wa-dropdown').open = true; });
    await audit('theme', { full: false });
    await page.evaluate(async () => {
      document.querySelector('wa-page > header wa-dropdown').open = false;
      const { EV, emit } = await import('/js/contracts/events.js');
      emit(window.__session.bus, EV.ERROR, { message: 'The analysis worker stopped.', detail: 'Error: '.repeat(20), fatal: true });
    });
    await dialogShown(page, 'error-dialog');
    await audit('error', { full: false });
  });

  await step('Signal Chain', async () => {
    await page.goto(baseURL);
    await selectTab(page, 'signal-chain');
    await page.waitForSelector('.source-file-input', { timeout: 10000 });
    await audit('chain-empty');
    await page.evaluate(() => { document.getElementById('add-dropdown').open = true; });
    await audit('chain-menu', { full: false });
    await page.evaluate(() => {
      const menu = document.getElementById('add-dropdown');
      menu.open = false;
      for (const value of ['equalization', 'compressor', 'delay', 'reverb', 'distortion', 'gate', 'panner']) {
        menu.dispatchEvent(new CustomEvent('wa-select', { detail: { item: { value } } }));
      }
    });
    await page.setInputFiles('.source-file-input input[type=file]', tone('A Loop With a Long Name for a Phone.wav', 4));
    await page.waitForSelector('.source-player:not([hidden])', { timeout: 5000 });
    await audit('chain');
  });

  await step('Mixer', async () => {
    await page.goto(baseURL);
    await selectTab(page, 'mixer');
    await page.waitForSelector('#mx-load', { timeout: 10000 });
    await page.setInputFiles('#mx-split input[type=file]', tone('One Finished Song.wav', 32));
    await page.waitForSelector('#mx-empty wa-callout wa-button', { timeout: 20000 });
    await audit('mixer-question');
    await page.setInputFiles('#mx-load input[type=file]', TRACKS.map((name, i) => tone(`${name}.wav`, 8, 110 * (i + 1))));
    await page.waitForSelector('#mx-start:not([disabled])', { timeout: 20000 });
    await page.waitForSelector('#mx-unpack', { state: 'hidden', timeout: 20000 });
    // The thumb of a fader at the top comes nearest to the name above it, one at the bottom to Mute.
    await setValue(page, '#mx-1-fader', 6);
    await setValue(page, '#mx-2-fader', -60);
    await audit('mixer');
    const ready = async () => {
      if (await page.isVisible('#mx-0-open') && !(await page.isVisible('#mx-panel'))) await tap(page, '#mx-0-open');
    };
    await audit('mixer-track', { ready });
    // With a track open the strips scroll below the toolbar.
    for (const size of SIZES) {
      await sizeTo(size);
      await ready();
      const over = await page.evaluate(async () => {
        const bar = document.getElementById('mx-toolbar');
        const found = new Set();
        for (let y = 0; ; y += 20) {
          scrollTo({ top: y, behavior: 'instant' });
          await new Promise(requestAnimationFrame);
          for (const el of bar.querySelectorAll('wa-button, wa-slider, wa-file-input')) {
            const box = el.getBoundingClientRect();
            const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
            if (hit && !bar.contains(hit)) found.add(hit.id || hit.localName);
          }
          if (scrollY < y) break;
        }
        return [...found];
      });
      check(!over.length, `mixer-track, ${size.join('x')}: over the toolbar: ${over}`);
    }
  });

  await step('a small Android phone', async () => {
    const context = await launch({ device, fakes: 'android-small', contextOptions: { baseURL } });
    try {
      const p = await context.newPage();
      await wipe(p);
      await p.goto(baseURL);
      await selectTab(p, 'mixer');
      await p.waitForSelector('#mx-load', { timeout: 10000 });
      await audit('small-mixer', { p });
      await openSession(p, baseURL);
      await seed('On a Small Phone', 'stage-a', p);
      await tap(p, '#library-rows wa-button[data-action="resume"]');
      await p.waitForSelector('#import-jobs [data-field="question"] wa-button', { timeout: 20000 });
      await audit('small-question', { p });
    } finally {
      await context.close();
    }
  });

  await step('an iPhone', async () => {
    const context = await launch({ device, fakes: 'ios', contextOptions: { baseURL } });
    try {
      const p = await context.newPage();
      await wipe(p);
      await openSession(p, baseURL, 'footswitch');
      await audit('iphone-footswitch', { p });
      await p.evaluate(() => window.__fakes.loseLock());
      await p.waitForSelector('#session-gate wa-callout, #gate-title', { timeout: 10000 });
      await audit('iphone-gate', { p });
    } finally {
      await context.close();
    }
  });

  await wipe(page); // the six tracks, the chain and the songs would stand in the way of the next spec
  return { ok: failures.length === 0, failures, metrics };
};
