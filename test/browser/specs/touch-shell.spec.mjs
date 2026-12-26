// The frame around the three tools on a touch screen (AGENTS.md, "Tabs and the URL" and "Phones and Tablets"):
//   node tools/run-browser-tests.mjs touch-shell
//
//  - The three names fit 390 px. In a row that is too wide the active tab stays in view, and the ends fade.
//  - The header scrolls away; an alert stays in view and leaves room.
//  - Back goes through views and tabs, closes a dialog first, and then leaves the site.
//  - Settings shows Save at once, fills a small screen, and offers what the browser can do.
//  - At twice the text size and in "About and credits" nothing is wider than the window. Switches and radios take a finger.
//  - "This device": the tier, a restart of the audio, a report without song names.

import { inViewport, noSidewaysScroll, swipe, tap } from '../touch.mjs';
import { choose, chooseOption, dialogHidden, dialogShown, openSession, selectTab, selectView, toggleDetails, wantStep } from '../wa.mjs';

export const device = ['phone', 'tablet'];
export const fakes = 'android';
export const timeout = 240;

const TITLE = 'Night Drive';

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
  const size = page.viewportSize();
  const phone = size.width < 500;
  const ready = async (p = page) => {
    await p.waitForFunction(() => window.__session?.ready, null, { timeout: 30000 });
    await p.evaluate(() => window.__session.ready);
  };
  const openSettings = async (p = page) => {
    await p.click('#open-settings');
    await dialogShown(p, 'settings');
  };
  /** What Settings says about the storage, whether it draws the meter, and whether it has the switch for computers. */
  const phoneSettings = (p = page) => p.evaluate(async () => {
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    return [document.getElementById('settings-storage-text').textContent.replace(/^[\d.,]+ \w+/, 'n'), document.getElementById('settings-storage').hidden,
      document.querySelector('#settings-form [name="pauseSeparationWhilePlaying"]') === null];
  });
  const SAVE = '#settings wa-button[data-choice="save"]';

  await openSession(page, baseURL);
  const songId = await page.evaluate(async (title) => {
    const { seedSong } = await import('/test/browser/seed.js');
    return seedSong(window.__session, { title });
  }, TITLE);

  await step('tabs', async () => {
    const row = () => page.evaluate(() => {
      const group = document.getElementById('tabs');
      const nav = group.nav.getBoundingClientRect();
      const box = (e) => e.getBoundingClientRect();
      const inside = (e) => box(e).left >= nav.left - 1 && box(e).right <= nav.right + 1;
      return {
        names: [...group.querySelectorAll(':scope > wa-tab')].filter(inside).map((t) => t.textContent.trim()),
        icons: [...group.querySelectorAll(':scope > wa-tab > wa-icon')].filter((i) => i.checkVisibility()).length,
        heights: [...group.querySelectorAll(':scope > wa-tab')].map((t) => box(t).height),
        width: group.nav.scrollWidth, room: group.nav.clientWidth, scrolled: group.nav.scrollLeft,
        activeIn: inside(group.activeTab),
        fades: group.shadowRoot.querySelectorAll('[part~="scroll-button"]').length,
      };
    });
    const all = await row();
    metrics.tabs = all;
    same([all.names, all.scrolled, all.icons, all.fades], [['Session Musician', 'Signal Chain', 'Mixer'], 0, phone ? 0 : 3, 0], `the tabs at ${size.width} px`);
    check(all.heights.every((h) => h >= 44), `a tab is lower than a finger: ${all.heights}`);
    check(await noSidewaysScroll(page), 'the page is wider than the window');
    if (!phone) return;

    // A narrow window makes the row too wide, and then a larger font its tabs: the active one, the last, stays in view.
    await tap(page, '#tabs > wa-tab[panel="mixer"]');
    await page.setViewportSize({ width: 320, height: 700 });
    await page.waitForFunction(() => document.getElementById('tabs').shadowRoot.querySelector('[part~="scroll-button"]'), null, { timeout: 5000 });
    await page.waitForTimeout(300);
    const narrow = await row();
    check(narrow.activeIn && narrow.scrolled > 0, `the tabs at 320 px: ${JSON.stringify(narrow)}`);
    await page.addStyleTag({ content: 'html { font-size: 150% }' });
    await page.waitForTimeout(300);
    const large = await row();
    metrics.tabsLarge = large;
    check(large.activeIn && large.scrolled > 0 && large.fades === 2, `the tabs in a large font at 320 px: ${JSON.stringify(large)}`);
    check(await noSidewaysScroll(page), 'the page is wider than 320 px in a large font');
    check(await page.evaluate(() => scrollY) === 0, 'keeping a tab in view moved the page');
    // Over the fade a finger meets the tab, not a button.
    same(await page.evaluate(() => {
      const nav = document.getElementById('tabs').nav.getBoundingClientRect();
      return document.elementFromPoint(nav.left + 4, nav.top + nav.height / 2)?.localName;
    }), 'wa-tab', 'what lies under the faded end');
    // A row that the user has moved stays there when only the panel below it grows.
    same(await page.evaluate(async () => {
      const group = document.getElementById('tabs');
      group.nav.scrollLeft = 0;
      group.querySelector(':scope > wa-tab-panel[name="mixer"]').style.paddingBlockEnd = '40px';
      await new Promise((resolve) => { setTimeout(resolve, 200); });
      return group.nav.scrollLeft;
    }), 0, 'the place of the moved row after the panel grew');
    await page.setViewportSize(size);
    await openSession(page, baseURL);
  });

  await step('header and alerts', async () => {
    if (phone) await page.setViewportSize({ width: 844, height: 390 });
    check(await inViewport(page, 'wa-page > header'), 'the header does not show at the top of the page');
    await page.evaluate(async () => {
      const { EV, emit } = await import('/js/contracts/events.js');
      emit(window.__session.bus, EV.ERROR, { message: 'Spec sound lost. Reload the page.', detail: 'line\n'.repeat(80), fatal: false });
      document.getElementById('app').style.minBlockSize = '200vh';
    });
    await page.locator('#alerts wa-details').evaluate((d) => { d.open = true; });
    await swipe(page, { x: 60, y: page.viewportSize().height - 40 }, { x: 60, y: 20 });
    await swipe(page, { x: 60, y: page.viewportSize().height - 40 }, { x: 60, y: 20 });
    const r = await page.evaluate(() => {
      const alerts = document.getElementById('alerts').getBoundingClientRect();
      return { header: document.querySelector('wa-page > header').getBoundingClientRect().bottom, top: Math.round(alerts.top), share: alerts.height / innerHeight, scrolled: scrollY };
    });
    metrics.header = r;
    check(r.scrolled > 100 && r.header <= 0, `the header stays while the page scrolls: ${JSON.stringify(r)}`);
    check(r.top === 0 && r.share > 0.1 && r.share <= 0.41, `the alert does not stay in view within 40 % of the window: ${JSON.stringify(r)}`);
    check(await inViewport(page, '#alerts wa-button[data-action="reload"]'), 'the button for the reload is not in view');
    await page.setViewportSize(size);
    await page.evaluate(() => document.querySelector('#alerts wa-button[data-action="dismiss-alert"]').click());
  });

  await step('large text', async () => {
    if (!phone) return;
    /** The buttons and texts that end outside the window, in the part of the page that shows. */
    const cut = (root) => page.evaluate((s) => [...document.querySelectorAll(`${s} :is(wa-button, h2, code)`)].filter((e) => {
      const r = e.getBoundingClientRect();
      return e.checkVisibility() && !e.closest('wa-scroller') && (r.left < 0 || r.right > document.documentElement.clientWidth || e.shadowRoot?.querySelector('button')?.scrollWidth > r.width + 1);
    }).map((e) => e.id || e.textContent.trim() || e.dataset.action), root);
    await page.setViewportSize({ width: 320, height: 568 });
    await toggleDetails(page, '#about', true);
    same([await cut('#about'), await noSidewaysScroll(page)], [[], true], '"About and credits" at 320 px: outside the window, and whether the page fits');
    await toggleDetails(page, '#about', false);
    // A phone of 390 px at 200 %.
    await page.setViewportSize({ width: 195, height: 332 });
    for (const view of ['footswitch', 'bench']) {
      await selectView(page, view);
      same([await cut(`#${view}`), await noSidewaysScroll(page)], [[], true], `${view} at 195 px: outside the window, and whether the page fits`);
    }
    await selectTab(page, 'signal-chain');
    await page.evaluate(() => [...document.querySelectorAll('#add-dropdown wa-dropdown-item')].find((i) => i.textContent.includes('Equalization')).click());
    await page.waitForSelector('#effects-container wa-card');
    same([await cut('#chain'), await noSidewaysScroll(page)], [[], true], 'Signal Chain at 195 px: outside the window, and whether the page fits');
    await page.click('#effects-container wa-button[data-action="delete"]');
    await page.setViewportSize(size);
    await openSession(page, baseURL);
  });

  await step('Back', async () => {
    const at = () => page.evaluate(() => [location.hash, ['library', 'play', 'footswitch', 'bench'].find((id) => !document.getElementById(id).hidden) ?? null,
      document.getElementById('tabs').active, window.__session.services.session.loaded]);
    await page.goto(new URL('robots.txt', baseURL).href);
    const start = await page.evaluate(() => history.length);
    await page.goto(baseURL);
    await ready();
    const row = `#library-rows tr[data-song-id="${songId}"]`;
    await tap(page, `${row} wa-button[data-action="open"]`);
    await page.waitForFunction(() => window.__session.services.session.loaded && !document.getElementById('play').hidden, null, { timeout: 20000 });
    same(await at(), ['#session/play', 'play', 'session', true], 'the opened song');
    await tap(page, '#session-views > wa-tab[panel="play"]');
    same(await page.evaluate(() => history.length) - start, 2, 'entries after the page and one view');

    await page.goBack();
    same(await at(), ['#session/library', 'library', 'session', true], 'Back from Play');
    await page.goForward();
    await tap(page, '#tabs > wa-tab[panel="mixer"]');
    same(await at(), ['#mixer', null, 'mixer', true], 'the Mixer');
    await page.goBack();
    same(await at(), ['#session/play', 'play', 'session', true], 'Back from the Mixer');

    await openSettings();
    await page.goBack();
    same(await dialogHidden(page, 'settings'), '', 'the choice after Back in Settings');
    same(await at(), ['#session/play', 'play', 'session', true], 'the page behind Settings after Back');
    await page.goForward();
    same(await at(), ['#mixer', null, 'mixer', true], 'the entry ahead after Back in Settings');
    await page.goBack();
    await page.goBack();
    same(await at(), ['#session/library', 'library', 'session', true], 'the entry behind after Back in Settings');
    await page.goBack();
    check(new URL(page.url()).pathname === '/robots.txt', `Back again does not leave the site: ${page.url()}`);
    await openSession(page, baseURL);
  });

  await step('settings', async () => {
    const box = () => page.evaluate(() => {
      const r = document.getElementById('settings').shadowRoot.querySelector('dialog').getBoundingClientRect();
      return [r.width, r.height].map(Math.round);
    });
    for (const [width, height] of phone ? [[844, 390], [390, 844]] : [[1024, 768]]) {
      await page.setViewportSize({ width, height });
      await openSettings();
      check(await inViewport(page, SAVE), `Save is out of view at ${width}x${height}`);
      const got = await box();
      if (phone) same(got, [width, height], 'the size of Settings');
      else check(got[0] < 600 && got[1] < height, `Settings fills a tablet: ${got}`);
      const wide = await page.evaluate(() => {
        const body = document.getElementById('settings').shadowRoot.querySelector('[part~="body"]');
        return body.scrollWidth - body.clientWidth;
      });
      check(wide <= 0, `Settings scrolls sideways at ${width}x${height} by ${wide} px`);
      // A finger beside the controls or at the edge closes nothing.
      await page.touchscreen.tap(4, height / 2);
      await page.waitForTimeout(300);
      check(await page.evaluate(() => document.getElementById('settings').open), 'a touch at the edge closed Settings');
      await choose(page, 'settings', 'cancel');
    }
    await page.setViewportSize(size);

    // Steadier sound: kept, and applied without a reload.
    await page.evaluate(() => {
      window.__restarts = 0;
      window.__session.services.session.restartAudio = async () => { window.__restarts++; return true; };
    });
    await openSettings();
    await tap(page, '#steady-audio [part~="control"]');
    await choose(page, 'settings', 'save');
    same(await page.evaluate(() => [window.__session.settings.get('audioBuffer'), window.__restarts, document.getElementById('confirm-dialog').open]), ['steady', 1, false], 'steadier sound');
    await openSettings();
    same(await page.$eval('#steady-audio', (s) => s.checked), true, 'the switch the next time');
    same(await phoneSettings(), ['n used.', true, true], 'Storage and Performance on Android');
    const rows = await page.evaluate(() => [...document.querySelectorAll('#settings-form :is(wa-switch, wa-radio)')].filter((e) => e.checkVisibility())
      .map((e) => [e.textContent.trim(), Math.round((e.shadowRoot.querySelector('[part~="switch"]') ?? e).getBoundingClientRect().height)]));
    check(rows.length > 6 && rows.every(([, height]) => height >= 44), `rows lower than a finger: ${JSON.stringify(rows)}`);
    await tap(page, '#steady-audio [part~="control"]');
    await choose(page, 'settings', 'save');
    same(await page.evaluate(() => [window.__session.settings.get('audioBuffer'), window.__restarts]), ['fast', 2], 'back to the short delay');
  });

  await step('this device', async () => {
    const said = (id) => page.textContent(`#settings output[for="${id}"]`);
    await openSettings();
    await page.evaluate(() => {
      navigator.clipboard.writeText = async (text) => { window.__copied = text; };
      window.__session.services.session.restartAudio = async () => window.__restart;
      window.__restart = true;
    });
    same(await said('restart-audio'), 'Sound is late or gone?', 'the line beside Restart audio');
    await page.click('#restart-audio');
    await page.waitForFunction(() => /was restarted/.test(document.querySelector('output[for="restart-audio"]').textContent), null, { timeout: 5000 });
    await page.evaluate(() => { window.__restart = false; });
    await page.click('#restart-audio');
    await page.waitForFunction(() => /could not be/.test(document.querySelector('output[for="restart-audio"]').textContent), null, { timeout: 5000 });

    await page.evaluate(async (title) => {
      const { EV, emit } = await import('/js/contracts/events.js');
      emit(window.__session.bus, EV.ERROR, { message: `Could not open “${title}”: spec fault`, fatal: false });
    }, TITLE);
    await page.click('#copy-report');
    await page.waitForFunction(() => window.__copied, null, { timeout: 5000 });
    const report = await page.evaluate(() => window.__copied);
    metrics.report = report.split('\n').slice(0, 7);
    check(/Browser: Mozilla.*Android/.test(report) && /"tier":"mid"/.test(report) && /"choice":"auto"/.test(report) && report.includes('spec fault'), `the report: ${report.slice(0, 900)}`);
    check(!report.includes(TITLE), 'the report names a song');
    check((await said('copy-report')).startsWith('Copied.'), `after a copy: ${await said('copy-report')}`);
    await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new DOMException('no', 'NotAllowedError'); }; });
    await page.click('#copy-report');
    await page.waitForFunction(() => /did not allow/.test(document.querySelector('output[for="copy-report"]').textContent), null, { timeout: 5000 });

    await chooseOption(page, '#this-device', 'phone');
    await page.click(SAVE);
    await dialogShown(page, 'confirm-dialog');
    await page.evaluate(() => { window.__old = true; });
    await page.click('#confirm-dialog wa-button[data-choice="ok"]');
    await page.waitForFunction(() => !window.__old && window.__session?.ready, null, { timeout: 30000 });
    await ready();
    const tier = () => page.evaluate(async () => (await import('/shared/device.js')).getDevice().tier);
    same(await tier(), 'low', 'the tier after the choice of Phone');
    await openSettings();
    same([await page.$eval('#this-device', (s) => s.value), await said('restart-audio')], ['phone', 'Sound is late or gone?'], 'Settings after the reload');
    await chooseOption(page, '#this-device', 'auto');
    await page.click(SAVE);
    await dialogShown(page, 'confirm-dialog');
    await choose(page, 'confirm-dialog', 'cancel');
    same(await page.evaluate(() => localStorage.getItem('equalization.device')), null, 'the stored choice after Automatic');
  });

  await step('settings on an iPhone', async () => {
    if (!phone) return;
    const context = await launch({ device: 'phone', fakes: 'ios', contextOptions: { baseURL } });
    const p = context.pages()[0] ?? await context.newPage();
    await openSession(p, baseURL);
    await openSettings(p);
    await toggleDetails(p, '#settings-form wa-details[summary="Advanced"]', true);
    same(await p.evaluate(() => ({
      output: document.querySelector('#settings-form [name="sinkId"]') === null && document.getElementById('settings-form').textContent.includes('The device chooses the output.'),
      block: document.querySelector('#settings-form [name="renderSize"], #settings-form [data-action="reload"]') === null,
      steady: document.getElementById('steady-audio').checkVisibility(),
    })), { output: true, block: true, steady: false }, 'what an iPhone cannot set');
    check(await noSidewaysScroll(p), 'the page is wider than the window');
    same(await phoneSettings(p), ['n used.', true, true], 'Storage and Performance on an iPhone');
    await choose(p, 'settings', 'save');
    same(await p.evaluate(() => window.__session.settings.get('sinkId')), '', 'the output after Save');
    await context.close();
  });

  return { ok: failures.length === 0, failures, metrics };
};
