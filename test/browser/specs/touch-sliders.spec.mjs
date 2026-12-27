// Fingers on the sliders of all three tabs (shared/touch-sliders.js), on a phone page of its own with real touch
// events: node tools/run-browser-tests.mjs touch-sliders
//
//  - A swipe that starts on a slider and goes across it scrolls and changes nothing; so does a swipe up that starts
//    beside an EQ band or a fader and passes over it, and one that sets out along the slider and then turns. Up and
//    down on its thumb is what moves a vertical slider.
//  - Two fingers move two faders. A tap sets the two song positions and no other slider, also when it rolls a little,
//    but not when it stops the page.
//  - A scrub that the browser cancels leaves the position running, and a second finger does not end one; a disabled
//    slider stays still.
//  - A touch on a slider closes an open menu.
//  - The value bubble shows during a drag, the seek bar waits for the finger, no teaching tooltip opens after a touch.
//  - The mouse and the keyboard, on the runner's desktop page: the same events and values as without the guard. A pen
//    there selects no text.
//
// The guard depends on names inside the kit's slider. When a kit update changes one, the guard steps aside (tried here
// on one slider) and the first step fails. No models: one short song is seeded straight into storage.

import { openSession, selectView, wantStep } from '../wa.mjs';
import { drag, inViewport, noPageScroll, noSidewaysScroll, pointOf, swipe, tap, trace, twoFingers } from '../touch.mjs';

export const timeout = 240;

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

const thumb = (slider) => `${slider} [part~="thumb"]`;
const label = (slider) => `${slider} [part~="label"]`;
/** A thumb's swipe up that starts a little to the side, by [dx, dy]. */
const ARC = [[3, -1], [7, -4], [9, -9], [10, -18], [10, -30], [10, -50], [9, -80], [8, -110], [7, -140], [6, -170], [6, -200]];

