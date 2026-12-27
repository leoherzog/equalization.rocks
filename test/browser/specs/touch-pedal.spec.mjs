// touch-pedal spec: cue buttons, keyboard pedals and the Footswitch view on a phone (ARCHITECTURE.md §2.12, §9.1, §11.4),
// with real touch events, a seeded song and the fakes of an iPhone; one step looks like Android.
//
//   node tools/run-browser-tests.mjs touch-pedal

import fs from 'node:fs';
import path from 'node:path';
import { openSession, wantStep } from '../wa.mjs';
import { noSidewaysScroll, pointOf, swipe, tap } from '../touch.mjs';

export const device = 'phone';
export const fakes = 'ios';
export const timeout = 180;

const SHOTS = process.env.S ? path.join(process.env.S, 'shots') : null;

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

  const NEXT = '#cues wa-button[data-cue="next"]';
  const learnButton = (cue) => `#mapping-rows wa-button[data-learn="${cue}"]`;
  /** The cues on the bus since the last look. */
  const cues = async () => {
    await page.waitForTimeout(80);
    return page.evaluate(() => window.__cues.splice(0).map((c) => (c.phase === 'tap' ? c.cue : `${c.cue} ${c.phase}`)));
  };
  const show = async (view) => {
    await page.evaluate((v) => { location.hash = `#session/${v}`; }, view);
    await page.waitForFunction((v) => !document.getElementById(v).hidden && document.activeElement?.id === `${v}-title`, view, { timeout: 10000 });
  };
  const press = async (...codes) => { for (const code of codes) await page.keyboard.press(code, { delay: 60 }); };
  const setupLine = () => page.textContent('#pedal-setup output');
  const learned = (cue) => page.waitForFunction((c) => !window.__session.services.footswitch.learnState
    && document.querySelector(`#fs-bind-${c}`).getAttribute('aria-busy') === null, cue, { timeout: 5000 });

  await openSession(page, baseURL, 'footswitch');
  await page.evaluate(() => {
    window.__cues = [];
    window.__session.bus.addEventListener('cue', (e) => window.__cues.push(e.detail));
  });

  await step('the view on an iPhone', async () => {
    const s = await page.evaluate(() => ({
      first: document.querySelector('#footswitch wa-card:not([hidden])').id,
      buttons: [...document.querySelectorAll('#connect wa-button')].filter((b) => b.checkVisibility()).length,
      sentence: document.querySelector('#connect p[data-missing]').textContent,
      bound: ['again', 'next'].map((cue) => document.getElementById(`fs-bind-${cue}`).textContent),
    }));
    same(s, {
      first: 'pedal-setup', buttons: 0,
      sentence: 'This browser cannot connect MIDI, Bluetooth, HID or USB pedals. Pedals that type keys work.',
      bound: ['PageUp, ←, ↑', 'PageDown, →, ↓'],
    }, 'the view');
    same(await setupLine(), 'Last input: none yet', 'the line at first');
    await press('ArrowRight');
    same(await setupLine(), 'Last input: ArrowRight, Next', 'the line after a key');
    // A pedal that worked before may be silent now: every visit starts anew, with its own 10 s.
    await show('library');
    await show('footswitch');
    same(await setupLine(), 'Last input: none yet', 'the line on the next visit');
    await page.waitForFunction(() => document.querySelector('#pedal-setup output').textContent.startsWith('Nothing'), null, { timeout: 12000 });
    same(await setupLine(), "Nothing arrived. Press the pedal's mode switch and try again. Since iOS 18.4 a pedal that also "
      + 'sends MIDI may send no keys: turn its MIDI off, or choose its keyboard-only mode.', 'the line after 10 s');
    await press('Space');
    same(await setupLine(), 'Last input: Space, Play / pause. Choose Learn beside a cue to change it.', 'the line after Space');
    same(await cues(), ['next'], 'the cues of ArrowRight and Space');
    await page.evaluate(() => { __fakes.hide(); __fakes.show(); });
    same(await setupLine(), 'Last input: none yet', "the line after a visit to the system's settings");
  });

  await step('learn Space and Enter with a finger', async () => {
    for (const [cue, code] of [['next', 'Space'], ['again', 'Enter']]) {
      await tap(page, learnButton(cue));
      await press('AudioVolumeUp');
      const cell = await page.textContent(`#fs-bind-${cue}`);
      check(cell.startsWith('This key is not available to web pages.'), `after a volume key: ${cell}`);
      await press(code);
      await learned(cue);
      const text = await page.textContent(`#fs-bind-${cue}`);
      check(text.includes(code), `${code} is not learned: ${text}`);
    }
    await cues();
    await press('Space', 'Enter');
    same(await cues(), ['next', 'again'], 'the learned keys');
  });

  await step('a pedal that types toggles Vamp', async () => {
    await tap(page, learnButton('vamp'));
    await press('KeyH');
    await learned('vamp');
    await cues();
    await page.keyboard.press('KeyH');
    same(await cues(), ['vamp'], 'H in one go');
    await press('KeyH');
    same(await cues(), ['vamp hold-start', 'vamp hold-end'], 'H held for 60 ms');
    await page.keyboard.press('KeyV');
    same(await cues(), ['vamp hold-start', 'vamp hold-end'], 'V in one go');
  });

  await step('a text field keeps its keys', async () => {
    await tap(page, '#hold-ms input');
    await press('ArrowLeft', 'PageDown', 'Space', 'ArrowUp');
    same(await cues(), [], 'cues while typing');
  });

  await step('Page turner puts the arrows back', async () => {
    await tap(page, '#mapping-rows wa-button[data-clear="next"]');
    same(await page.textContent('#fs-bind-next'), 'Not bound', 'after Clear');
    await tap(page, '#arrow-preset');
    await press('ArrowDown', 'ArrowUp');
    same(await cues(), ['next', 'again'], 'the arrows');
  });

  await step('the tables fit', async () => {
    // A device with a long name and a button, as no real one can be connected here.
    await page.evaluate(() => {
      const { store } = window.__session;
      const fs = store.get('footswitch');
      store.set('footswitch', { ...fs, devices: [...fs.devices, {
        key: 'hid:1', name: 'AirTurn BT-500S-6 Wireless Pedal', source: 'hid', status: 'Reconnecting…', last: 'report 1, byte 2 bit 0x01 down',
      }] });
    });
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 700 });
      const s = await page.evaluate(() => {
        const out = { outside: [], cut: [], stacked: [] };
        for (const id of ['devices-rows', 'mapping-rows']) {
          const scroller = document.getElementById(id).closest('wa-scroller');
          const card = scroller.getBoundingClientRect();
          const inner = scroller.shadowRoot.querySelector('[part~="content"]') ?? scroller;
          if (inner.scrollWidth > inner.clientWidth) out.cut.push(`${id}: ${inner.scrollWidth} in ${inner.clientWidth}`);
          for (const el of document.querySelectorAll(`#${id} :is(th, td, wa-button, wa-select, wa-tag)`)) {
            const r = el.getBoundingClientRect();
            if (!el.checkVisibility() || !r.width) { if (el.localName !== 'td' && !el.hidden) out.outside.push(`${el.localName} hidden`); continue; }
            if (r.left < card.left - 0.5 || r.right > card.right + 0.5) out.outside.push(`${id} ${el.localName} ${Math.round(r.left)}-${Math.round(r.right)}`);
          }
          const [th, button] = ['th', 'wa-button:not([hidden])'].map((sel) => [...document.querySelectorAll(`#${id} ${sel}`)].at(-1).getBoundingClientRect());
          out.stacked.push(button.top >= th.bottom);
        }
        const hold = document.querySelector('#hold-ms').shadowRoot.querySelector('input');
        if (hold.scrollWidth > hold.clientWidth) out.cut.push(`hold time: ${hold.scrollWidth} in ${hold.clientWidth}`);
        return out;
      });
      same(s, { outside: [], cut: [], stacked: [true, true] }, `at ${width} px`);
      if (SHOTS) {
        fs.mkdirSync(SHOTS, { recursive: true });
        await page.locator('#footswitch').screenshot({ path: path.join(SHOTS, `touch-pedal-${width}.png`) }).catch(() => {});
      }
      check(await noSidewaysScroll(page), `the page scrolls sideways at ${width} px`);
      // A screen reader still meets tables.
      for (const name of ['Devices', 'Pedal mapping']) {
        const table = page.getByRole('table', { name });
        same([await table.getByRole('columnheader').count(), await table.getByRole('rowheader').count()],
          name === 'Devices' ? [5, 3] : [4, 8], `headers of ${name} at ${width} px`);
      }
    }
    await page.setViewportSize({ width: 390, height: 844 });
  });

  await page.evaluate(async () => {
    const { seedSong } = await import('/test/browser/seed.js');
    const songId = await seedSong(window.__session, { title: 'Pedal Song', seconds: 120 });
    await window.__session.services.session.open(songId);
  });
  await show('play');
  await page.waitForSelector(NEXT);

  await step('a swipe and a second finger on Next', async () => {
    const from = await pointOf(page, NEXT);
    const y0 = await page.evaluate(() => scrollY);
    await swipe(page, from, { x: from.x, y: from.y - 150 });
    same(await cues(), [], 'a 150 px swipe that begins on Next');
    metrics.swipeScrolled = await page.evaluate((y) => Math.round(scrollY - y), y0);
    await tap(page, NEXT);
    same(await cues(), ['next'], 'a tap on Next');
    // A finger that rests on the card, then a tap of another one.
    const at = await pointOf(page, NEXT);
    const rest = await pointOf(page, '#cue-status');
    const cdp = await page.context().newCDPSession(page);
    const touch = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
    await touch('touchStart', [{ ...rest, id: 0 }]);
    await page.waitForTimeout(100);
    await touch('touchStart', [{ ...rest, id: 0 }, { ...at, id: 1 }]);
    await touch('touchEnd', [{ ...at, id: 1 }]); // only this finger lifts
    same(await cues(), ['next'], 'a second finger on Next while the first rests');
    await touch('touchEnd', []);
    same(await cues(), [], 'the first finger lifts');
    // Two thumbs that drum on Next: the second lands before the first lifts.
    const [left, right] = [{ ...at, x: at.x - 20, id: 0 }, { ...at, x: at.x + 20, id: 1 }];
    await touch('touchStart', [left]);
    await page.waitForTimeout(100);
    await touch('touchStart', [left, right]);
    await touch('touchEnd', [left]);
    await touch('touchEnd', []);
    same(await cues(), ['next', 'next'], 'two fingers that overlap on Next');
  });

  await step('after a touch the pedal comes first', async () => {
    const state = () => page.evaluate(() => {
      const el = (id) => document.getElementById(id);
      return [el('tempo').value, el('loop-from').value, el('loop-from').open, window.__session.services.session.playing];
    });
    const playing = (on) => page.waitForFunction((v) => window.__session.services.session.playing === v, on, { timeout: 10000 });
    /** ArrowRight and PageDown give Next, the learned Enter gives Again, and nothing else happens. */
    const pedal = async (what) => {
      const before = await state();
      await cues();
      await press('ArrowRight', 'PageDown', 'Enter');
      same(await cues(), ['next', 'next', 'again'], `the pedal after a touch on ${what}`);
      same(await state(), before, `the controls after the pedal, ${what}`);
    };
    const focused = (id) => page.evaluate((i) => document.activeElement?.id === i, id);

    await tap(page, '#tempo [part~="track"]');
    check(await focused('tempo'), 'a tap does not focus Tempo');
    await pedal('Tempo');

    await tap(page, '#loop-from');
    await page.waitForFunction(() => document.getElementById('loop-from').open);
    await press('ArrowDown');
    same(await cues(), [], 'a cue from a key in an open list');
    await page.waitForTimeout(300);
    await tap(page, '#loop-from wa-option:nth-of-type(2)');
    await page.waitForFunction(() => !document.getElementById('loop-from').open);
    check(await focused('loop-from'), 'the select lost the focus');
    await pedal('Loop from');

    await tap(page, '#play-pause');
    await playing(true);
    await page.waitForTimeout(300);
    await cues();
    await press('ArrowRight', 'PageDown', 'Enter');
    same(await cues(), ['next', 'next', 'again'], 'the pedal after a touch on Play');
    check(await page.evaluate(() => window.__session.services.session.playing), 'Enter pressed Play again');
    await tap(page, '#play-pause');
    await playing(false);

    // The mouse gives the slider its keys back.
    const at = await pointOf(page, '#tempo [part~="track"]');
    await page.mouse.click(at.x, at.y);
    const [tempo] = await state();
    await press('ArrowRight');
    same((await state())[0], tempo + 1, 'Tempo after a mouse click and ArrowRight');
    same(await cues(), [], 'a cue from the slider key');
  });

  await step('Android 16', async () => {
    const context = await launch({ device: 'phone', fakes: 'android', contextOptions: { baseURL } });
    const p = context.pages()[0] ?? await context.newPage();
    await openSession(p, baseURL, 'footswitch');
    await p.waitForFunction(() => document.getElementById('hid-why').textContent.includes('Android'), null, { timeout: 5000 });
    const s = await p.evaluate(() => ({
      buttons: [...document.querySelectorAll('#connect wa-button[data-connect]')].map((b) => [b.dataset.connect, b.checkVisibility()]),
      hid: [document.querySelector('[data-connect="hid"]').disabled, document.getElementById('hid-why').textContent],
      midi: document.getElementById('midi-why').textContent,
      sentence: document.querySelector('#connect p[data-missing]').hidden,
    }));
    same(s, {
      buttons: [['midi', true], ['ble-midi', true], ['hid', true], ['usb', true]],
      hid: [true, 'HID device: Android can use these pedals from version 17 on.'],
      midi: 'MIDI: for USB-MIDI pedals. For Bluetooth MIDI use the next button.', sentence: true,
    }, 'Connect a pedal');
    await context.close();
  });

  return { ok: failures.length === 0, failures, metrics };
};
