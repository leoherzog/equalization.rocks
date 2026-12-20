// N1 footswitch spec: node tools/run-browser-tests.mjs footswitch
// (ARCHITECTURE.md §2.12, §9.3, §11.4, §12 N1). No hardware exists and no device chooser is opened:
// the keyboard and on-screen sources are driven with real key and mouse input; the MIDI path runs
// against a fake Web MIDI installed by an init script; the Connect buttons are checked with the
// browser's real APIs and again with every opt-in API removed.

import { openSession, wantStep } from '../wa.mjs';

export const timeout = 240;

export default async ({ page, context, baseURL, log }) => {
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

  /** Wait for every feature's install and mount. */
  const ready = async (p) => {
    await p.waitForFunction(() => window.__session?.ready, null, { timeout: 30000 });
    await p.evaluate(() => window.__session.ready);
  };
  /** Record bus cues and keydowns (once per page load). */
  const hook = (p) => p.evaluate(async () => {
      await window.__session.services.footswitch?.restored;
      window.__cues = [];
      window.__keys = [];
      window.__cmds = [];
      window.__session.bus.addEventListener('command', (e) => window.__cmds.push(e.detail.command));
      window.__session.bus.addEventListener('cue', (e) => window.__cues.push({ ...e.detail, at: performance.now() }));
      // Capture-phase listener on document: runs after the footswitch source (window, capture).
      document.addEventListener('keydown', (e) => window.__keys.push({ code: e.code, t: e.timeStamp, prevented: e.defaultPrevented, repeat: e.repeat }), true);
  });
  /** Load the app in a fresh page. */
  const openApp = async (p) => {
    await openSession(p, baseURL, 'footswitch');
    await hook(p);
  };
  const cues = (p = page) => p.evaluate(() => window.__cues.map(({ cue, phase, source, time, at }) => ({ cue, phase, source, time, at })));
  const resetCues = (p = page) => p.evaluate(() => { window.__cues.length = 0; window.__keys.length = 0; window.__cmds.length = 0; });
  const bindings = (p = page) => p.evaluate(() => JSON.parse(localStorage.getItem('session.footswitch.v1') ?? 'null'));
  const route = async (p, view) => {
    await p.evaluate((v) => { location.hash = `#session/${v}`; }, view);
    await p.waitForFunction((v) => !document.getElementById(v).hidden, view, { timeout: 5000 });
  };
  const blurAll = (p = page) => p.evaluate(() => { document.activeElement?.blur?.(); });
  const learnBtn = (cue) => `#mapping-rows button[data-learn="${cue}"]`;
  const cell = (p, cue) => p.evaluate((c) => {
    const td = document.getElementById(`fs-bind-${c}`);
    return { text: td.textContent.trim(), kbd: [...td.querySelectorAll('kbd')].map((k) => k.textContent), busy: td.getAttribute('aria-busy') };
  }, cue);
  const learnState = (p = page) => p.evaluate(() => ({
    svc: window.__session.services.footswitch.learnState, store: window.__session.store.get('footswitch').learning,
  }));

  // ---- start from a fresh footswitch record ----
  await openSession(page, baseURL, 'footswitch');
  await page.evaluate(() => { localStorage.removeItem('session.footswitch.v1'); localStorage.removeItem('session.footswitch.lastBle'); });
  await page.reload();
  await ready(page);
  await hook(page);

  await step('view mounted', async () => {
    const s = await page.evaluate(() => ({
      placeholder: Boolean(document.querySelector('#footswitch [data-placeholder]')),
      hidden: ['connect', 'devices-card', 'mapping-card', 'raw-monitor-card'].filter((id) => document.getElementById(id).hidden),
      rows: [...document.querySelectorAll('#mapping-rows tr')].map((tr) => tr.querySelector('[data-field="cue"]').textContent),
      devices: [...document.querySelectorAll('#devices-rows tr [data-field="name"]')].map((th) => th.textContent),
      feature: window.__session.features['./input/footswitch-service.js'],
      view: window.__session.features['./ui/footswitch-view.js'],
      holdMs: document.getElementById('hold-ms').value,
      ids: [...document.querySelectorAll('#footswitch [id]')].map((e) => e.id),
    }));
    check(s.feature === 'loaded' && s.view === 'loaded', `features: service ${s.feature}, view ${s.view}`);
    check(!s.placeholder, 'placeholder still there');
    check(s.hidden.length === 0, `cards still hidden: ${s.hidden}`);
    check(JSON.stringify(s.rows) === JSON.stringify(['Again', 'Next', 'Previous', 'Vamp', 'Out', 'Play / pause', 'Tap tempo', 'Count-in']), `mapping rows ${s.rows}`);
    check(s.devices[0] === 'Computer keyboard' && s.devices[1] === 'On-screen cue buttons', `devices ${s.devices}`);
    check(s.holdMs === '450', `hold-ms ${s.holdMs}`);
    check(new Set(s.ids).size === s.ids.length, 'duplicate ids in the footswitch view');
    metrics.mappingRows = s.rows.length;
  });

  await step('connect buttons follow API presence, with reasons', async () => {
    await page.waitForFunction(() => ['midi', 'ble', 'hid', 'usb'].every((k) => document.getElementById(`${k}-why`).textContent.trim()), null, { timeout: 5000 });
    const s = await page.evaluate(async () => {
      const api = {
        midi: 'requestMIDIAccess' in navigator,
        'ble-midi': 'bluetooth' in navigator && (await navigator.bluetooth.getAvailability().catch(() => false)),
        hid: 'hid' in navigator,
        usb: 'usb' in navigator,
      };
      const why = { midi: 'midi-why', 'ble-midi': 'ble-why', hid: 'hid-why', usb: 'usb-why' };
      return Object.fromEntries(Object.keys(api).map((k) => {
        const b = document.querySelector(`#connect button[data-connect="${k}"]`);
        return [k, { api: api[k], disabled: b.disabled, why: document.getElementById(why[k]).textContent, describedBy: b.getAttribute('aria-describedby') }];
      }));
    });
    for (const [k, v] of Object.entries(s)) {
      check(v.disabled === !v.api, `${k}: disabled ${v.disabled} with API present ${v.api}`);
      check(v.why.length > 10, `${k}: no explanation`);
      check(v.describedBy && v.describedBy.endsWith('-why'), `${k}: not described by its why text`);
    }
    metrics.connect = Object.fromEntries(Object.entries(s).map(([k, v]) => [k, { enabled: !v.disabled, why: v.why }]));
    const reconnectHidden = await page.evaluate(() => document.getElementById('reconnect-ble').hidden);
    check(reconnectHidden, 'Reconnect shown with no remembered Bluetooth pedal');
  });

  await step('default PageDown → next (and the other keyboard defaults)', async () => {
    await blurAll();
    await resetCues();
    await page.keyboard.press('PageDown');
    await page.keyboard.press('PageUp');
    await page.keyboard.press('End');
    await page.keyboard.press('KeyT');
    await page.waitForTimeout(100);
    const c = await cues();
    const keys = await page.evaluate(() => window.__keys);
    check(JSON.stringify(c.map((x) => [x.cue, x.phase, x.source])) === JSON.stringify([
      ['next', 'tap', 'keyboard'], ['again', 'tap', 'keyboard'], ['out', 'tap', 'keyboard'], ['tap-tempo', 'tap', 'keyboard']]),
    `default keys gave ${JSON.stringify(c)}`);
    check(keys.every((k) => k.prevented), `a bound key was not preventDefault()ed: ${JSON.stringify(keys)}`);
    metrics.pageDownCueLatencyMs = +(c[0].at - c[0].time).toFixed(2);
    // An unbound key is left alone.
    await resetCues();
    await page.keyboard.press('KeyQ');
    const q = await page.evaluate(() => window.__keys);
    check(q.length === 1 && !q[0].prevented, 'unbound Q was prevented');
    check((await cues()).length === 0, 'unbound Q emitted a cue');
  });

  await step('bound keys are left to focused controls that use them', async () => {
    await resetCues();
    // A text-like field (#hold-ms, a number input): every key belongs to it.
    await page.focus('#hold-ms');
    await page.keyboard.press('PageDown');
    await page.keyboard.press('KeyV');
    // A range input: PageDown/Home/End move it.
    await page.evaluate(() => {
      const r = Object.assign(document.createElement('input'), { type: 'range', id: 'n1-test-range', min: 0, max: 100, value: 50 });
      document.getElementById('mapping').append(r);
      r.focus();
    });
    await page.keyboard.press('PageDown');
    await page.keyboard.press('End');
    const range = await page.evaluate(() => document.getElementById('n1-test-range').value);
    // A select: every key belongs to it.
    await page.focus('#fs-action-out');
    await page.keyboard.press('KeyT');
    await page.waitForTimeout(100);
    const c = await cues();
    check(c.length === 0, `keys on focused controls fired cues: ${JSON.stringify(c)}`);
    check(range === '100', `the range did not get PageDown/End (value ${range})`);
    // V on the range is not used by the range: it is a cue.
    await page.focus('#n1-test-range');
    await page.keyboard.press('KeyV');
    await page.waitForTimeout(50);
    check((await cues()).map((x) => x.phase).join() === 'hold-start,hold-end', 'V on a range did not vamp');
    await page.evaluate(() => document.getElementById('n1-test-range').remove());
    await blurAll();
  });

  await step('V emits hold-start at once and hold-end on release', async () => {
    await resetCues();
    await page.keyboard.down('KeyV');
    await page.waitForTimeout(700);                      // well past the 450 ms hold time
    const held = await cues();
    await page.keyboard.up('KeyV');
    await page.waitForTimeout(100);
    const all = await cues();
    const keys = await page.evaluate(() => window.__keys.filter((k) => k.code === 'KeyV'));
    check(held.length === 1 && held[0].cue === 'vamp' && held[0].phase === 'hold-start', `while held: ${JSON.stringify(held)}`);
    check(all.length === 2 && all[1].phase === 'hold-end', `after release: ${JSON.stringify(all)}`);
    if (held[0] && keys[0]) {
      metrics.vampHoldStartAfterKeydownMs = +(held[0].at - keys[0].t).toFixed(2);
      check(held[0].time === keys[0].t, 'hold-start time is not the keydown time');
      check(metrics.vampHoldStartAfterKeydownMs < 100, `hold-start came ${metrics.vampHoldStartAfterKeydownMs} ms after keydown`);
    }
    metrics.vampAutoRepeats = keys.filter((k) => k.repeat).length;
    check(keys.every((k) => k.prevented), 'V keydowns (and repeats) not prevented');
  });

  await step('learn Next, then N binds and emits cue next', async () => {
    await page.click(learnBtn('next'));
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === 'next', null, { timeout: 3000 });
    const during = await cell(page, 'next');
    const btnText = await page.textContent(learnBtn('next'));
    check(during.busy === 'true' && /Press a pedal or key/.test(during.text) && during.kbd.includes('Esc'), `learning cell ${JSON.stringify(during)}`);
    check(btnText.trim() === 'Stop learning', `learn button says ${btnText}`);
    await page.keyboard.press('KeyN');
    await page.waitForFunction(() => [...document.querySelectorAll('#fs-bind-next kbd')].some((k) => k.textContent === 'N'), null, { timeout: 3000 });
    const after = await cell(page, 'next');
    const ls = await learnState();
    check(after.busy === null && ls.svc === null && ls.store === null, `learn did not end: ${JSON.stringify({ after, ls })}`);
    const saved = await bindings();
    const n = saved?.bindings.find((b) => b.control === 'key:KeyN');
    check(n && n.tap === 'next' && n.hold === null && n.source === 'keyboard', `localStorage binding for N: ${JSON.stringify(n)}`);
    check(saved?.bindings.some((b) => b.control === 'key:PageDown' && b.tap === 'next'), 'PageDown lost its binding');
    await page.waitForTimeout(60);                       // a re-press within the 25 ms debounce window is chatter
    await resetCues();
    await page.keyboard.press('KeyN');                   // focus is still on the learn button
    await page.waitForTimeout(80);
    const c = await cues();
    check(JSON.stringify(c.map((x) => [x.cue, x.phase, x.source])) === JSON.stringify([['next', 'tap', 'keyboard']]), `N gave ${JSON.stringify(c)}`);
    const announced = await page.textContent('#announcer');
    check(/Next is now on N/.test(announced), `announcement: ${announced}`);
  });

  await step('during learn: Escape cancels, Tab moves focus, Enter/Space on the learn button are not learned', async () => {
    const before = JSON.stringify(await bindings());
    // Escape.
    await page.click(learnBtn('again'));
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === 'again', null, { timeout: 3000 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === null, null, { timeout: 3000 });
    check(JSON.stringify(await bindings()) === before, 'Escape changed the bindings');
    check((await page.textContent(learnBtn('again'))).trim() === 'Learn', 'learn button not reset after Escape');
    check(/Learning cancelled/.test(await page.textContent('#announcer')), 'Escape not announced');
    // Tab.
    await page.click(learnBtn('again'));
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === 'again', null, { timeout: 3000 });
    const focus0 = await page.evaluate(() => document.activeElement?.dataset?.learn ?? document.activeElement?.id);
    await page.keyboard.press('Tab');
    const focus1 = await page.evaluate(() => ({ learn: document.activeElement?.dataset?.learn, clear: document.activeElement?.dataset?.clear, tag: document.activeElement?.localName }));
    const ls = await learnState();
    check(focus0 === 'again', `focus before Tab: ${focus0}`);
    check(focus1.learn === undefined && focus1.tag !== 'body', `Tab did not move focus: ${JSON.stringify(focus1)}`);
    check(ls.svc?.cue === 'again', 'Tab ended the learn');
    // Enter on the focused learn button: operates the button ("Stop learning"), never learned.
    await page.focus(learnBtn('again'));
    await page.keyboard.press('Enter');
    await page.waitForTimeout(100);
    const afterEnter = await bindings();
    check(!afterEnter.bindings.some((b) => ['key:Enter', 'key:Tab', 'key:Escape'].includes(b.control)), `Enter/Tab/Escape got bound: ${JSON.stringify(afterEnter.bindings.map((b) => b.control))}`);
    check(JSON.stringify(afterEnter) === before, 'bindings changed by Tab/Enter during learn');
    check((await learnState()).svc === null, 'Enter on the learn button did not stop learning');
    // Space likewise.
    await page.click(learnBtn('again'));
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === 'again', null, { timeout: 3000 });
    await page.keyboard.press('Space');
    await page.waitForTimeout(100);
    check(!(await bindings()).bindings.some((b) => b.control === 'key:Space'), 'Space on the learn button got bound');
    check((await learnState()).svc === null, 'Space on the learn button did not stop learning');
  });

  await step('a key held while learning a hold cue binds as a hold, not a trigger', async () => {
    const mode = await page.$eval('#fs-action-vamp', (s) => s.value);
    check(mode === 'hold', `vamp action is ${mode}`);
    await page.click(learnBtn('vamp'));
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === 'vamp', null, { timeout: 3000 });
    const t0 = Date.now();
    await page.keyboard.down('KeyH');
    await page.waitForTimeout(1800);                     // longer than the 1.5 s latch window
    const learnedWhileHeld = (await learnState()).svc === null;
    await page.keyboard.up('KeyH');
    metrics.heldKeyMs = Date.now() - t0;
    await page.waitForTimeout(100);
    const h = (await bindings()).bindings.find((b) => b.control === 'key:KeyH');
    check(learnedWhileHeld, 'learn still waiting while the key was held');
    check(h && h.hold === 'vamp' && h.tap === null && !h.trigger, `H binding ${JSON.stringify(h)}`);
    check((await cell(page, 'vamp')).kbd.join() === 'V,H', `vamp cell ${JSON.stringify(await cell(page, 'vamp'))}`);
    await blurAll();
    await resetCues();
    await page.keyboard.down('KeyH');
    await page.waitForTimeout(150);
    await page.keyboard.up('KeyH');
    await page.waitForTimeout(80);
    check((await cues()).map((x) => `${x.cue}:${x.phase}`).join() === 'vamp:hold-start,vamp:hold-end', `H gave ${JSON.stringify(await cues())}`);
  });

  await step('a key learned as a cue wins over the app shortcut on that key (capture phase)', async () => {
    await blurAll();
    await resetCues();
    await page.keyboard.press('KeyC');                   // unbound: the count-in shortcut
    await page.waitForTimeout(60);
    check(JSON.stringify(await page.evaluate(() => window.__cmds)) === JSON.stringify(['count-in-toggle']), 'C is not the count-in shortcut before learning');
    await page.click(learnBtn('count-in'));
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === 'count-in', null, { timeout: 3000 });
    await page.keyboard.press('KeyC');
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === null, null, { timeout: 3000 });
    await page.waitForTimeout(60);
    await blurAll();
    await resetCues();
    await page.keyboard.press('KeyC');
    await page.waitForTimeout(60);
    const c = await cues();
    const cmds = await page.evaluate(() => window.__cmds);
    check(JSON.stringify(c.map((x) => [x.cue, x.phase])) === JSON.stringify([['count-in', 'tap']]), `C after learning gave ${JSON.stringify(c)}`);
    check(cmds.length === 0, `the shortcut still ran: ${cmds}`);
    await page.click('#mapping-rows button[data-clear="count-in"]');
    await blurAll();
  });

  await step('on-screen cue buttons never resolve a learn and are never rewritten', async () => {
    const before = JSON.stringify(await bindings());
    await page.evaluate(() => {
      for (const b of document.querySelectorAll('#cues button[data-cue]')) b.disabled = false;
    });
    await blurAll();
    await resetCues();
    // Learn Vamp ("Hold to loop"), then activate the on-screen Vamp and Next buttons (detail-0 clicks).
    await page.click(learnBtn('vamp'));
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === 'vamp', null, { timeout: 3000 });
    await page.evaluate(() => document.querySelector('#cues button[data-cue="vamp"]').click());
    await page.waitForTimeout(60);
    await page.evaluate(() => document.querySelector('#cues button[data-cue="next"]').click());
    await page.waitForTimeout(100);
    const ls = await learnState();
    const c = await cues();
    check(ls.svc?.cue === 'vamp' && ls.store === 'vamp', `an on-screen button ended the learn: ${JSON.stringify(ls)}`);
    check(JSON.stringify(c.map((x) => [x.cue, x.phase, x.source])) === JSON.stringify([['vamp', 'tap', 'screen'], ['next', 'tap', 'screen']]),
      `on-screen buttons during a learn gave ${JSON.stringify(c)}`);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === null, null, { timeout: 3000 });
    const after = await bindings();
    check(JSON.stringify(after) === before, 'the bindings changed');
    const screen = after.bindings.filter((b) => b.source === 'screen');
    check(screen.length === 8 && screen.every((b) => b.control === `cue:${b.tap}` && b.hold === null && b.deviceKey === 'screen'),
      `screen bindings ${JSON.stringify(screen)}`);
    metrics.screenPressesDuringLearn = { cues: c.length, stillLearning: ls.svc?.cue ?? null };
  });

  await step('leaving the Footswitch view cancels a learn', async () => {
    const before = JSON.stringify(await bindings());
    // Learn Next, go to Play: the learn ends and is announced; Space there is not learned.
    await page.click(learnBtn('next'));
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === 'next', null, { timeout: 3000 });
    await route(page, 'play');
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === null, null, { timeout: 3000 });
    check((await learnState()).svc === null, 'the service still learns');
    check(/Learning cancelled/.test(await page.textContent('#announcer')), 'leaving the view did not announce the cancel');
    await blurAll();
    await resetCues();
    await page.keyboard.press('Space');
    await page.waitForTimeout(80);
    check(!(await bindings()).bindings.some((b) => b.control === 'key:Space'), 'Space was learned after leaving the view');
    check((await cues()).length === 0, `Space gave cues ${JSON.stringify(await cues())}`);
    // Learn Again, go to Play, click the on-screen Next with the mouse: it is still Next.
    await route(page, 'footswitch');
    await page.click(learnBtn('again'));
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === 'again', null, { timeout: 3000 });
    await route(page, 'play');
    await page.evaluate(() => {
      const card = document.getElementById('cues');
      card.hidden = false;
      for (const b of card.querySelectorAll('button[data-cue]')) b.disabled = false;
      document.getElementById('play-left')?.removeAttribute('hidden');
      document.getElementById('play-main')?.removeAttribute('hidden');
    });
    await resetCues();
    await page.click('#cues button[data-cue="next"]');
    await page.waitForTimeout(150);
    const c = await cues();
    check(JSON.stringify(c.map((x) => [x.cue, x.phase, x.source])) === JSON.stringify([['next', 'tap', 'screen']]), `on-screen Next gave ${JSON.stringify(c)}`);
    check(JSON.stringify(await bindings()) === before, 'the bindings changed');
    await route(page, 'footswitch');
    metrics.learnCancelledOnLeave = true;
  });

  await step('cue keys are left alone while a dialog is open; Escape closes it', async () => {
    await resetCues();
    await page.click('#open-settings');
    await page.waitForFunction(() => document.getElementById('settings').open, null, { timeout: 3000 });
    await page.focus('#settings input[name="vampBars"]');
    const keys0 = await page.evaluate(() => window.__keys.length);
    await page.keyboard.press('PageDown');
    await page.keyboard.press('KeyT');
    await page.keyboard.press('KeyV');
    await page.waitForTimeout(80);
    const during = await cues();
    const keys = await page.evaluate((n) => window.__keys.slice(n), keys0);
    check(during.length === 0, `keys in the open dialog gave cues ${JSON.stringify(during)}`);
    check(keys.length === 3 && keys.every((k) => !k.prevented), `keys in the dialog were prevented: ${JSON.stringify(keys)}`);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('settings').open, null, { timeout: 3000 });
    await blurAll();
    await page.keyboard.press('PageDown');
    await page.waitForTimeout(60);
    const afterClose = await cues();
    check(JSON.stringify(afterClose.map((x) => x.cue)) === JSON.stringify(['next']), `after closing the dialog PageDown gave ${JSON.stringify(afterClose)}`);
    metrics.dialogOpenCues = during.length;
  });

  await step('raw monitor lists events', async () => {
    await blurAll();
    for (let i = 0; i < 25; i++) await page.keyboard.press(i % 2 ? 'KeyQ' : 'PageDown');
    await page.keyboard.press('KeyZ');                   // unbound: listed because the view is shown
    const items = await page.$$eval('#raw-monitor > li', (lis) => lis.map((li) => ({ samp: Boolean(li.querySelector('samp')), text: li.textContent })));
    check(items.length === 20, `raw monitor has ${items.length} items`);
    check(items.every((i) => i.samp), 'raw monitor item without <samp>');
    check(/Keys: Z up/.test(items[0]?.text) && /Keys: Z down/.test(items[1]?.text), `newest items: ${items[0]?.text} / ${items[1]?.text}`);
    check(items.some((i) => /PageDown down/.test(i.text)), 'PageDown not listed');
    const dev = await page.$eval('#devices-rows tr[data-key="keyboard"] [data-field="last"]', (td) => td.textContent);
    check(dev === 'Z up', `keyboard "Last input" is ${dev}`);
    metrics.rawMonitorItems = items.length;
  });

  await step('on-screen cue buttons: one click = one cue; Enter/Space on a focused button = one cue', async () => {
    await route(page, 'play');
    await page.evaluate(() => {
      // The Cues card belongs to N2; un-hide it for this test if N2 has not.
      const card = document.getElementById('cues');
      card.hidden = false;
      for (const b of card.querySelectorAll('button[data-cue]')) b.disabled = false;
      document.getElementById('play-left')?.removeAttribute('hidden');
      document.getElementById('play-main')?.removeAttribute('hidden');
    });
    await resetCues();
    await page.click('#cues button[data-cue="next"]');
    await page.waitForTimeout(150);
    const click = await cues();
    check(JSON.stringify(click.map((x) => [x.cue, x.phase, x.source])) === JSON.stringify([['next', 'tap', 'screen']]), `one click gave ${JSON.stringify(click)}`);
    await resetCues();
    await page.focus('#cues button[data-cue="again"]');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(150);
    const enter = await cues();
    check(JSON.stringify(enter.map((x) => [x.cue, x.phase, x.source])) === JSON.stringify([['again', 'tap', 'screen']]), `Enter gave ${JSON.stringify(enter)}`);
    await resetCues();
    await page.keyboard.press('Space');
    await page.waitForTimeout(150);
    const space = await cues();
    check(JSON.stringify(space.map((x) => [x.cue, x.phase, x.source])) === JSON.stringify([['again', 'tap', 'screen']]), `Space gave ${JSON.stringify(space)}`);
    // The detail rule itself: a click event with detail ≥ 1 (a pointer click) adds nothing, even when it
    // is not paired with pointer events; detail 0 (keyboard or assistive technology) is one cue.
    await resetCues();
    await page.evaluate(() => document.querySelector('#cues button[data-cue="next"]').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })));
    await page.waitForTimeout(60);
    const synthetic1 = (await cues()).length;
    await page.evaluate(() => document.querySelector('#cues button[data-cue="next"]').click());   // detail 0
    await page.waitForTimeout(60);
    const synthetic0 = (await cues()).length;
    check(synthetic1 === 0 && synthetic0 === 1, `click detail 1 → ${synthetic1} cues, detail 0 → ${synthetic0 - synthetic1}`);
    await resetCues();
    await page.click('#cues button[data-cue="vamp"]');
    await page.click('#cues button[data-cue="out"]', { delay: 600 });   // a long mouse press is still one tap
    await page.waitForTimeout(150);
    const more = await cues();
    check(JSON.stringify(more.map((x) => [x.cue, x.phase])) === JSON.stringify([['vamp', 'tap'], ['out', 'tap']]), `vamp/out clicks gave ${JSON.stringify(more)}`);
    metrics.screenClickCues = click.length;
    metrics.screenEnterCues = enter.length;
  });

  await step('keys typed in the library filter are ignored', async () => {
    await route(page, 'library');
    await page.evaluate(() => { document.getElementById('library-card').hidden = false; });
    await page.focus('#library-filter');
    await resetCues();
    await page.keyboard.type('nvt');
    await page.keyboard.press('PageDown');
    await page.keyboard.press('End');
    await page.keyboard.press('KeyN');
    await page.waitForTimeout(100);
    const c = await cues();
    const value = await page.$eval('#library-filter', (i) => i.value);
    check(c.length === 0, `typing in the filter fired ${JSON.stringify(c)}`);
    check(value === 'nvtn', `filter value ${JSON.stringify(value)}`);
    await page.$eval('#library-filter', (i) => { i.value = ''; });
    await blurAll();
  });

  await step('bindings survive a reload', async () => {
    const before = await bindings();
    await page.reload();
    await ready(page);
    await hook(page);
    await route(page, 'footswitch');
    check(JSON.stringify(await bindings()) === JSON.stringify(before), 'stored bindings changed by the reload');
    const next = await cell(page, 'next');
    check(next.kbd.join() === 'PageDown,N', `next after reload: ${JSON.stringify(next)}`);
    await blurAll();
    await resetCues();
    await page.keyboard.press('KeyN');
    await page.keyboard.down('KeyH');
    await page.waitForTimeout(60);
    await page.keyboard.up('KeyH');
    await page.waitForTimeout(80);
    check((await cues()).map((x) => `${x.cue}:${x.phase}`).join() === 'next:tap,vamp:hold-start,vamp:hold-end', `after reload: ${JSON.stringify(await cues())}`);
  });

  await step('hold time and Clear', async () => {
    await page.fill('#hold-ms', '600');
    await page.press('#hold-ms', 'Tab');
    await page.waitForFunction(() => window.__session.services.footswitch.manager.holdMs === 600, null, { timeout: 3000 });
    check((await bindings()).holdMs === 600, 'holdMs not saved');
    await page.click('#mapping-rows button[data-clear="tap-tempo"]');
    check((await cell(page, 'tap-tempo')).text === 'Not bound', 'Clear did not clear Tap tempo');
    check(!(await bindings()).bindings.some((b) => b.tap === 'tap-tempo' && b.source !== 'screen'), 'T still bound after Clear');
    check((await page.$eval('#mapping-rows button[data-clear="tap-tempo"]', (b) => b.disabled)), 'Clear stays enabled with nothing bound');
    await page.fill('#hold-ms', '450');
    await page.press('#hold-ms', 'Tab');
  });

  // ---- a fake Web MIDI pedal (no hardware): the browser MIDI path end to end ----
  await page.close();
  const midiPage = await context.newPage();
  await step('fake MIDI pedal: restored without a prompt, learned (momentary and latching), cues, disconnect', async () => {
    await midiPage.addInitScript(() => {
      const input = { id: 'in1', name: 'FS-1 Test', manufacturer: 'Test', type: 'input', state: 'connected', connection: 'open', onmidimessage: null, closed: 0, close() { this.closed++; return Promise.resolve(); } };
      const access = { inputs: new Map([['in1', input]]), outputs: new Map(), onstatechange: null, sysexEnabled: false };
      let requests = 0;
      Object.defineProperty(Navigator.prototype, 'requestMIDIAccess', { configurable: true, value: async () => { requests++; return access; } });
      const query = Permissions.prototype.query;
      Permissions.prototype.query = function (d) {
        return d?.name === 'midi' ? Promise.resolve({ state: 'granted', addEventListener() {}, removeEventListener() {} }) : query.call(this, d);
      };
      window.__fakeMidi = { input, access, get requests() { return requests; }, send: (bytes) => input.onmidimessage?.({ data: Uint8Array.from(bytes), timeStamp: performance.now() }) };
    });
    await openApp(midiPage);
    await midiPage.waitForSelector('#devices-rows tr[data-key="midi:Test:FS-1 Test"]', { timeout: 5000 });
    const row = await midiPage.$eval('#devices-rows tr[data-key="midi:Test:FS-1 Test"]', (tr) => [...tr.children].map((c) => c.textContent.trim()));
    check(row[0] === 'FS-1 Test' && row[1] === 'MIDI' && row[2] === 'Connected', `MIDI device row ${row}`);
    check(await midiPage.evaluate(() => window.__fakeMidi.requests === 1), 'MIDI not restored exactly once on load');
    // Learn Next on CC 80 (momentary).
    await midiPage.click(learnBtn('next'));
    await midiPage.waitForFunction(() => window.__session.store.get('footswitch').learning === 'next', null, { timeout: 3000 });
    await midiPage.evaluate(() => window.__fakeMidi.send([0xB0, 80, 127]));
    await midiPage.waitForFunction(() => /Release the pedal/.test(document.getElementById('fs-bind-next').textContent), null, { timeout: 3000 });
    await midiPage.waitForTimeout(200);
    await midiPage.evaluate(() => window.__fakeMidi.send([0xB0, 80, 0]));
    await midiPage.waitForFunction(() => window.__session.store.get('footswitch').learning === null, null, { timeout: 3000 });
    const nextCell = await midiPage.$eval('#fs-bind-next', (td) => td.textContent);
    check(/CC 80 ≥ 64 · ch 1/.test(nextCell) && /FS-1 Test/.test(nextCell), `next cell ${nextCell}`);
    // Learn Out on CC 81 with no release: latching.
    const t0 = Date.now();
    await midiPage.click(learnBtn('out'));
    await midiPage.waitForFunction(() => window.__session.store.get('footswitch').learning === 'out', null, { timeout: 3000 });
    await midiPage.evaluate(() => window.__fakeMidi.send([0xB0, 81, 127]));
    await midiPage.waitForFunction(() => window.__session.store.get('footswitch').learning === null, null, { timeout: 5000 });
    metrics.latchLearnMs = Date.now() - t0;
    const out = (await bindings(midiPage)).bindings.find((b) => b.control === 'cc:1:81');
    check(out?.trigger === true && out.tap === 'out', `CC 81 binding ${JSON.stringify(out)}`);
    check(/CC 81 \(latching\)/.test(await midiPage.$eval('#fs-bind-out', (td) => td.textContent)), 'latching not shown');
    // Cues.
    await resetCues(midiPage);
    await midiPage.evaluate(() => {
      window.__fakeMidi.send([0xB0, 80, 127]);
      window.__fakeMidi.send([0xF8]);
    });
    await midiPage.waitForTimeout(60);
    await midiPage.evaluate(() => window.__fakeMidi.send([0xB0, 80, 0]));
    await midiPage.waitForTimeout(60);
    await midiPage.evaluate(() => window.__fakeMidi.send([0xB0, 81, 0]));   // the latch releases: one tap
    await midiPage.waitForTimeout(60);
    const c = await cues(midiPage);
    check(JSON.stringify(c.map((x) => [x.cue, x.phase, x.source])) === JSON.stringify([['next', 'tap', 'midi'], ['out', 'tap', 'midi']]), `MIDI cues ${JSON.stringify(c)}`);
    const last = await midiPage.$eval('#devices-rows tr[data-key="midi:Test:FS-1 Test"] [data-field="last"]', (td) => td.textContent);
    check(last === 'CC 81 = 0 · ch 1', `MIDI last input ${last}`);
    const mon = await midiPage.$eval('#raw-monitor > li', (li) => li.textContent);
    check(mon === 'FS-1 Test: CC 81 = 0 · ch 1', `raw monitor newest ${mon}`);
    // The Connect button path (the handler calls requestMIDIAccess first).
    await midiPage.click('#connect button[data-connect="midi"]');
    await midiPage.waitForFunction(() => /Connected: FS-1 Test/.test(document.getElementById('announcer').textContent), null, { timeout: 3000 });
    check(await midiPage.evaluate(() => window.__fakeMidi.requests === 2), 'MIDI connect did not request access');
    // Disconnect.
    await midiPage.click('#devices-rows tr[data-key="midi:Test:FS-1 Test"] button[data-action="disconnect"]');
    check(await midiPage.$('#devices-rows tr[data-key="midi:Test:FS-1 Test"]') === null, 'device row still there after Disconnect');
    await resetCues(midiPage);
    await midiPage.evaluate(() => window.__fakeMidi.send([0xB0, 80, 127]));
    await midiPage.waitForTimeout(60);
    check((await cues(midiPage)).length === 0, 'a disconnected input still fires cues');
    check(await midiPage.evaluate(() => window.__fakeMidi.input.closed === 1), 'input not closed');
  });
  await midiPage.close();

  // ---- every opt-in API missing: buttons disabled, each with its reason ----
  const bare = await context.newPage();
  await step('connect buttons disabled with reasons when the APIs are missing', async () => {
    await bare.addInitScript(() => {
      for (const k of ['requestMIDIAccess', 'bluetooth', 'hid', 'usb']) delete Navigator.prototype[k];
    });
    await openApp(bare);
    await bare.waitForFunction(() => document.getElementById('usb-why').textContent.trim(), null, { timeout: 5000 });
    const s = await bare.evaluate(() => [['midi', 'midi-why'], ['ble-midi', 'ble-why'], ['hid', 'hid-why'], ['usb', 'usb-why']].map(([k, w]) => ({
      k, api: k === 'midi' ? 'requestMIDIAccess' in navigator : (k === 'ble-midi' ? 'bluetooth' : k) in navigator,
      disabled: document.querySelector(`#connect button[data-connect="${k}"]`).disabled, why: document.getElementById(w).textContent,
    })));
    for (const x of s) {
      check(!x.api, `${x.k}: API still present`);
      check(x.disabled, `${x.k}: enabled without its API`);
      check(/is not available in this browser/.test(x.why), `${x.k}: reason "${x.why}"`);
    }
    metrics.missingApiReasons = Object.fromEntries(s.map((x) => [x.k, x.why]));
    // Keyboard cues still work.
    await bare.evaluate(() => document.activeElement?.blur());
    await bare.keyboard.press('PageDown');
    await bare.waitForTimeout(60);
    check((await cues(bare)).some((x) => x.cue === 'next'), 'PageDown does nothing without the opt-in APIs');
  });
  await bare.close();

  return { ok: failures.length === 0, failures, metrics };
};
