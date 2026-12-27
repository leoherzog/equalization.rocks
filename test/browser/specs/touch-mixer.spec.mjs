// The Mixer under two thumbs: node tools/run-browser-tests.mjs touch-mixer
//
//  - A file that is no audio, that cannot be read, or that is too long to decode here gets a sentence.
//  - The compact desk on a phone and on a tablet held sideways: a whole strip and the transport are in view at once, held
//    either way; two faders move at once; a second finger presses the buttons while one holds a fader; a track's name
//    opens its nine controls. An upright tablet has the whole desk.
//  - A reload brings the last mix back with its desk and place, and a second tab leaves it alone.
//  - A call stops the mix, keeps the place, says so in view and never leaves Start waiting. The system's Play button
//    starts it.
//  - A full disk leaves what is unpacked, and audio that is gone ends the session. Both say so.
//  - An import and the Mixer take turns, tried with a stand-in for the import.
//
// Chromium that looks like Safari on an iPhone (test/browser/fakes.js). No models.

import { innerAttr, selectTab, wantStep } from '../wa.mjs';
import { drag, inViewport, noPageScroll, noSidewaysScroll, pointOf, tap, twoFingers } from '../touch.mjs';

export const device = ['phone', 'tablet'];
export const fakes = 'ios';
export const timeout = 240;

const KNOBS = ['gate', 'comp', 'low', 'mid', 'high', 'drive', 'pan', 'delay', 'reverb'];
const SIZES = {
  phone: [[390, 844], [390, 664], [844, 390], [844, 340], [320, 568]],
  tablet: [[768, 1024], [1024, 768]],
};

