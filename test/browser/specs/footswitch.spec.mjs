// footswitch spec: node tools/run-browser-tests.mjs footswitch
// (ARCHITECTURE.md §2.12, §9.3, §11.4). No hardware exists and no device chooser is opened:
// the keyboard and on-screen sources are driven with real key and mouse input; the MIDI path runs
// against a fake Web MIDI installed by an init script; the Connect buttons are checked with the
// browser's real APIs and again with every opt-in API removed. The view's controls are Web Awesome hosts
// (wa-button, wa-select, wa-number-input, wa-tag); values and ARIA are read through the helper layer.

import {
  dialogHidden, dialogShown, innerAttr, openSession, optionsOf, selectTab, setValue, typeInto, valueOf, wantStep,
} from '../wa.mjs';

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
  /** The element that really has focus, through open shadow roots (for failure messages). */
  const deepFocus = (p = page) => p.evaluate(() => {
    let a = document.activeElement;
    const chain = [];
    while (a) { chain.push(a.localName + (a.id ? `#${a.id}` : '') + (a.getAttribute('role') ? `[role=${a.getAttribute('role')}]` : '')); a = a.shadowRoot?.activeElement ?? null; }
    return chain.join(' > ');
  });
  /** Focus a component through its own focus() method (Playwright's page.focus() uses the native one). */
  const focusHost = (sel, p = page) => p.evaluate((sl) => document.querySelector(sl).focus(), sel);
  const blurAll = (p = page) => p.evaluate(() => { document.activeElement?.blur?.(); });
  const learnBtn = (cue) => `#mapping-rows wa-button[data-learn="${cue}"]`;
  const clearBtn = (cue) => `#mapping-rows wa-button[data-clear="${cue}"]`;
  const connectBtn = (kind) => `#connect wa-button[data-connect="${kind}"]`;
  /** Un-hide the Cues card and enable its buttons (they belong to the Play view, which needs a song). */
  const showCueButtons = (p = page) => p.evaluate(() => {
    const card = document.getElementById('cues');
    card.hidden = false;
    for (const b of card.querySelectorAll('wa-button[data-cue]')) b.disabled = false;
  });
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
      hidden: ['connect', 'devices-card', 'mapping-card'].filter((id) => document.getElementById(id).hidden),
      setup: document.getElementById('pedal-setup').checkVisibility(),
      rows: [...document.querySelectorAll('#mapping-rows tr')].map((tr) => tr.querySelector('[data-field="cue"]').textContent),
      devices: [...document.querySelectorAll('#devices-rows tr [data-field="name"]')].map((th) => th.textContent),
      feature: window.__session.features['./input/footswitch-service.js'],
      view: window.__session.features['./ui/footswitch-view.js'],
      holdMs: document.getElementById('hold-ms').value,
      ids: [...document.querySelectorAll('#footswitch [id]')].map((e) => e.id),
      selectLabels: [...document.querySelectorAll('#mapping-rows wa-select')].map((s) => `${s.id}=${s.label}`),
      groupLabels: [...document.querySelectorAll('#mapping-rows wa-button-group')].map((g) => g.label),
      keyboardBadge: (() => {
        const b = document.querySelector('#devices-rows tr[data-key="keyboard"] [data-field="status"] wa-tag');
        return b && { text: b.textContent, variant: b.getAttribute('variant'), status: b.closest('tr').dataset.status,
          live: Boolean(b.shadowRoot?.querySelector('[role="status"], [aria-live]')) };
      })(),
      nativeControls: document.querySelectorAll('#footswitch :is(button, select, option, input)').length,
    }));
    check(s.feature === 'loaded' && s.view === 'loaded', `features: service ${s.feature}, view ${s.view}`);
    check(s.hidden.length === 0, `cards still hidden: ${s.hidden}`);
    check(!s.setup, 'Set up a pedal shows beside a mouse');
    check(JSON.stringify(s.rows) === JSON.stringify(['Again', 'Next', 'Previous', 'Vamp', 'Out', 'Play / pause', 'Tap tempo', 'Count-in']), `mapping rows ${s.rows}`);
    check(s.devices[0] === 'Computer keyboard' && s.devices[1] === 'On-screen cue buttons', `devices ${s.devices}`);
    check(s.holdMs === '450', `hold-ms ${s.holdMs}`);
    check(new Set(s.ids).size === s.ids.length, 'duplicate ids in the footswitch view');
    check(s.selectLabels[0] === 'fs-action-again=Pedal action for Again' && s.selectLabels[5] === 'fs-action-start-stop=Pedal action for Play / pause',
      `select labels ${s.selectLabels}`);
    check(s.groupLabels[1] === 'Change Next' && s.groupLabels.length === 8, `button group labels ${s.groupLabels}`);
    check(s.keyboardBadge?.text === 'Always on' && s.keyboardBadge.variant === 'neutral' && s.keyboardBadge.status === 'Always on',
      `keyboard status badge ${JSON.stringify(s.keyboardBadge)}`);
    // Status changes are announced once by the view, so the tag must hold no live region.
    check(s.keyboardBadge?.live === false, `the device status badge is a live region: ${JSON.stringify(s.keyboardBadge)}`);
    check(s.nativeControls === 0, `${s.nativeControls} native button/select/option/input elements in the view`);
    const vampOptions = await optionsOf(page, '#fs-action-vamp');
    const nextOptions = await optionsOf(page, '#fs-action-next');
    check(JSON.stringify(vampOptions) === JSON.stringify([['hold', 'Hold to loop'], ['tap', 'Press on, press off']]), `vamp options ${JSON.stringify(vampOptions)}`);
    check(JSON.stringify(nextOptions) === JSON.stringify([['tap', 'Press'], ['hold', 'Long press']]), `next options ${JSON.stringify(nextOptions)}`);
    check(await valueOf(page, '#fs-action-vamp') === 'hold' && await valueOf(page, '#fs-action-next') === 'tap', 'pedal actions do not show the modes');
    metrics.mappingRows = s.rows.length;

    // On a phone the mapping table scrolls in its wa-scroller instead of squeezing its controls: Learn and Clear
    // stay on one line and the Pedal action select keeps room for its value.
    const vp = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    const narrow = await page.evaluate(() => {
      const tr = document.querySelector('#mapping-rows tr');
      const learn = tr.querySelector('wa-button[data-learn]').getBoundingClientRect();
      const clear = tr.querySelector('wa-button[data-clear]').getBoundingClientRect();
      const select = tr.querySelector('wa-select').getBoundingClientRect();
      return {
        learnTop: Math.round(learn.top), clearTop: Math.round(clear.top), selectW: Math.round(select.width),
        pageScrollW: document.documentElement.scrollWidth, pageW: document.documentElement.clientWidth,
      };
    });
    if (vp) await page.setViewportSize(vp);
    metrics.mapping390 = narrow;
    check(narrow.learnTop === narrow.clearTop, `390 px: Learn and Clear stack: ${JSON.stringify(narrow)}`);
    check(narrow.selectW >= 150, `390 px: the Pedal action select is squeezed: ${JSON.stringify(narrow)}`);
    check(narrow.pageScrollW <= narrow.pageW + 1, `390 px: the page scrolls sideways: ${JSON.stringify(narrow)}`);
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
        const b = document.querySelector(`#connect wa-button[data-connect="${k}"]`);
        return [k, { api: api[k], disabled: b.disabled === true, why: document.getElementById(why[k]).textContent }];
      }));
    });
    for (const [k, v] of Object.entries(s)) {
      check(v.disabled === !v.api, `${k}: disabled ${v.disabled} with API present ${v.api}`);
      check(v.why.length > 10, `${k}: no explanation`);
    }
    // The caption cannot be referenced from the shadow root: its text is the inner button's description.
    for (const k of Object.keys(s)) {
      const sel = connectBtn(k);
      await page.waitForFunction((sl) => {
        const host = document.querySelector(sl);
        const why = host.parentElement.querySelector('[id$="-why"]').textContent;
        return host.shadowRoot?.querySelector('button')?.getAttribute('aria-description') === why;
      }, sel, { timeout: 5000 }).catch(() => {});
      const desc = await innerAttr(page, sel, 'aria-description');
      check(desc === s[k].why, `${k}: inner aria-description ${JSON.stringify(desc)} is not the why text`);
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
    // page.focus() calls the native HTMLElement focus(), which a delegatesFocus host hands to its first
    // focusable node (here the tabindex=-1 decrement button). The component's own focus() reaches the input, as a
    // click or Tab does.
    await focusHost('#hold-ms');
    metrics.focusHoldMs = await deepFocus();
    check(/> input(#\w+)?$/.test(metrics.focusHoldMs), `focus on #hold-ms landed on ${metrics.focusHoldMs}`);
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
    // A wa-select (focus goes to its inner combobox): every key belongs to it.
    // Settled in Z5: page.focus() on the wa-select host moves no focus (native focus() on the host); the
    // component's focus() does.
    await focusHost('#fs-action-out');
    metrics.focusSelect = await deepFocus();
    check(metrics.focusSelect.startsWith('wa-select#fs-action-out > '), `focus on #fs-action-out landed on ${metrics.focusSelect}`);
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

  await step('a focused wa-switch keeps Space even when Space is a bound cue', async () => {
    // Bind Space to Play / pause first (it has no key by default): Learn, move focus off the learn button
    // (Space there would stop the learn), press Space.
    await page.click(learnBtn('start-stop'));
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === 'start-stop', null, { timeout: 3000 });
    await blurAll();
    await page.keyboard.press('Space');
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === null, null, { timeout: 3000 });
    check((await bindings()).bindings.some((b) => b.control === 'key:Space' && b.tap === 'start-stop'), 'Space was not learned for Play / pause');
    // A temporary switch in the view (none of the Footswitch view's own controls is a switch).
    await page.evaluate(async () => {
      const sw = document.createElement('wa-switch');
      sw.id = 'n1-test-switch';
      sw.textContent = 'Test switch';
      document.querySelector('#footswitch > div').append(sw);
      await customElements.whenDefined('wa-switch');
      await sw.updateComplete;
    });
    await resetCues();
    await page.focus('#n1-test-switch');
    await page.keyboard.press('Space');
    await page.waitForTimeout(100);
    const s = await page.evaluate(() => ({ checked: document.getElementById('n1-test-switch').checked, cmds: [...window.__cmds] }));
    check(s.checked === true, 'Space on the focused switch did not toggle it');
    check((await cues()).length === 0, `Space on the switch fired cues ${JSON.stringify(await cues())}`);
    check(s.cmds.length === 0, `Space on the switch sent commands ${s.cmds}`);
    // The same key with nothing focused is the cue.
    await blurAll();
    await page.keyboard.press('Space');
    await page.waitForTimeout(80);
    check(JSON.stringify((await cues()).map((x) => [x.cue, x.phase])) === JSON.stringify([['start-stop', 'tap']]), `Space with no focus gave ${JSON.stringify(await cues())}`);
    await page.evaluate(() => document.getElementById('n1-test-switch').remove());
    await page.click(clearBtn('start-stop'));
    check(!(await bindings()).bindings.some((b) => b.control === 'key:Space'), 'Clear left Space bound');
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
    const mode = await valueOf(page, '#fs-action-vamp');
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
    await page.click(clearBtn('count-in'));
    await blurAll();
  });

  await step('on-screen cue buttons never resolve a learn and are never rewritten', async () => {
    const before = JSON.stringify(await bindings());
    await showCueButtons();
    await blurAll();
    await resetCues();
    // Learn Vamp ("Hold to loop"), then activate the on-screen Vamp and Next buttons (detail-0 clicks).
    await page.click(learnBtn('vamp'));
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === 'vamp', null, { timeout: 3000 });
    await page.evaluate(() => document.querySelector('#cues wa-button[data-cue="vamp"]').click());
    await page.waitForTimeout(60);
    await page.evaluate(() => document.querySelector('#cues wa-button[data-cue="next"]').click());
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
    await showCueButtons();
    await resetCues();
    await page.click('#cues wa-button[data-cue="next"]');
    await page.waitForTimeout(150);
    const c = await cues();
    check(JSON.stringify(c.map((x) => [x.cue, x.phase, x.source])) === JSON.stringify([['next', 'tap', 'screen']]), `on-screen Next gave ${JSON.stringify(c)}`);
    check(JSON.stringify(await bindings()) === before, 'the bindings changed');
    await route(page, 'footswitch');
    metrics.learnCancelledOnLeave = true;
  });

  await step('leaving the Session Musician tab cancels a learn; bound keys on the Mixer tab emit no cue', async () => {
    const before = JSON.stringify(await bindings());
    await page.click(learnBtn('next'));
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === 'next', null, { timeout: 3000 });
    await selectTab(page, 'mixer');
    await page.waitForFunction(() => window.__session.store.get('footswitch').learning === null, null, { timeout: 3000 });
    const ls = await learnState();
    check(ls.svc === null && ls.store === null, `the learn survived leaving the tab: ${JSON.stringify(ls)}`);
    check(await page.evaluate(() => document.getElementById('footswitch').hidden), '#footswitch is not hidden on the Mixer tab');
    check(/Learning cancelled/.test(await page.textContent('#announcer')), 'leaving the tab did not announce the cancel');
    await blurAll();
    await resetCues();
    await page.keyboard.press('PageDown');
    await page.keyboard.press('KeyN');
    await page.keyboard.down('KeyV');
    await page.waitForTimeout(100);
    await page.keyboard.up('KeyV');
    await page.waitForTimeout(80);
    check((await cues()).length === 0, `bound keys on the Mixer tab gave cues ${JSON.stringify(await cues())}`);
    // Settled in Z5: the host Mixer leaves PageDown, N and V unprevented (the keyboard source is inactive).
    const keys = await page.evaluate(() => window.__keys);
    check(keys.length > 0 && keys.every((k) => !k.prevented), `keys on the Mixer tab were prevented: ${JSON.stringify(keys)}`);
    check(JSON.stringify(await bindings()) === before, 'the bindings changed');
    await selectTab(page, 'session');
    await route(page, 'footswitch');
    await blurAll();
    await resetCues();
    await page.keyboard.press('PageDown');
    await page.waitForTimeout(60);
    check(JSON.stringify((await cues()).map((x) => x.cue)) === JSON.stringify(['next']), `after returning PageDown gave ${JSON.stringify(await cues())}`);
  });

  await step('cue keys are left alone while a dialog is open; Escape closes it', async () => {
    await resetCues();
    const vampBars = '#settings wa-radio-group[name="vampBars"]';
    await page.click('#open-settings');
    await dialogShown(page, 'settings');
    const savedBars = await valueOf(page, vampBars);
    const otherBars = String(savedBars) === '4' ? '1' : '4';
    await setValue(page, vampBars, otherBars);
    // Settled in Z5: a wa-radio host takes focus from page.focus (the group gives it tabindex 0 when checked).
    await page.focus(`${vampBars} wa-radio[value="${otherBars}"]`);
    const radioFocus = await deepFocus();
    check(radioFocus.includes(`wa-radio`), `focus on the vamp radio landed on ${radioFocus}`);
    const keys0 = await page.evaluate(() => window.__keys.length);
    await page.keyboard.press('PageDown');
    await page.keyboard.press('KeyT');
    await page.keyboard.press('KeyV');
    await page.waitForTimeout(80);
    const during = await cues();
    const keys = await page.evaluate((n) => window.__keys.slice(n), keys0);
    check(during.length === 0, `keys in the open dialog gave cues ${JSON.stringify(during)}`);
    check(keys.length === 3 && keys.every((k) => !k.prevented), `keys in the dialog were prevented: ${JSON.stringify(keys)}`);
    check(String(await valueOf(page, vampBars)) === otherBars, 'the keys changed the vamp length');
    await page.keyboard.press('Escape');
    const choice = await dialogHidden(page, 'settings');
    check(choice === '', `Escape closed Settings with the choice ${JSON.stringify(choice)}`);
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
    await showCueButtons();
    await resetCues();
    await page.click('#cues wa-button[data-cue="next"]');
    await page.waitForTimeout(150);
    const click = await cues();
    check(JSON.stringify(click.map((x) => [x.cue, x.phase, x.source])) === JSON.stringify([['next', 'tap', 'screen']]), `one click gave ${JSON.stringify(click)}`);
    await resetCues();
    await page.focus('#cues wa-button[data-cue="again"]');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(150);
    const enter = await cues();
    check(JSON.stringify(enter.map((x) => [x.cue, x.phase, x.source])) === JSON.stringify([['again', 'tap', 'screen']]), `Enter gave ${JSON.stringify(enter)}`);
    await resetCues();
    await page.keyboard.press('Space');
    await page.waitForTimeout(150);
    const space = await cues();
    check(JSON.stringify(space.map((x) => [x.cue, x.phase, x.source])) === JSON.stringify([['again', 'tap', 'screen']]), `Space gave ${JSON.stringify(space)}`);
    // A held Enter auto-repeats (a second keydown of a key that is down has repeat: true) and is still one cue.
    await resetCues();
    await page.keyboard.down('Enter');
    for (let i = 0; i < 4; i++) {
      await page.waitForTimeout(40);
      await page.keyboard.down('Enter');
    }
    await page.keyboard.up('Enter');
    await page.waitForTimeout(150);
    const held = await cues();
    check(JSON.stringify(held.map((x) => [x.cue, x.phase, x.source])) === JSON.stringify([['again', 'tap', 'screen']]), `a held Enter gave ${JSON.stringify(held)}`);
    // The detail rule itself: a click event with detail ≥ 1 (a pointer click) adds nothing, even when it
    // is not paired with pointer events; detail 0 (keyboard or assistive technology) is one cue.
    await resetCues();
    await page.evaluate(() => document.querySelector('#cues wa-button[data-cue="next"]').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })));
    await page.waitForTimeout(60);
    const synthetic1 = (await cues()).length;
    await page.evaluate(() => document.querySelector('#cues wa-button[data-cue="next"]').click());   // detail 0
    await page.waitForTimeout(60);
    const synthetic0 = (await cues()).length;
    check(synthetic1 === 0 && synthetic0 === 1, `click detail 1 → ${synthetic1} cues, detail 0 → ${synthetic0 - synthetic1}`);
    await resetCues();
    await page.click('#cues wa-button[data-cue="vamp"]');
    await page.click('#cues wa-button[data-cue="out"]', { delay: 600 });   // a long mouse press is still one tap
    await page.waitForTimeout(150);
    const more = await cues();
    check(JSON.stringify(more.map((x) => [x.cue, x.phase])) === JSON.stringify([['vamp', 'tap'], ['out', 'tap']]), `vamp/out clicks gave ${JSON.stringify(more)}`);
    metrics.screenClickCues = click.length;
    metrics.screenEnterCues = enter.length;
  });

  await step('keys typed in the library filter (a wa-input) are ignored', async () => {
    await route(page, 'library');
    await page.evaluate(() => { document.getElementById('library-card').hidden = false; });
    // Focus the text field inside the wa-input: the key target is then the inner <input>.
    await page.focus('#library-filter input');
    await resetCues();
    await page.keyboard.type('nvt');
    await page.keyboard.press('PageDown');
    await page.keyboard.press('End');
    await page.keyboard.press('KeyN');
    await page.waitForTimeout(100);
    const c = await cues();
    const value = await valueOf(page, '#library-filter');
    check(c.length === 0, `typing in the filter fired ${JSON.stringify(c)}`);
    check(value === 'nvtn', `filter value ${JSON.stringify(value)}`);
    await setValue(page, '#library-filter', '');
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

  await step('hold time (blur and Enter) and Clear', async () => {
    const holdMs = () => page.evaluate(() => window.__session.services.footswitch.manager.holdMs);
    // Commit on blur (the component's change event).
    await typeInto(page, '#hold-ms', '600');
    await page.press('#hold-ms input', 'Tab');
    await page.waitForFunction(() => window.__session.services.footswitch.manager.holdMs === 600, null, { timeout: 3000 });
    check((await bindings()).holdMs === 600, 'holdMs not saved');
    // Commit on Enter: the component submits the form (its only submittable field) and the view commits.
    await typeInto(page, '#hold-ms', '700');
    await page.press('#hold-ms input', 'Enter');
    await page.waitForFunction(() => window.__session.services.footswitch.manager.holdMs === 700, null, { timeout: 3000 })
      .catch(() => {});
    check(await holdMs() === 700, `Enter did not commit the hold time (holdMs ${await holdMs()})`);
    check(page.url().includes('#session/footswitch'), `Enter in the hold time navigated: ${page.url()}`);
    // Off the step grid: refused, the field shows the stored value again.
    await typeInto(page, '#hold-ms', '705');
    await page.press('#hold-ms input', 'Tab');
    await page.waitForTimeout(100);
    check(await holdMs() === 700, `an off-step hold time was accepted (holdMs ${await holdMs()})`);
    check(await valueOf(page, '#hold-ms') === '700', `the field shows ${JSON.stringify(await valueOf(page, '#hold-ms'))} after a refused value`);
    await page.click(clearBtn('tap-tempo'));
    check((await cell(page, 'tap-tempo')).text === 'Not bound', 'Clear did not clear Tap tempo');
    check(!(await bindings()).bindings.some((b) => b.tap === 'tap-tempo' && b.source !== 'screen'), 'T still bound after Clear');
    check(await page.$eval(clearBtn('tap-tempo'), (b) => b.disabled === true), 'Clear stays enabled with nothing bound');
    await typeInto(page, '#hold-ms', '450');
    await page.press('#hold-ms input', 'Tab');
    await page.waitForFunction(() => window.__session.services.footswitch.manager.holdMs === 450, null, { timeout: 3000 });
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
    const midiRow = '#devices-rows tr[data-key="midi:Test:FS-1 Test"]';
    const row = await midiPage.$eval(midiRow, (tr) => [...tr.children].map((c) => c.textContent.trim()));
    check(row[0] === 'FS-1 Test' && row[1] === 'MIDI' && row[2] === 'Connected', `MIDI device row ${row}`);
    const badge = await midiPage.$eval(midiRow, (tr) => {
      const b = tr.querySelector('[data-field="status"] wa-tag');
      return { variant: b?.variant, status: tr.dataset.status };
    });
    check(badge.variant === 'success' && badge.status === 'Connected', `MIDI status badge ${JSON.stringify(badge)}`);
    const disconnectDesc = await innerAttr(midiPage, `${midiRow} wa-button[data-action="disconnect"]`, 'aria-description');
    check(disconnectDesc === 'FS-1 Test', `Disconnect is described as ${JSON.stringify(disconnectDesc)}`);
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
    await midiPage.click(connectBtn('midi'));
    await midiPage.waitForFunction(() => /Connected: FS-1 Test/.test(document.getElementById('announcer').textContent), null, { timeout: 3000 });
    check(await midiPage.evaluate(() => window.__fakeMidi.requests === 2), 'MIDI connect did not request access');
    // Disconnect.
    await midiPage.click(`${midiRow} wa-button[data-action="disconnect"]`);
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
      disabled: document.querySelector(`#connect wa-button[data-connect="${k}"]`).disabled === true, why: document.getElementById(w).textContent,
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