export default async ({ page: desktop, baseURL, launch, log }) => {
  const failures = [];
  const metrics = {};
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
    return Boolean(cond);
  };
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

  const phone = await launch({ device: 'phone', contextOptions: { baseURL } });
  const page = phone.pages()[0] ?? await phone.newPage();
  const value = (slider) => page.evaluate((s) => document.querySelector(s).value, slider);
  const scrollY = () => page.evaluate(() => Math.round(window.scrollY));

  /** Sends the events of a mouse or a pen; `buttons` is 1 while it presses. */
  const pointer = async (on, pointerType) => {
    const cdp = await on.context().newCDPSession(on);
    return (type, x, y, buttons = 1) => cdp.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: 1, pointerType });
  };

  /** Run a gesture and report the slider's change, its events, and how far the page went. */
  const during = async (slider, gesture) => {
    await page.evaluate((s) => {
      const el = document.querySelector(s);
      window.__log = [];
      window.__stop?.abort();
      window.__stop = new AbortController();
      for (const type of ['slider-drag-start', 'input', 'change', 'slider-drag-end']) {
        el.addEventListener(type, () => window.__log.push(type), { signal: window.__stop.signal });
      }
    }, slider);
    const before = { v: await value(slider), y: await scrollY() };
    await gesture();
    const events = await page.evaluate(() => window.__log);
    return { from: before.v, to: await value(slider), scrolled: (await scrollY()) - before.y, events };
  };
  /** A swipe up of 220 px from a target, a little aslant as thumbs go, moves the page and leaves the slider alone. */
  const scrolls = async (slider, from = thumb(slider), at = {}) => {
    const p = await pointOf(page, from, at);
    const r = await during(slider, () => swipe(page, p, { x: p.x + 50, y: p.y - 220 }));
    check(r.scrolled > 100 && r.to === r.from && !r.events.length, `a swipe up from ${from}: ${JSON.stringify(r)}`);
    return r;
  };

  const openChain = async (on) => {
    await on.goto('about:blank');
    await on.goto(new URL('#signal-chain', baseURL).href);
    await on.waitForFunction(() => customElements.get('wa-slider') && document.getElementById('tabs').active === 'signal-chain'
      && !document.querySelector('#chain :not(:defined)') && !document.documentElement.classList.contains('wa-cloak'), null, { timeout: 30000 });
    for (const name of ['Equalization', 'Compressor', 'Delay']) {
      await on.click('#add-dropdown > wa-button');
      await on.click(`#add-dropdown wa-dropdown-item:has-text("${name}")`);
      await on.waitForFunction(() => !document.getElementById('add-dropdown').open);
    }
    await on.evaluate(() => {
      document.querySelectorAll('#chain wa-slider').forEach((s, i) => { s.dataset.test = i; });
      document.activeElement?.blur();
    });
  };
  /** The first EQ band, and a horizontal slider with help text under it (the compressor's first). */
  const BAND = '#chain wa-slider[data-test="0"]';
  const KNOB = '#chain wa-slider[data-test="9"]';

  /** Four tracks on the compact desk, with the controls of the first in the panel. */
  const loadMix = async () => {
    await page.evaluate(() => { location.hash = '#mixer'; });
    await page.setInputFiles('#mx-load input[type=file]', [220, 330, 440, 550].map((hz) => ({ name: `Tone ${hz}.wav`, mimeType: 'audio/wav', buffer: toneWav(40, hz) })));
    await page.waitForFunction(() => document.getElementById('mx-start').disabled === false && document.getElementById('mx-3-fader')?.withTooltip, null, { timeout: 30000 });
    await tap(page, '#mx-0-open');
    await page.evaluate(() => document.activeElement?.blur());
  };

  /** `short` as a finished song whose sound sits in one stem; returns its id. */
  const seedShort = () => page.evaluate(async () => {
    const S = window.__session;
    const [{ decodeWav }, { encodeS16 }, { writeFile, writeJson }, { MODELS }] = await Promise.all(
      ['/js/dsp/wav.js', '/js/storage/pcm-file.js', '/js/storage/opfs.js', '/js/contracts/models.js'].map((u) => import(u)));
    const analysis = await (await fetch('/_testsongs/short/truth-analysis.json')).json();
    const mixBytes = await (await fetch('/_testsongs/short/mix.wav')).arrayBuffer();
    const { channels } = decodeWav(mixBytes);
    const songs = S.services.songs;
    const songId = analysis.songId;
    const MODEL = 'htdemucs6s';
    const p = songs.paths(songId);
    const silence = channels.map((c) => new Float32Array(c.length));
    await writeFile(p.mix, encodeS16(channels));
    const stems = [];
    for (const name of ['drums', 'bass', 'other', 'vocals', 'guitar', 'piano']) {
      await writeFile(p.stem(MODEL, name), encodeS16(name === 'other' ? channels : silence));
      stems.push({ name, file: `stems/${MODEL}/${name}.s16` });
    }
    await writeJson(p.analysis, analysis);
    await songs.create({
      songId, fileName: 'short.wav', fileSize: mixBytes.byteLength, fileType: 'audio/wav', frames: channels[0].length, title: 'short',
      source: { sampleRate: 44100, channels: 2 },
      separation: { status: 'done', modelId: MODEL, modelSha256: MODELS[MODEL].sha256, backend: 'webgpu', stems, segmentsDone: 1, segments: 1, seconds: 1, rtf: 0.01 },
      analysis: { status: 'done', stageB: 'done' },
    });
    await songs.refreshLibrary?.();
    return songId;
  });
  /** The song at `x` seconds, playing without a count-in; opens it the first time. */
  const playFrom = async (x) => {
    if (!(await page.evaluate(() => window.__session?.services.session.loaded))) {
      await openSession(page, baseURL);
      const id = await seedShort();
      await page.evaluate((songId) => window.__session.services.session.open(songId), id);
      await page.waitForFunction(() => window.__session.services.session.loaded && !window.__session.services.session.busy, null, { timeout: 60000 });
      await page.evaluate(() => {
        const s = window.__session.services.session;
        s.setCountIn({ enabled: false });
        window.__seeks = [];
        const seek = s.seek.bind(s);
        s.seek = (at, o) => { window.__seeks.push(at); return seek(at, o); };
      });
      await selectView(page, 'play');
    }
    await page.evaluate((at) => {
      const s = window.__session.services.session;
      s.stop();
      s.seek(at, { quantize: 'none' });
      return s.play();
    }, x);
    await page.waitForFunction((at) => window.__session.services.session.position()?.state === 'playing'
      && window.__session.services.session.position().x > at, x, { timeout: 10000 });
    await page.evaluate(() => { window.__seeks.length = 0; });
  };
  const playing = () => page.evaluate(() => {
    const s = window.__session.services.session;
    return { x: s.position().x, slider: document.getElementById('position').value, readout: document.getElementById('position-readout').textContent, seeks: [...window.__seeks] };
  });

  // ---- Signal Chain -----------------------------------------------------------------------------------------------
  await step('signal chain: swipes scroll, drags move', async () => {
    await openChain(page);
    const css = await page.evaluate(([band, knob]) => [band, knob].map((s) => getComputedStyle(document.querySelector(s).shadowRoot.querySelector('[part~="slider"]')).touchAction), [BAND, KNOB]);
    check(css.join() === 'pan-x,pan-y', `touch-action of a band and a knob: ${css}`);
    metrics.chain = {
      knob: await scrolls(KNOB), hint: await scrolls(KNOB, `${KNOB} [part~="hint"]`), knobLabel: await scrolls(KNOB, label(KNOB)),
      // The band's name stands under it, so this finger passes over the whole band.
      band: await scrolls(BAND, label(BAND)),
    };

    const rowAt = () => page.evaluate(() => document.querySelector('#chain wa-scroller').shadowRoot.querySelector('[part~="content"]').scrollLeft);
    const row = await rowAt();
    const side = await during(BAND, () => drag(page, thumb(BAND), { dx: -140, dy: 6 }));
    check(side.to === side.from && (await rowAt()) - row > 60, `a swipe sideways from a band: ${JSON.stringify(side)}, row ${row} to ${await rowAt()}`);
    await pointOf(page, thumb(BAND)); // brings it into view before the page's place is noted
    const up = await during(BAND, () => drag(page, thumb(BAND), { dy: -50 }));
    check(up.to === 6 && up.scrolled === 0, `50 px up on a band of 200 px and 24 dB: ${JSON.stringify(up)}`);
    await page.evaluate(() => { document.querySelector('#chain wa-scroller').shadowRoot.querySelector('[part~="content"]').scrollLeft = 0; });
    const turned = await during(BAND, () => trace(page, thumb(BAND), ARC.map(([x, y]) => [y, x])));
    check(turned.to === 6 && turned.events[0] === 'slider-drag-start' && !turned.events.includes('change') && (await rowAt()) > 60, `a swipe sideways that starts along a band: ${JSON.stringify(turned)}, row at ${await rowAt()}`);

    await pointOf(page, thumb(KNOB));
    const along = await during(KNOB, () => drag(page, thumb(KNOB), { dx: -60 }));
    check(along.to < along.from && along.scrolled === 0, `a drag along a knob: ${JSON.stringify(along)}`);
    check(along.events[0] === 'slider-drag-start' && along.events.slice(-2).join() === 'change,slider-drag-end'
      && along.events.slice(1, -2).every((t) => t === 'input'), `the events of a drag: ${along.events}`);
    metrics.chain.turned = turned;
    metrics.chain.up = up;
    metrics.chain.along = along;
    const still = await noPageScroll(page, () => tap(page, `${KNOB} [part~="track"]`, { fx: 0.2 }));
    check(still && (await value(KNOB)) === along.to, `a tap on a knob's track set it to ${await value(KNOB)}`);
    check(await noSidewaysScroll(page), 'the touch areas make the page wider than the window');
  });

  await step('signal chain: an open menu closes, a renamed node leaves the slider to the kit', async () => {
    if (!(await page.evaluate((s) => document.querySelector(s), KNOB))) await openChain(page);
    for (const by of ['tap', 'drag']) {
      await tap(page, '#add-dropdown > wa-button');
      await page.waitForFunction(() => document.getElementById('add-dropdown').open);
      await page.waitForTimeout(300); // the menu's animation
      const at = await page.evaluate(() => {
        for (const s of document.querySelectorAll('#chain wa-slider')) {
          const r = s.shadowRoot.querySelector('[part~="thumb"]').getBoundingClientRect();
          const [x, y] = [r.x + r.width / 2, r.y + r.height / 2];
          if (document.elementFromPoint(x, y) === s) return { x, y };
        }
        return null;
      });
      await (by === 'tap' ? tap(page, at) : drag(page, at, { dx: 30 }));
      await page.waitForTimeout(300);
      check(!(await page.evaluate(() => document.getElementById('add-dropdown').open)), `a ${by} on a slider at ${JSON.stringify(at)} left the menu open`);
    }

    const warnings = [];
    const hear = (m) => { if (m.type() === 'warning') warnings.push(m.text()); };
    page.on('console', hear);
    const rename = (from, to) => page.evaluate(([s, a, b]) => { document.querySelector(s).shadowRoot.getElementById(a).id = b; }, [KNOB, from, to]);
    await rename('hint', 'help');
    const alone = await during(KNOB, () => tap(page, `${KNOB} [part~="track"]`, { fx: 0.8 }));
    await rename('help', 'hint');
    page.off('console', hear);
    metrics.chain = { ...metrics.chain, alone };
    check(alone.to !== alone.from && !alone.events.includes('slider-drag-start') && warnings.filter((w) => w.includes('touch-sliders.js')).length === 1,
      `a tap on a slider without its hint: ${JSON.stringify(alone)}, warnings ${JSON.stringify(warnings)}`);
  });

  // ---- Mixer ------------------------------------------------------------------------------------------------------
  await step('mixer: swipes scroll, two fingers move two faders', async () => {
    await loadMix();
    metrics.mixer = { low: await scrolls('#mx-0-low'), fader: await scrolls('#mx-0-fader', '#mx-0-mute') };
    const strips = () => page.evaluate(() => {
      let el = document.getElementById('mx-0-fader');
      for (; el; el = el.assignedSlot ?? el.parentNode ?? el.host) if (el.scrollLeft > 0) return el.scrollLeft;
      return 0;
    });
    const side = await during('#mx-0-fader', () => drag(page, thumb('#mx-0-fader'), { dx: -120, dy: 6 }));
    check(side.to === 0 && (await strips()) > 50, `a swipe sideways from a fader: ${JSON.stringify(side)}, strips at ${await strips()}`);

    const tapped = await during('#mx-0-fader', () => tap(page, '#mx-0-fader [part~="track"]', { fy: 0.8 }));
    check(tapped.to === 0 && !tapped.events.length, `a tap on a fader: ${JSON.stringify(tapped)}`);

    const still = await noPageScroll(page, async () => {
      await pointOf(page, thumb('#mx-0-fader'));
      await twoFingers(page, { target: thumb('#mx-0-fader'), dy: 28 }, { target: thumb('#mx-1-fader'), dy: 56 });
    });
    const faders = [await value('#mx-0-fader'), await value('#mx-1-fader')];
    metrics.mixer.faders = faders;
    // 256 px are 66 dB.
    check(faders.join() === '-7,-14.5' && still, `two fingers, 28 and 56 px down: ${faders}, the page ${still ? 'stood still' : 'moved'}`);

    const areas = await page.evaluate(() => {
      const meets = (el, x, y) => {
        const at = el.shadowRoot.elementFromPoint(x, y);
        return document.elementFromPoint(x, y) === el && at?.getAttribute('part')?.includes('thumb');
      };
      const reach = (id) => {
        const el = document.getElementById(id);
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const r = el.shadowRoot.querySelector('[part~="thumb"]').getBoundingClientRect();
        const [x, y] = [r.x + r.width / 2, r.y + r.height / 2];
        let [w, h] = [0, 0];
        while (meets(el, x - w, y) && w < 60) w++;
        while (meets(el, x, y - h) && h < 60) h++;
        return { thumb: Math.round(r.width), left: w, up: h };
      };
      return { low: reach('mx-0-low'), fader: reach('mx-0-fader') };
    });
    metrics.mixer.areas = areas;
    check(areas.low.left >= 18 && areas.fader.left >= 18 && areas.fader.up >= 18, `where a finger meets a thumb: ${JSON.stringify(areas)}`);
  });

  await step('mixer: bubble, seek bar under the finger, no tooltips after a touch', async () => {
    if (!(await page.evaluate(() => document.getElementById('mx-0-fader')))) await loadMix();
    const bubble = (id) => page.evaluate((i) => document.getElementById(i).shadowRoot.querySelector('[part~="tooltip"]').open, id);
    let open = null;
    await drag(page, thumb('#mx-0-mid'), { dx: 20, held: async () => { open = await bubble('mx-0-mid'); } });
    check(open === true && (await bubble('mx-0-mid')) === false, `the value bubble was ${open} during the drag and is ${await bubble('mx-0-mid')} after it`);

    await tap(page, '#mx-1-mute');
    await page.waitForTimeout(400); // the kit opens a tooltip after 150 ms
    const shownTips = () => page.evaluate(() => [...document.querySelectorAll('#mx-root wa-tooltip')]
      .filter((t) => t.open && t.checkVisibility()).map((t) => t.getAttribute('for')));
    check(!(await shownTips()).length, `tooltips after a tap on Mute: ${await shownTips()}`);

    await tap(page, '#mx-start');
    await page.waitForFunction(() => document.getElementById('mx-stop').disabled === false && document.getElementById('mx-start').loading === false, null, { timeout: 10000 });
    const held = [];
    await drag(page, thumb('#mx-seek'), {
      dx: 80,
      held: async () => {
        for (let i = 0; i < 5; i++) {
          held.push(await value('#mx-seek'));
          await page.waitForTimeout(500);
        }
      },
    });
    metrics.mixer = { ...metrics.mixer, held };
    check(held[0] > 5 && new Set(held).size === 1, `the seek bar under a finger that rests 2 s: ${held}`);
    await page.waitForTimeout(1600);
    const after = await value('#mx-seek');
    check(after > held[0] && after < held[0] + 5, `1.6 s after the drag to ${held[0]} the seek bar is at ${after}`);
    await tap(page, '#mx-seek [part~="track"]', { fx: 0.8 });
    const tapped = await value('#mx-seek');
    check(Math.abs(tapped - 32) < 0.6, `a tap at 80 % of 40 s: ${tapped}`);
    await page.waitForTimeout(400);
    check(!(await shownTips()).length, `tooltips after a tap on the seek bar: ${await shownTips()}`);
    await tap(page, '#mx-stop');

    // The keyboard still opens them, on a control that a finger has used before.
    await page.evaluate(() => document.activeElement?.blur());
    await page.evaluate(() => document.getElementById('mx-1-mute').focus());
    check(!(await shownTips()).length, `a focus right after a touch opened ${await shownTips()}`);
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    check((await shownTips()).includes('mx-1-mute'), `tooltips after Tab to Mute: ${await shownTips()}`);
  });

  // ---- Play -------------------------------------------------------------------------------------------------------
  await step('play: swipes scroll, a tap on Position seeks', async () => {
    await playFrom(4);
    metrics.play = { tempo: await scrolls('#tempo') };
    // The song goes on under this finger, so the slider must have followed it.
    for (const arc of [[[8, -120]], ARC]) {
      const p = await pointOf(page, thumb('#position'));
      const y = await scrollY();
      await (arc === ARC ? trace(page, p, ARC) : swipe(page, p, { x: p.x + 8, y: p.y - 120 }));
      const swiped = await playing();
      check((await scrollY()) - y > 50 && !swiped.seeks.length && Math.abs(swiped.slider - swiped.x) < 0.3, `a swipe up from Position: ${JSON.stringify(swiped)}, the page went ${(await scrollY()) - y} px`);
    }
    const turned = await during('#tempo', () => trace(page, thumb('#tempo'), ARC));
    metrics.play.turned = turned;
    check(turned.scrolled > 50 && turned.to === 100 && turned.events[0] === 'slider-drag-start' && !turned.events.includes('change')
      && (await page.evaluate(() => window.__session.services.session.engine.tempoPct)) === 100, `a swipe up from Tempo that starts along it: ${JSON.stringify(turned)}`);
    const later = await playing().then(async (a) => { await page.waitForTimeout(500); return (await playing()).slider - a.slider; });
    check(later > 0.3, `half a second after it the slider has moved ${later} s`);

    await playFrom(6);
    const duration = await page.evaluate(() => document.getElementById('position').max);
    await tap(page, '#position [part~="track"]', { fx: 0.8 });
    const tapped = await playing();
    metrics.play.tap = { duration, ...tapped };
    check(tapped.seeks.length === 1 && Math.abs(tapped.seeks[0] - 0.8 * duration) < 0.1, `a tap at 80 % of ${duration} s: ${JSON.stringify(tapped)}`);
    await page.waitForFunction((x) => Math.abs(window.__session.services.session.position().x - x) < 1.5, tapped.seeks[0], { timeout: 5000 });
    check(await inViewport(page, '#position'), 'Position left the window');

    await playFrom(6);
    const width = await page.evaluate(() => document.querySelector('#position').shadowRoot.querySelector('[part~="track"]').getBoundingClientRect().width);
    await trace(page, await pointOf(page, '#position [part~="track"]', { fx: 0.8 }), [[3, 1], [6, 1], [8, 2]]);
    const rolled = await playing();
    metrics.play.rolled = rolled.seeks;
    check(rolled.seeks.length === 1 && Math.abs(rolled.seeks[0] - (0.8 + 8 / width) * duration) < 0.1, `a tap at 80 % that rolls 8 px: ${JSON.stringify(rolled)}`);

    await playFrom(6);
    const place = await pointOf(page, '#position [part~="track"]', { fx: 0.8 });
    // The page moves on until the finger lifts.
    await page.evaluate(async () => {
      let d = 1;
      const timer = setInterval(() => scrollBy(0, d = -d), 10);
      addEventListener('pointerup', () => clearInterval(timer), { once: true, capture: true });
      await new Promise((r) => { setTimeout(r, 100); });
    });
    await tap(page, place);
    check(!(await playing()).seeks.length, `a finger that stops the page sought to ${(await playing()).seeks}`);
    const tempo = await during('#tempo', () => tap(page, '#tempo [part~="track"]', { fx: 0.9 }));
    check(tempo.to === 100 && !tempo.events.length, `a tap on Tempo: ${JSON.stringify(tempo)}`);
  });

  await step('play: a cancelled scrub, a disabled slider', async () => {
    await playFrom(4);
    let held = null;
    await drag(page, thumb('#position'), {
      dx: 120, cancel: true,
      held: async () => {
        const a = await playing();
        // A second finger touches Position and lifts. CDP can lift only all fingers at once, so this one is made up.
        await page.evaluate(() => {
          for (const type of ['pointerdown', 'pointerup']) {
            document.getElementById('position').shadowRoot.querySelector('[part~="track"]').dispatchEvent(new PointerEvent(type, { bubbles: true, composed: true, pointerId: 99, pointerType: 'touch' }));
          }
        });
        await page.waitForTimeout(600);
        held = [a, await playing()];
      },
    });
    check(held[0].slider === held[1].slider && held[0].slider > 10 && !held[1].seeks.length, `the scrubber under the finger: ${JSON.stringify(held)}`);
    await page.waitForTimeout(1000);
    const a = await playing();
    await page.waitForTimeout(500);
    const b = await playing();
    metrics.play = { ...metrics.play, cancelled: [a, b] };
    check(a.seeks.length === 1 && a.seeks[0] === held[1].slider, `the cancelled scrub sought to ${a.seeks}, held at ${held[1].slider}`);
    check(b.slider - a.slider > 0.3 && Math.abs(b.slider - b.x) < 0.3 && a.readout !== b.readout, `the position after a cancelled scrub: ${JSON.stringify([a, b])}`);

    await page.evaluate(() => { const t = document.getElementById('tempo'); t.disabled = true; return t.updateComplete; });
    const off = await during('#tempo', () => drag(page, thumb('#tempo'), { dx: 60 }));
    check(off.to === off.from && !off.events.length, `a drag on a disabled slider: ${JSON.stringify(off)}`);
    await page.evaluate(() => { const t = document.getElementById('tempo'); t.disabled = false; return t.updateComplete; });
    const on = await during('#tempo', () => drag(page, thumb('#tempo'), { dx: -40 }));
    check(on.to < 100 && on.scrolled === 0, `the same slider enabled again: ${JSON.stringify(on)}`);
  });

  await step('play: the timeline follows one finger', async () => {
    await playFrom(4);
    const at = (fx) => pointOf(page, '#timeline', { fx });
    const duration = await page.evaluate(() => document.getElementById('position').max);
    await twoFingers(page, { target: await at(0.3), dx: 60 }, { target: await at(0.9), dx: -30 });
    const width = await page.evaluate(() => document.getElementById('timeline').getBoundingClientRect().width);
    const want = (0.3 + 60 / width) * duration;
    const { seeks } = await playing();
    check(seeks.length === 1 && Math.abs(seeks[0] - want) < 0.3, `two fingers on the timeline: seeks ${seeks}, the first one ended at ${want}`);
    const y = await scrollY();
    const p = await at(0.5);
    await swipe(page, p, { x: p.x + 4, y: p.y - 100 });
    check((await scrollY()) > y && (await playing()).seeks.length === 1, `a swipe up from the timeline: ${JSON.stringify(await playing())}, the page went ${(await scrollY()) - y} px`);

    // A mouse whose release got lost (a context menu takes it) starts again, here to the start of the song.
    await page.evaluate(() => { window.__seeks.length = 0; });
    const m = await at(0.3);
    const mouse = await pointer(page, 'mouse');
    await mouse('mousePressed', m.x, m.y);
    await mouse('mouseMoved', m.x + 60, m.y, 0);
    await mouse('mousePressed', m.x + 60, m.y);
    for (const x of [m.x, 40, 1]) await mouse('mouseMoved', x, m.y);
    await mouse('mouseReleased', 1, m.y, 0);
    check((await playing()).seeks.join() === '0', `a second press of the mouse, dragged past the left edge, sought to ${(await playing()).seeks}`);
    await page.evaluate(() => window.__session.services.session.stop());
  });

  if (await page.evaluate(() => window.__session?.services.session.loaded)) {
    await page.evaluate(async () => {
      const { session, songs } = window.__session.services;
      const id = window.__session.store.get('song').songId;
      await session.close();
      await songs.delete(id);
    });
  }

  // ---- Mouse and keyboard -----------------------------------------------------------------------------------------
  await step('mouse and keyboard as without the guard', async () => {
    const record = async () => {
      await openChain(desktop);
      await desktop.evaluate(() => {
        window.__log = [];
        for (const type of ['input', 'change', 'slider-drag-start']) {
          document.getElementById('chain').addEventListener(type, (e) => window.__log.push(`${e.target.dataset.test} ${type} ${e.target.value}`));
        }
      });
      for (const slider of [KNOB, BAND]) {
        const track = desktop.locator(`${slider} [part~="track"]`);
        await track.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
        const r = await track.boundingBox();
        const at = (f) => (slider === BAND ? [r.x + r.width / 2, r.y + f * r.height] : [r.x + f * r.width, r.y + r.height / 2]);
        await desktop.mouse.click(...at(0.3));
        await desktop.mouse.move(...at(0.3));
        await desktop.mouse.down();
        for (const f of [0.45, 0.6, 0.75]) await desktop.mouse.move(...at(f));
        await desktop.mouse.up();
        for (const key of ['ArrowUp', 'ArrowLeft', 'PageUp', 'Home']) await desktop.keyboard.press(key);
      }
      return desktop.evaluate(() => ({
        log: window.__log,
        touchAction: getComputedStyle(document.querySelector('#chain wa-slider').shadowRoot.querySelector('[part~="slider"]')).touchAction,
      }));
    };
    await desktop.setViewportSize({ width: 1280, height: 800 });
    const guarded = await record();
    await desktop.route('**/shared/touch-sliders.js', (r) => r.fulfill({
      contentType: 'text/javascript', body: 'export const installTouchSliders = () => {}; export const isSliderDragging = (s) => s.matches(":state(dragging)");',
    }));
    const plain = await record();
    await desktop.unroute('**/shared/touch-sliders.js');
    metrics.mouse = guarded;
    check(guarded.log.some((l) => l.startsWith('9 ')) && guarded.log.some((l) => l.startsWith('0 ')), `both sliders moved: ${guarded.log}`);
    check(JSON.stringify(guarded) === JSON.stringify(plain), `with the guard ${JSON.stringify(guarded)}, without it ${JSON.stringify(plain)}`);
    check(guarded.touchAction === 'none', `touch-action with a mouse: ${guarded.touchAction}`);
  });

  await step('a pen on a computer selects no text', async () => {
    await desktop.setViewportSize({ width: 1280, height: 800 });
    await openChain(desktop);
    const pen = await pointer(desktop, 'pen');
    const { x, y } = await pointOf(desktop, `${KNOB} [part~="track"]`);
    const from = await desktop.evaluate((s) => { getSelection().removeAllRanges(); return document.querySelector(s).value; }, KNOB);
    await pen('mousePressed', x, y);
    for (let i = 1; i <= 15; i++) await pen('mouseMoved', x + (200 * i) / 15, y + (190 * i) / 15);
    await pen('mouseReleased', x + 200, y + 190, 0);
    const after = await desktop.evaluate((s) => ({ to: document.querySelector(s).value, selected: String(getSelection()) }), KNOB);
    metrics.pen = { from, ...after };
    check(after.to !== from && !after.selected, `a pen from ${from}: ${JSON.stringify(after)}`);
  });

  return { ok: failures.length === 0, failures, metrics };
};