/** A quiet tone as a 16-bit mono 44.1 kHz WAV. */
const toneWav = (seconds, hz) => {
  const frames = 44100 * seconds;
  const wav = Buffer.alloc(44 + 2 * frames);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + 2 * frames, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(44100, 24); wav.writeUInt32LE(88200, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(2 * frames, 40);
  for (let i = 0; i < frames; i++) wav.writeInt16LE(Math.round(3000 * Math.sin((2 * Math.PI * hz * i) / 44100)), 44 + 2 * i);
  return wav;
};
const NAMES = ['Bass', 'Drums', 'Keys', 'Lead Guitar Double', 'Vocals'];
const SONG = NAMES.map((name, i) => ({ name: `${name}.wav`, mimeType: 'audio/wav', buffer: toneWav(30, 200 + 70 * i) }));
const NOTES = { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not audio') };

const thumb = (id) => `#mx-${id} [part~="thumb"]`;

export default async ({ page, context, baseURL, launch, log, device: on }) => {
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
  const sizeTo = async (width, height) => {
    await page.setViewportSize({ width, height });
    // A new desk draws its cards again.
    await page.waitForTimeout(300);
  };

  const open = async (p = page) => {
    await p.goto('about:blank');
    await p.goto(new URL('#mixer', baseURL).href);
    await p.waitForFunction(() => customElements.get('wa-file-input') && document.getElementById('tabs')?.active === 'mixer'
      && !document.documentElement.classList.contains('wa-cloak'), null, { timeout: 30000 });
  };
  const ready = (p = page) => p.waitForFunction(() => !document.getElementById('mx-start').disabled
    && [...document.querySelectorAll('#mx-desk wa-slider')].every((s) => s.shadowRoot?.querySelector('[part~="thumb"]')), null, { timeout: 30000 });
  const load = async (files = SONG, p = page) => {
    await p.setInputFiles('#mx-load input[type=file]', files);
    await ready(p);
  };
  const need = async () => {
    if (await page.evaluate(() => !document.getElementById('mx-start') || document.getElementById('mx-start').disabled)) {
      await open();
      await load();
    }
  };

  const value = (id) => page.evaluate((i) => document.getElementById(`mx-${i}`).value, id);
  const notices = () => page.evaluate(() => [...document.querySelectorAll('#mx-root wa-callout')].map((c) => c.textContent.trim()));
  const playing = (p = page) => p.waitForFunction(() => !document.getElementById('mx-stop').disabled && !document.getElementById('mx-start').loading, null, { timeout: 5000 });
  const stopped = (ms = 5000) => page.waitForFunction(() => document.getElementById('mx-stop').disabled && !document.getElementById('mx-start').disabled, null, { timeout: ms });
  const clock = () => page.evaluate(() => document.getElementById('mx-clock').textContent);
  const moves = (from) => page.waitForFunction((was) => document.getElementById('mx-clock').textContent !== was, from, { timeout: 4000 });
  /** Which of these a finger does not meet in its own middle where the page stands now. */
  const covered = (ids) => page.evaluate((list) => list.filter((id) => {
    const el = document.getElementById(`mx-${id}`);
    const r = el.getBoundingClientRect();
    return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) !== el;
  }), ids);
  const outside = async (ids) => {
    const out = [];
    for (const id of ids) if (!(await inViewport(page, `#mx-${id}`))) out.push(id);
    return out;
  };

  await step('files', async () => {
    await open();
    await page.setInputFiles('#mx-load input[type=file]', NOTES);
    await page.waitForSelector('#mx-empty wa-callout', { timeout: 5000 });
    same(await notices(), ['notes.txt is not an audio file.'], 'a text file alone');
    await page.setInputFiles('#mx-load input[type=file]', { name: 'half.zip', mimeType: 'application/zip', buffer: Buffer.from('half of it') });
    const broken = page.locator('#mx-session wa-callout:visible');
    await broken.first().waitFor({ timeout: 5000 });
    same((await broken.allTextContents()).map((text) => text.trim()), ['This zip file could not be read. Its directory is missing.'], 'a broken file');
    // Frames of 32 kbit/s for 16 minutes. As floats they would take 370 MB, twice.
    const frame = Buffer.alloc(104);
    frame.set([0xff, 0xfb, 0x10, 0x64]);
    await page.evaluate(() => {
      window.__decodes = 0;
      const { decodeAudioData } = BaseAudioContext.prototype;
      BaseAudioContext.prototype.decodeAudioData = function decode(...args) { window.__decodes += 1; return decodeAudioData.apply(this, args); };
    });
    await page.setInputFiles('#mx-load input[type=file]', { name: 'Concert.mp3', mimeType: 'audio/mpeg', buffer: Buffer.alloc(104 * 36760, frame) });
    const minutes = on === 'phone' ? 10 : 15;
    await tap(page, '#mx-0-open');
    await page.getByText(`This file is 16:00 long. This device can decode ${minutes} minutes at once; a WAV file can be longer.`).first().waitFor({ timeout: 10000 });
    same(await page.evaluate(() => window.__decodes), 0, 'decodes of a file that is too long');
    await load([NOTES, ...SONG]);
    check((await notices()).includes('notes.txt is not an audio file.'), `a text file among tracks: ${JSON.stringify(await notices())}`);
    same(await page.locator('#mx-strips .strip').count(), SONG.length, 'strips');
  });

  await step('a strip and the transport in view', async () => {
    await need();
    for (const [width, height] of SIZES[on]) {
      const at = `${width}x${height}`;
      await sizeTo(width, height);
      const small = width < 768 || height < 800;
      same(await page.evaluate(() => Boolean(document.getElementById('mx-0-open'))), small, `${at}: the compact desk`);
      check(await noSidewaysScroll(page), `${at}: the page scrolls sideways`);
      // The strips right below the toolbar.
      await page.evaluate(() => {
        window.scrollTo(0, 0);
        window.scrollBy(0, document.getElementById('mx-desk').getBoundingClientRect().top - document.getElementById('mx-toolbar').offsetHeight);
      });
      const strip = [small ? '0-open' : '0-name', '0-meter', '0-fader', '0-mute', '0-solo'];
      const transport = ['start', 'stop', 'seek'];
      same(await outside([...strip, ...transport]), [], `${at}: out of view`);
      same(await covered([...strip, ...transport]), [], `${at}: covered`);
      const still = await noPageScroll(page, () => drag(page, thumb('0-fader'), {
        dy: 40,
        held: async () => same([await outside(transport), await covered(transport)], [[], []], `${at}: the transport while a fader moves`),
      }));
      check(still, `${at}: a fader moved the page`);
      const seek = await page.locator('#mx-seek').boundingBox();
      metrics[at] = { fader: await value('0-fader'), strip: Math.round((await page.locator('#mx-strips .strip').first().boundingBox()).height), seek: Math.round(seek.width) };
      check(metrics[at].fader < -5, `${at}: the fader is at ${metrics[at].fader}`);
      check(seek.width >= 80, `${at}: the seek bar is ${seek.width} px wide`);
      await page.evaluate(() => {
        const fader = document.getElementById('mx-0-fader');
        fader.value = 0;
        fader.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    await sizeTo(...SIZES[on][0]);
  });

  await step('two faders at once', async () => {
    await need();
    const still = await noPageScroll(page, () => twoFingers(page, { target: thumb('0-fader'), dy: 30 }, { target: thumb('1-fader'), dy: 60 }));
    const [a, b] = [await value('0-fader'), await value('1-fader')];
    metrics.two = [a, b];
    check(still && a < -4 && b < 1.7 * a, `two fingers, 30 and 60 px down: ${a} and ${b} dB, the page ${still ? 'stood still' : 'moved'}`);
  });

  await step('a second finger on the buttons', async () => {
    await need();
    const cdp = await context.newCDPSession(page);
    const send = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
    /** Taps a button while another finger drags the first fader. */
    const tapBeside = async (id) => {
      const finger = { ...(await pointOf(page, thumb('0-fader'))), id: 0 };
      const other = { ...(await pointOf(page, `#mx-${id}`)), id: 1 };
      await send('touchStart', [finger]);
      for (let i = 0; i < 4; i++) await send('touchMove', [{ ...finger, y: finger.y += 5 }]);
      await send('touchStart', [finger, other]);
      await page.waitForTimeout(60);
      await send('touchEnd', [other]);
      await page.waitForTimeout(300);
      const held = await page.evaluate(() => document.getElementById('mx-0-fader').hasAttribute('data-dragging'));
      await send('touchEnd', []);
      check(held, `the fader was let go by a tap on ${id}`);
    };
    const muted = () => Promise.all([0, 1, 2].map((i) => innerAttr(page, `#mx-${i}-mute`, 'aria-pressed')));
    await tapBeside('1-mute');
    same(await muted(), ['false', 'true', 'false'], 'Mute after a tap beside a held fader');
    await tapBeside('1-mute');
    same(await muted(), ['false', 'false', 'false'], 'Mute after the next one');
    await tapBeside('start');
    await playing();
    await tapBeside('stop');
    await stopped();
    if (on === 'phone') {
      const before = await page.locator('#mx-0-mute').boundingBox();
      await twoFingers(page, { target: '#mx-0-mute', dx: -60 }, { target: '#mx-1-mute', dx: -60 });
      const moved = Math.round((await page.locator('#mx-0-mute').boundingBox()).x - before.x);
      metrics.pushed = moved;
      same(await muted(), ['false', 'false', 'false'], `Mute after two fingers pushed the strips by ${moved} px`);
    }
  });

  await step('the nine controls of a track', async () => {
    await need();
    const shown = (where) => page.evaluate((s) => [...document.querySelectorAll(`${s} wa-slider:not(.fader)`)].filter((el) => el.checkVisibility()).map((el) => el.id), where);
    if (on === 'tablet') {
      same(await shown('#mx-strips .strip:first-child'), KNOBS.map((key) => `mx-0-${key}`), 'the controls in a strip');
      // With Reverb at 0 the finger's area around its thumb reaches the corner of Mute.
      const corner = await page.evaluate(() => {
        const mute = document.getElementById('mx-0-mute').getBoundingClientRect();
        return document.elementFromPoint(mute.x + 8, mute.y + 2).id;
      });
      same(corner, 'mx-0-mute', 'the upper left corner of Mute');
      await sizeTo(1024, 768);
    }
    same(await shown('#mx-session'), ['mx-seek'], 'the sliders beside the faders before a tap on a name');
    await tap(page, '#mx-1-open');
    same(await shown('#mx-panel'), KNOBS.map((key) => `mx-1-${key}`), 'the panel of the second track');
    same(await innerAttr(page, '#mx-1-open', 'aria-expanded'), 'true', 'aria-expanded of the open name');
    same(await page.textContent('#mx-panel h2'), NAMES[1], 'the name of the panel');
    const help = await page.evaluate(() => [...document.querySelectorAll('#mx-panel wa-slider')].map((el) => el.shadowRoot.querySelector('[part~="hint"]').getBoundingClientRect().height));
    check(help.every((h) => h > 10), `the help text under the controls: ${help}`);
    const top = await page.evaluate(() => document.getElementById('mx-panel').getBoundingClientRect().top / innerHeight);
    check(top > 0 && top < 0.6, `the panel starts at ${Math.round(top * 100)} % of the window`);
    for (const key of KNOBS) {
      const before = await value(`1-${key}`);
      await drag(page, thumb(`1-${key}`), { dx: key === 'pan' ? -30 : 30 });
      check((await value(`1-${key}`)) !== before, `a drag on ${key} changed nothing`);
    }
    same(await outside(['start', 'stop', 'seek']), [], 'out of view at the last control');
    // Back up with the keyboard: no slider stops under the toolbar.
    await page.locator('#mx-1-reverb').evaluate((el) => el.focus());
    const under = [];
    for (let i = 0; i < KNOBS.length - 1; i++) {
      await page.keyboard.press('Shift+Tab');
      await page.waitForTimeout(50);
      const [id, room] = await page.evaluate(() => {
        const el = document.activeElement;
        return [el.id, Math.round(el.getBoundingClientRect().top - document.getElementById('mx-toolbar').getBoundingClientRect().bottom)];
      });
      if (room < 0) under.push([id, room]);
    }
    const focused = () => page.evaluate(() => document.activeElement.id);
    same([under, await focused()], [[], 'mx-1-gate'], 'sliders under the toolbar, and the last one');
    if (on === 'tablet') {
      await sizeTo(...SIZES.tablet[0]);
      same(await focused(), 'mx-1-gate', 'the focus after a turn to the whole desk');
      await sizeTo(1024, 768);
      same(await focused(), 'mx-1-open', 'the focus after a turn to the compact desk');
    }
    // A press with a key goes on in the panel.
    await page.press('#mx-2-open', 'Enter');
    same(await focused(), 'mx-panel-name', 'the focus after a name was pressed with a key');
    await tap(page, '#mx-0-open');
    same([await shown('#mx-panel'), await innerAttr(page, '#mx-1-open', 'aria-expanded')], [KNOBS.map((key) => `mx-0-${key}`), 'false'], 'another name');
    await tap(page, '#mx-master-open');
    same(await shown('#mx-panel'), ['decay', 'time', 'feedback'].map((key) => `mx-master-${key}`), 'the panel of Master');
    await tap(page, '#mx-master-open');
    check(await page.locator('#mx-panel').isHidden(), 'a second tap left the panel open');
    // What was set outlives a new desk.
    const low = await value('1-fader');
    await sizeTo(...(on === 'tablet' ? SIZES.tablet[0] : [844, 390]));
    same(await value('1-fader'), low, 'the fader after a rotation');
    if (on === 'phone') await sizeTo(...SIZES.phone[0]);
  });

  /** The state that a reload must bring back. */
  const desk = () => page.evaluate(() => {
    const pressed = (id) => document.getElementById(id).shadowRoot.querySelector('button').getAttribute('aria-pressed');
    return {
      strips: [...document.querySelectorAll('#mx-strips .strip')].map((card, i) => ({
        name: card.querySelector('h2').textContent.trim(), fader: document.getElementById(`mx-${i}-fader`).value,
        mute: pressed(`mx-${i}-mute`), solo: pressed(`mx-${i}-solo`),
      })),
      master: document.getElementById('mx-master-fader').value, seek: document.getElementById('mx-seek').value, clock: document.getElementById('mx-clock').textContent,
    };
  });

  await step('the last mix after a reload', async () => {
    await open();
    await load();
    await drag(page, thumb('2-fader'), { dy: 40 });
    await drag(page, thumb('master-fader'), { dy: 25 });
    await tap(page, '#mx-3-mute');
    await tap(page, '#mx-0-solo');
    await tap(page, '#mx-2-solo');
    await tap(page, '#mx-seek [part~="track"]', { fx: 0.4 });
    await page.waitForTimeout(700);
    const before = await desk();
    const saved = () => page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const names = [];
      for await (const name of root.keys()) if (name.startsWith('mixer-')) names.push(name);
      return { names: names.sort(), entry: JSON.parse(localStorage.getItem('equalization.mix')) };
    });
    const { names, entry } = await saved();
    same(names, [entry.name.replace('.pcm', '.json'), entry.name], 'the files');
    same(before.strips.map((s) => [s.name, s.mute, s.solo]), NAMES.map((name, i) => [name, String(i === 3), String(i === 0 || i === 2)]), 'the desk before the reload');

    // Another tab is offered it, cannot take it from this one, and loads a session of its own beside it.
    const other = await context.newPage();
    await open(other);
    await other.waitForSelector('#mx-reopen', { state: 'visible', timeout: 5000 });
    await tap(other, '#mx-reopen');
    await other.waitForSelector('#mx-empty wa-callout', { timeout: 8000 });
    check(/open in another tab/.test(await other.textContent('#mx-empty wa-callout')), `a second tab says ${await other.textContent('#mx-empty wa-callout')}`);
    await load(SONG.slice(0, 1), other);
    await other.close();
    const beside = (await saved()).names;
    check(names.every((name) => beside.includes(name)), `after a second tab the files are ${beside}`);

    // The tab that was left last has the last mix.
    await page.bringToFront();
    await page.evaluate(() => { window.__fakes.hide(); window.__fakes.show(); });
    await open();
    await page.waitForSelector('#mx-reopen', { state: 'visible', timeout: 5000 });
    same(await page.textContent('#mx-last-title'), `${NAMES.length} tracks`, 'the title beside the button');
    same((await saved()).names, names, 'the files after a reload');
    const t0 = Date.now();
    await tap(page, '#mx-reopen');
    await ready();
    metrics.reopenMs = Date.now() - t0;
    await page.waitForTimeout(300);
    same(await desk(), before, 'the desk after the reload');
    same(await notices(), [], 'messages after the reload');
    const from = await clock();
    await tap(page, '#mx-start');
    await playing();
    await moves(from);
    const levels = await page.evaluate(() => [0, 1, 2].map((i) => document.getElementById(`mx-${i}-meter`).value));
    check(levels[0] > -60 && levels[1] === -60 && levels[2] > -60, `the meters of a reopened mix: ${levels}`);
    // The system can end the tab while it plays.
    await page.waitForFunction((was) => JSON.parse(localStorage.getItem('equalization.mix')).desk.place > was + 1, before.seek, { timeout: 8000 })
      .catch(() => check(false, `the place was not saved while it played from ${before.seek} s`));
    await tap(page, '#mx-stop');
    await stopped();

    // New files take its place.
    await page.setInputFiles('#mx-reload input[type=file]', SONG.slice(0, 2));
    await page.waitForFunction(() => document.querySelectorAll('#mx-strips .strip').length === 2 && !document.getElementById('mx-start').disabled, null, { timeout: 20000 });
    await page.waitForFunction((was) => JSON.parse(localStorage.getItem('equalization.mix')).name !== was, entry.name, { timeout: 5000 });
    const next = await saved();
    same(next.names, [next.entry.name.replace('.pcm', '.json'), next.entry.name], 'the files after a new load');

    // Nothing else frees the space of the last mix.
    await open();
    await page.waitForSelector('#mx-forget', { state: 'visible', timeout: 5000 });
    await tap(page, '#mx-forget');
    await page.waitForTimeout(500);
    same(await saved(), { names: [], entry: null }, 'the files after "Remove"');
    same(await page.evaluate(() => [document.getElementById('mx-last').hidden, document.activeElement.id]), [true, 'mx-load'], 'the offer and the focus after "Remove"');
  });

  await step('a call, and the Play button of the system', async () => {
    await open();
    await load();
    await tap(page, '#mx-start');
    await playing();
    await moves('0:00 / 0:30');
    await page.evaluate(() => window.__fakes.setAudioState('interrupted'));
    await stopped(1000);
    const place = await clock();
    check(place !== '0:00 / 0:30' && (await notices()).some((n) => /paused the sound/.test(n)), `after a call: ${place}, ${JSON.stringify(await notices())}`);
    const t0 = Date.now();
    await tap(page, '#mx-start');
    await stopped(6000);
    metrics.startInCallMs = Date.now() - t0;
    const said = await notices();
    check(said.length === 1 && /did not start/.test(said[0]), `Start during a call: ${JSON.stringify(said)}`);
    await page.evaluate(() => window.__fakes.setAudioState('running'));
    await page.waitForTimeout(1200);
    same([await clock(), await page.evaluate(() => document.getElementById('mx-stop').disabled)], [place, true], 'after the call nothing plays by itself');
    await tap(page, '#mx-start');
    await playing();
    await moves(place);
    same(await notices(), [], 'messages while it plays again');

    await page.evaluate(() => window.__fakes.setAudioState('suspended'));
    await stopped(1000);
    // A context that starts within a second of a touch was started by the touch.
    await page.waitForTimeout(1200);
    await page.evaluate(() => window.__fakes.setAudioState('running'));
    await playing();
    await page.evaluate(() => window.__fakes.setAudioState('suspended'));
    await stopped(1000);
    await selectTab(page, 'signal-chain');
    await page.waitForTimeout(1200);
    await page.evaluate(() => window.__fakes.setAudioState('running'));
    await page.waitForTimeout(500);
    check(await page.evaluate(() => document.getElementById('mx-stop').disabled), 'the system started the mix on another tab');
    await selectTab(page, 'mixer');
  });

  /** The messages that are cut off or covered. */
  const hidden = () => page.evaluate(() => [...document.querySelectorAll('#mx-notices wa-callout')].filter((c) => {
    const { x, width, top, bottom } = c.getBoundingClientRect();
    return ![top + 4, bottom - 4].every((y) => c.contains(document.elementFromPoint(x + width / 2, y)));
  }).map((c) => c.textContent.trim()));

  await step('large text', async () => {
    if (on === 'tablet') return;
    await need();
    // A phone of 390 px at 150 and 200 %.
    for (const [width, height] of [[260, 442], [195, 332]]) {
      await sizeTo(width, height);
      const r = await page.evaluate(() => {
        const box = (id) => document.getElementById(id).getBoundingClientRect();
        const clock = document.getElementById('mx-clock');
        return { seek: Math.round(box('mx-seek').width), lines: Math.round(clock.getBoundingClientRect().height / parseFloat(getComputedStyle(clock).lineHeight)), buttons: ['mx-start', 'mx-stop', 'mx-reload', 'mx-resplit'].every((id) => box(id).bottom <= box('mx-position').top + 1) };
      });
      check(r.seek > width / 2 && r.lines === 1 && r.buttons, `the position at ${width} px: ${JSON.stringify(r)}`);
    }
    await sizeTo(...SIZES.phone[0]);
  });

  await step('messages in view', async () => {
    await open();
    await load();
    for (const [width, height, panel, status] of on === 'tablet' ? [[768, 1024], [1024, 768, true]] : [[844, 340], [844, 340, true], [390, 664, true, true]]) {
      const at = `${width}x${height}${panel ? ' with a panel' : ''}${status ? ' and the status' : ''}`;
      await sizeTo(width, height);
      await page.evaluate((s) => { document.getElementById('mx-unpack').hidden = !s; }, status);
      await tap(page, '#mx-start');
      await playing();
      if (panel) await tap(page, '#mx-0-open');
      else await page.evaluate(() => document.getElementById('mx-0-fader').scrollIntoView({ block: 'start' }));
      await page.waitForTimeout(300);
      await page.evaluate(() => window.__fakes.setAudioState('interrupted'));
      await stopped(1000);
      await page.waitForTimeout(300);
      same([(await notices()).length, await hidden()], [1, []], `${at}: out of view after a call`);
      await page.evaluate(() => window.__fakes.setAudioState('running'));
      if (panel) await page.evaluate(() => document.getElementById('mx-panel').scrollIntoView());
      await page.setInputFiles('#mx-reload input[type=file]', NOTES);
      await page.waitForTimeout(300);
      same([(await notices()).length, (await hidden()).filter((text) => /notes/.test(text))], [2, []], `${at}: out of view after a refused file`);
      if (panel) await tap(page, '#mx-0-open');
      await page.evaluate(() => document.querySelectorAll('#mx-notices wa-callout').forEach((c) => c.remove()));
    }
    await sizeTo(...SIZES[on][0]);
  });

  await step('a full disk, and audio that is gone', async () => {
    // The worker's disk takes `writes` pieces, and gives nothing back after a word on the channel.
    let writes;
    const faults = (left) => {
      const { write, read } = FileSystemSyncAccessHandle.prototype;
      let gone = false;
      new BroadcastChannel('mixer-disk').onmessage = () => { gone = true; };
      FileSystemSyncAccessHandle.prototype.write = function (...args) {
        if (!left--) throw new DOMException('full', 'QuotaExceededError');
        return write.apply(this, args);
      };
      FileSystemSyncAccessHandle.prototype.read = function (...args) {
        if (gone) throw new DOMException('gone', 'InvalidStateError');
        return read.apply(this, args);
      };
    };
    await page.route('**/mixer-worker.js', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: `(${faults})(${writes});\n${await response.text()}` });
    });
    try {
      writes = 12;
      await open();
      await load();
      await page.waitForSelector('#mx-notices wa-callout', { timeout: 5000 });
      check(/ran out of storage space/.test((await notices()).join()), `a full disk: ${JSON.stringify(await notices())}`);
      await tap(page, '#mx-start');
      await playing();
      await moves('0:00 / 0:30');
      await tap(page, '#mx-stop');
      await stopped();

      writes = 1000;
      await open();
      await load();
      await tap(page, '#mx-start');
      await playing();
      await page.evaluate(() => new BroadcastChannel('mixer-disk').postMessage('gone'));
      await page.waitForSelector('#mx-notices wa-callout', { timeout: 5000 });
      await page.waitForTimeout(300);
      same([await notices(), await hidden()], [['The mixer lost its audio. Load the session again.'], []], 'messages, and those out of view, after the audio is gone');
      same(await page.evaluate(() => ['mx-start', 'mx-stop'].map((id) => document.getElementById(id).disabled)), [true, true], 'Start and Stop are off');
    } finally {
      await page.unroute('**/mixer-worker.js');
    }
  });

  await step('an import beside it', async () => {
    await open();
    // As js/import does it: the lock for one segment at a time, and no new segment while something plays.
    await page.evaluate(async () => {
      const { withHeavyLock, onPlaying } = await import('/shared/heavy-lock.js');
      const job = { segments: 0, playing: [], asked: false, hold: null };
      window.__job = job;
      onPlaying((list) => { job.playing = list; });
      const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
      (async () => {
        for (;;) {
          while (job.playing.length) await wait(50);
          await withHeavyLock('import', async () => { await job.hold; await wait(200); }, { onAsked: () => { job.asked = true; } });
          job.segments++;
          await wait(20);
        }
      })();
      job.hold = new Promise((r) => { job.release = r; });
    });
    await page.waitForTimeout(400);
    await page.setInputFiles('#mx-load input[type=file]', SONG);
    await page.waitForFunction(() => document.getElementById('mx-status').textContent === 'Waiting for the import to pause', null, { timeout: 5000 });
    await page.waitForTimeout(500);
    check(await page.evaluate(() => window.__job.asked && document.getElementById('mx-start').disabled && !document.getElementById('mx-unpack').hidden),
      'the session did not wait for the import');
    same(await page.textContent('#announcer'), 'Waiting for the import to pause', 'the announcement');
    await page.evaluate(() => { window.__job.release(); window.__job.hold = null; });
    await ready();
    await tap(page, '#mx-start');
    await playing();
    const [from, held] = await page.evaluate(() => [window.__job.segments, window.__job.playing]);
    check(held.length === 1 && held[0].who === 'mixer' && held[0].bytes > 5 * 4 * 3 * 44100, `who plays: ${JSON.stringify(held)}`);
    await page.waitForTimeout(1500);
    const during = (await page.evaluate(() => window.__job.segments)) - from;
    check(during <= 1, `the import did ${during} segments while the mix played`);
    await tap(page, '#mx-stop');
    await page.waitForTimeout(1000);
    const after = (await page.evaluate(() => window.__job.segments)) - from - during;
    metrics.segments = { during, after };
    check(after >= 2, `the import did ${after} segments in the second after the stop`);
  });

  if (on === 'phone') {
    await step('the media controls of Android', async () => {
      const android = await launch({ device: 'phone', fakes: 'android', contextOptions: { baseURL } });
      const p = android.pages()[0] ?? await android.newPage();
      // The silent element beside the sound (shared/audio-session.js).
      await p.addInitScript(() => {
        const Real = Audio;
        window.Audio = function (src) { return window.__anchor = new Real(src); };
      });
      await open(p);
      await load(SONG.slice(0, 1), p);
      const media = () => p.evaluate(() => [navigator.mediaSession.metadata?.title ?? null, navigator.mediaSession.playbackState]);
      same(await media(), [null, 'none'], 'the media controls before the start');
      await tap(p, '#mx-start');
      await playing(p);
      same(await media(), ['Bass', 'playing'], 'the media controls while it plays');
      await tap(p, '#mx-stop');
      same(await media(), ['Bass', 'paused'], 'the media controls after the stop');

      // For a call Android pauses the element, not the context, and does so again when it is started during the call.
      const said = async (what) => {
        await p.waitForFunction(() => document.getElementById('mx-stop').disabled && !document.getElementById('mx-start').disabled, null, { timeout: 5000 });
        same(await p.evaluate(() => [...document.querySelectorAll('#mx-notices wa-callout[variant="warning"]')].map((c) => /paused the sound/.test(c.textContent))), [true], what);
      };
      await tap(p, '#mx-start');
      await playing(p);
      await p.evaluate(() => {
        window.__anchor.addEventListener('play', () => setTimeout(() => window.__anchor.pause(), 50));
        window.__anchor.pause();
      });
      await said('the message after a call');
      await tap(p, '#mx-start');
      await p.waitForTimeout(500);
      await said('the message after Start during the call');
    });
  }

  return { ok: failures.length === 0, failures, metrics };
};
