// The Signal Chain with a finger (AGENTS.md, "Signal Chain"): node tools/run-browser-tests.mjs touch-chain
//
//  - A chain of seven effects is built, moved, set and emptied, on a phone also at 320 px, and the page never goes
//    sideways. A reload brings it back; stored nonsense is clamped.
//  - The player stays at the top. A refused or unreadable file says so.
//  - The screen stays on from play to pause. The context sleeps after a pause, and a call pauses the player.
//  - Mute silences the source at once.
//  - Where a seek leaves WebKit playing at the old place, the player loads its file again for it. Chromium has no such
//    fault, so a wrapped analyser reports it.

import { inViewport, noPageScroll, noSidewaysScroll, pointOf, drag, swipe, tap } from '../touch.mjs';
import { wantStep } from '../wa.mjs';

export const device = ['phone', 'tablet'];
export const fakes = 'android';
export const timeout = 240;

const SEVEN = ['Equalization', 'Compressor', 'Delay', 'Reverb', 'Distortion', 'Noise Gate', 'Stereo Panner'];
const KEY = 'equalization.chain';

/** A tone as an 8-bit mono WAV of 8 kHz. */
const toneWav = (seconds) => {
  const frames = 8000 * seconds;
  const wav = Buffer.alloc(44 + frames);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + frames, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34); wav.write('data', 36); wav.writeUInt32LE(frames, 40);
  for (let i = 0; i < frames; i++) wav[44 + i] = 128 + Math.round(20 * Math.sin(i / 3));
  return wav;
};

export default async ({ page, baseURL, log }) => {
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

  const open = async (stored) => {
    await page.goto(new URL('robots.txt', baseURL).href);
    await page.evaluate(([key, text]) => { if (text !== undefined) localStorage.setItem(key, text); }, [KEY, stored]);
    await page.goto(new URL('#signal-chain', baseURL).href);
    // The kit shows the page after 2 s, whether or not its components are there.
    await page.waitForFunction(() => customElements.get('wa-slider') && document.getElementById('tabs').active === 'signal-chain'
      && !document.querySelector('#chain :not(:defined)') && !document.documentElement.classList.contains('wa-cloak'), null, { timeout: 30000 });
  };
  const titles = () => page.$$eval('#effects-container h2', (all) => all.map((h) => h.textContent.trim()));
  const add = async (name) => {
    const n = (await titles()).length;
    await tap(page, '#add-dropdown > wa-button');
    await page.waitForFunction(() => document.getElementById('add-dropdown').open);
    await tap(page, `#add-dropdown wa-dropdown-item:has-text("${name}")`);
    await page.waitForFunction((count) => document.querySelectorAll('#effects-container h2').length === count, n + 1);
  };
  const action = (name, title) => `#effects-container wa-card:has(h2:text-is("${title}")) wa-button[data-action="${name}"]`;
  const slider = (title, label) => `#effects-container wa-card:has(h2:text-is("${title}")) wa-slider[label="${label}"]`;
  const value = (target) => page.$eval(target, (s) => s.value);
  const pick = (name, buffer, mimeType = 'audio/wav') => page.setInputFiles('.source-file-input input[type=file]', { name, mimeType, buffer });
  const player = (fn, arg) => page.$eval('.source-player', fn, arg);
  const message = () => page.evaluate(() => document.querySelector('#chain wa-callout')?.textContent.trim() ?? null);

  await step('seven effects', async () => {
    await open('');
    const wide = page.viewportSize().width > 500;
    for (const name of SEVEN) await add(name);
    same(await titles(), SEVEN, 'the chain');
    for (const width of wide ? [1024] : [390, 320]) {
      if (!wide) await page.setViewportSize({ width, height: 844 });
      check(await noSidewaysScroll(page), `the page is wider than ${width} px`);
      const r = await page.evaluate(() => [...document.querySelectorAll('#effects-container wa-card')].map((card) => {
        const box = card.getBoundingClientRect();
        const inside = [...card.querySelectorAll('h2, wa-button, wa-slider:not([orientation]), p')].every((e) => {
          const b = e.getBoundingClientRect();
          return b.width > 0 && b.left >= box.left - 1 && b.right <= box.right + 1;
        });
        const targets = [...card.querySelectorAll('wa-button')].map((e) => e.getBoundingClientRect());
        return { title: card.querySelector('h2').textContent.trim(), inside, smallest: Math.min(...targets.flatMap((b) => [b.width, b.height])) };
      }));
      for (const card of r) check(card.inside && card.smallest >= 43.5, `at ${width} px: ${JSON.stringify(card)}`);
      metrics[`smallestButton${width}`] = Math.min(...r.map((card) => card.smallest));

      await tap(page, action('move-up', 'Stereo Panner'));
      same((await titles()).slice(-2), ['Stereo Panner', 'Noise Gate'], `Panner moved up at ${width} px`);
      check(await inViewport(page, action('move-up', 'Stereo Panner')), `the moved card left the window at ${width} px`);
      await tap(page, action('move-down', 'Stereo Panner'));
      same(await titles(), SEVEN, `Panner moved back at ${width} px`);

      // Every control answers a finger: an EQ band in its own row, and the first slider of each other card.
      const band = slider('Equalization', '16 kHz');
      const from = await value(band);
      await drag(page, `${band} [part~="thumb"]`, { dy: from > 0 ? 40 : -40 });
      check(await value(band) !== from, `the 16 kHz band did not move at ${width} px`);
      check((await page.textContent('.eq-help')).startsWith('16 kHz: Air'), 'the line below the bands does not name the touched one');
      for (const [title, label] of [['Compressor', 'Threshold'], ['Delay', 'Time'], ['Reverb', 'Decay'], ['Distortion', 'Drive'], ['Noise Gate', 'Threshold'], ['Stereo Panner', 'Pan']]) {
        const target = slider(title, label);
        const was = await value(target);
        const { min, max } = await page.$eval(target, (s) => ({ min: s.min, max: s.max }));
        await drag(page, `${target} [part~="thumb"]`, { dx: was > (min + max) / 2 ? -40 : 40 });
        const now = await page.$eval(target, (s) => ({ value: s.value, shown: s.querySelector('[slot="label"] > span').textContent, formatted: s.valueFormatter(s.value) }));
        check(now.value !== was && now.shown === now.formatted, `${title} ${label} at ${width} px: ${was} to ${JSON.stringify(now)}`);
      }
      check(await noSidewaysScroll(page), `the page is wider than ${width} px after the changes`);
    }
    if (!wide) await page.setViewportSize({ width: 390, height: 844 });
    metrics.scrollers = await page.$$eval('#chain wa-scroller', (all) => all.length);
  });

  await step('steps for a finger', async () => {
    const delay = await page.$eval(slider('Delay', 'Time'), (s) => ({ min: s.min, step: s.step, value: s.value }));
    check(delay.min === 10 && delay.step === 10 && delay.value % 10 === 0, `Delay time: ${JSON.stringify(delay)}`);
    // The reverb is made once, when the finger lifts.
    await pick('tone.wav', toneWav(20));
    await page.evaluate(() => {
      window.__made = 0;
      const { set, get } = Object.getOwnPropertyDescriptor(ConvolverNode.prototype, 'buffer');
      Object.defineProperty(ConvolverNode.prototype, 'buffer', { get, set(b) { window.__made++; set.call(this, b); }, configurable: true });
    });
    let during;
    await drag(page, `${slider('Reverb', 'Decay')} [part~="thumb"]`, { dx: 60, held: async () => { during = await page.evaluate(() => window.__made); } });
    same([during, await page.evaluate(() => window.__made)], [0, 1], 'reverbs made during and after a drag');
  });

  await step('a reload brings the chain back', async () => {
    await tap(page, action('delete', 'Distortion'));
    await tap(page, action('move-down', 'Equalization'));
    const read = () => page.evaluate(() => [
      [...document.querySelectorAll('#effects-container h2')].map((h) => h.textContent.trim()),
      [...document.querySelectorAll('#chain wa-slider')].map((s) => `${s.label} ${s.value}`),
    ]);
    const volume = '#chain > wa-card:last-of-type wa-slider';
    await drag(page, `${volume} [part~="thumb"]`, { dx: -80 });
    const before = await read();
    check(before[0].length === 6 && before[0][1] === 'Equalization' && await value(volume) < 100, `before the reload: ${JSON.stringify(before[0])}`);
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll('#effects-container wa-slider').length && customElements.get('wa-slider'));
    same(await read(), before, 'after the reload');
    same(await page.$eval('.source-file-input', (el) => el.hint), 'Your effects are still here. Choose the song again.', 'the hint of the file picker');
    await pick('tone.wav', toneWav(20));
    check(!await page.$eval('.source-file-input', (el) => el.hint), 'the hint stays once a song is there');

    await open(JSON.stringify({ v: 1, chain: [{ type: 'reverb', params: { decay: 1e9, mix: 'loud' } }, { type: 'vocoder', params: {} }], outputVolume: -5 }));
    same([await titles(), await value(slider('Reverb', 'Decay')), await value(volume)], [['Reverb'], 5, 0], 'stored nonsense');
  });

  await step('source', async () => {
    await open('');
    await pick('notes.pdf', Buffer.from('%PDF'), 'application/pdf');
    await page.waitForSelector('#chain wa-callout', { timeout: 5000 });
    same(await message(), 'This is not an audio file.', 'a file of another kind');
    await pick('bad.mp3', Buffer.from('not audio'), 'audio/mpeg');
    await page.waitForFunction(() => /format/.test(document.querySelector('#chain wa-callout')?.textContent ?? ''), null, { timeout: 5000 });
    same(await message(), 'This browser cannot play this file’s format.', 'a broken file');
    await pick('tone.wav', toneWav(20));
    await page.waitForFunction(() => document.querySelector('.source-player').readyState > 0);
    same([await message(), await player((p) => p.hidden)], [null, false], 'a good file');

    for (const name of ['Equalization', 'Compressor', 'Delay']) await add(name);
    await swipe(page, await pointOf(page, `#effects-container wa-card:nth-of-type(2) h2`), { x: 100, y: 150 });
    const r = await page.evaluate(() => {
      const box = document.querySelector('.source-player').getBoundingClientRect();
      return { top: Math.round(box.top), scrolled: scrollY > 100, hit: document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.className };
    });
    same(r, { top: 0, scrolled: true, hit: 'source-player' }, 'the player while the page is scrolled');
    // Nothing that is brought into view hides under it.
    await tap(page, action('move-up', 'Delay'));
    const under = await page.evaluate((target) => {
      const { top } = document.querySelector(target).getBoundingClientRect();
      return top - document.querySelector('.source-player').getBoundingClientRect().bottom;
    }, 'wa-button[data-action="move-up"]:focus');
    check(under >= 0, `the focused button lies ${-under} px under the player`);
  });

  await step('playing', async () => {
    await open('');
    await page.evaluate(() => {
      window.__locks = [];
      const { request } = WakeLock.prototype;
      WakeLock.prototype.request = async function (...a) {
        const lock = await request.apply(this, a);
        window.__locks.push(lock);
        return lock;
      };
      const Real = AudioContext;
      window.AudioContext = class extends Real {
        constructor(...a) { super(...a); window.__ctx = this; }
        createGain() {
          const node = super.createGain();
          window.__source ??= node;
          return node;
        }
      };
    });
    const awake = () => page.evaluate(() => window.__locks.filter((lock) => !lock.released).length);
    const state = () => page.evaluate(() => window.__ctx.state);
    await pick('tone.wav', toneWav(20));
    await page.waitForFunction(() => document.querySelector('.source-player').readyState > 0);
    same(await awake(), 0, 'locks before the first play');
    await player((p) => p.play());
    await page.waitForFunction(() => window.__locks.some((lock) => !lock.released), null, { timeout: 5000 }).catch(() => check(false, 'the screen may go dark while a file plays'));
    same(await state(), 'running', 'the context during play');
    for (const [muted, gain] of [[true, 0], [false, 1]]) {
      await player((p, m) => { p.muted = m; }, muted);
      await page.waitForFunction((g) => window.__source.gain.value === g, gain, { timeout: 5000 }).catch(() => check(false, `muted = ${muted} does not set the gain after the source to ${gain}`));
    }
    await player((p) => p.pause());
    await page.waitForFunction(() => window.__locks.every((lock) => lock.released), null, { timeout: 5000 }).catch(() => check(false, 'a pause keeps the screen on'));
    await page.waitForFunction(() => window.__ctx.state === 'suspended', null, { timeout: 6000 }).catch(() => check(false, 'the context runs on after a pause'));
    await player((p) => p.play());
    await page.waitForFunction(() => window.__ctx.state === 'running', null, { timeout: 5000 }).catch(() => check(false, 'the context does not wake'));

    await page.evaluate(() => window.__fakes.setAudioState('interrupted'));
    await page.waitForFunction(() => document.querySelector('.source-player').paused, null, { timeout: 8000 }).catch(() => check(false, 'the player runs on in silence during a call'));
    same(await message(), 'The device is still using the audio. End the call or the other sound, then press Play.', 'during a call');
    same(await awake(), 0, 'locks during a call');
    await page.evaluate(() => window.__fakes.settleResume());
    await player((p) => p.play());
    await page.waitForFunction(() => window.__ctx.state === 'running' && !document.querySelector('.source-player').paused, null, { timeout: 5000 }).catch(() => check(false, 'the file does not play after the call'));
    same(await message(), null, 'after the call');

    // Another tab stops it.
    await tap(page, '#tabs > wa-tab[panel="mixer"]');
    await page.waitForFunction(() => document.querySelector('.source-player').paused, null, { timeout: 5000 });
    same(await awake(), 0, 'locks on another tab');
  });

  await step('seeking', async () => {
    const seeks = async (fault) => {
      await open('');
      await page.evaluate((loud) => {
        if (loud) AnalyserNode.prototype.getFloatTimeDomainData = (data) => { data.fill(1); };
        window.__events = [];
        const p = document.querySelector('.source-player');
        for (const type of ['play', 'pause', 'seeking', 'seeked']) p.addEventListener(type, () => window.__events.push(type));
      }, fault);
      await pick('tone.wav', toneWav(20));
      await page.waitForFunction(() => document.querySelector('.source-player').readyState > 0);
      await player((p) => p.play());
      await page.waitForTimeout(2800); // the check at the first play takes up to 2.75 s
      await player((p) => { window.__events.length = 0; p.currentTime = 10; });
      await page.waitForTimeout(600);
      return player((p) => [window.__events.splice(0), p.paused, p.currentTime > 10 && p.currentTime < 12]);
    };
    const resumes = async () => {
      await player((p) => { p.pause(); p.currentTime = 4; });
      await page.waitForTimeout(300);
      await player((p) => p.play().catch(() => {})); // the new load ends this promise
      await page.waitForTimeout(600);
      return player((p) => [window.__events, p.paused, p.currentTime > 4 && p.currentTime < 6]);
    };
    same(await seeks(false), [['seeking', 'seeked'], false, true], 'a seek in a browser without the fault');
    same(await resumes(), [['pause', 'seeking', 'seeked', 'play'], false, true], 'a seek during a pause without the fault');
    same(await seeks(true), [['seeking', 'seeking', 'seeked', 'play'], false, true], 'a seek in a browser with the fault');
    same(await resumes(), [['pause', 'seeking', 'seeked', 'play', 'seeking', 'seeked', 'play'], false, true], 'a seek during a pause with the fault');
    // The new load keeps the speed, and a second seek that comes during it counts.
    await player((p) => {
      p.playbackRate = 0.5;
      p.addEventListener('emptied', () => { p.currentTime = 14; }, { once: true });
      p.currentTime = 10;
    });
    await page.waitForTimeout(600);
    same(await player((p) => [p.playbackRate, p.paused, Math.floor(p.currentTime)]), [0.5, false, 14], 'the speed and the place after two quick seeks');
  });

  return { ok: failures.length === 0, failures, metrics };
};
