// The Play view on a music stand (ARCHITECTURE.md §15.7), with real touch events on a phone and a tablet:
// node tools/run-browser-tests.mjs touch-play
//
//  - The dock: Play and the four cues are in the window at every scroll position of five window sizes, at least 48 px
//    large. Nothing but the row of sections scrolls sideways, and no control that takes the focus lies under the dock.
//  - Messages at the top leave the dock in the window and hide no control that takes the focus. In a window that the dock
//    would fill, as at twice the text size, it scrolls with the page.
//  - The buttons for fingers: Play three times, loop here, my part, Previous, Tap tempo, steps by a bar and of the tempo.
//  - A scrub names the beat where the seek will land. One that the browser cancels leaves nothing behind.
//  - F♯m7 and C♯m7, two beats each, both show in the chord strip of a phone.
//  - The sections stand in one row on a phone and scroll by themselves. The Stems fit without scrolling.
//  - Nothing is drawn outside the window.
//  - What the system does to the sound, the song of the last visit and the offer of a larger buffer. Stand-ins take the
//    place of the parts of the session that do these things.
//
// No models: two short songs are seeded straight into storage.

import { innerAttr, openSession, openSong, selectView, wantStep } from '../wa.mjs';
import { drag, inViewport, noPageScroll, noSidewaysScroll, pointOf, swipe, tap } from '../touch.mjs';

export const device = ['phone', 'tablet'];
export const timeout = 300;

const SIZES = { phone: [[320, 568], [390, 714], [844, 340]], tablet: [[768, 950], [1024, 700]] };
const DOCK = '#cue-play, #cue-buttons wa-button';
const cueButton = (cue) => `wa-button[data-cue="${cue}"]`;

export default async ({ page, baseURL, log, device: on }) => {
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
  const phone = on === 'phone';
  const upright = SIZES[on][phone ? 1 : 0];
  const size = async ([width, height]) => {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(300);
  };
  const scrollTo = (y) => page.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), y);
  const scrollY = () => page.evaluate(() => Math.round(window.scrollY));
  const text = (selector) => page.evaluate((s) => document.querySelector(s).textContent.trim(), selector);
  const disabled = (selector) => page.evaluate((s) => document.querySelector(s).disabled, selector);
  /** The place that is heard, the texts of the three Play buttons, and the jumps since the last look. */
  const song = () => page.evaluate(() => {
    const s = window.__session.services.session;
    const at = s.position();
    return { x: at.x, state: at.state, play: ['play-pause', 'cue-play', 'mini-play'].map((id) => document.getElementById(id).textContent.trim()), seeks: window.__seeks.splice(0) };
  });
  const near = (x) => page.waitForFunction((want) => Math.abs(window.__session.services.session.position().x - want) < 0.02, x, { timeout: 3000 });
  const pause = async () => {
    await page.evaluate(() => window.__session.services.session.pause());
    await page.waitForFunction(() => window.__session.services.session.position().state === 'paused', null, { timeout: 5000 });
  };
  /** Stand still at x. */
  const stand = async (x) => {
    if (await page.evaluate(() => window.__session.services.session.playing)) await pause();
    await page.evaluate((to) => window.__session.services.session.seek(to), x);
    await near(x);
    await page.evaluate(() => new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(done)); })); // drawn
    await song();
  };
  const playFrom = async (x) => {
    await stand(x);
    await page.evaluate(() => window.__session.services.session.play());
    await page.waitForFunction((from) => {
      const at = window.__session.services.session.position();
      return at.state === 'playing' && at.x > from + 0.1;
    }, x, { timeout: 10000 });
  };

  await size(upright);
  await openSession(page, baseURL, 'library');
  /** @type {string[]} */
  const [first, second] = await page.evaluate(async () => {
    const { seedSong } = await import('/test/browser/seed.js');
    const { readJson, writeJson } = await import('/js/storage/opfs.js');
    const { songPaths } = await import('/js/storage/song-store.js');
    const ctx = window.__session;
    ctx.settings.set('countIn', false);
    const ids = [await seedSong(ctx, { title: 'On the Stand' }), await seedSong(ctx, { title: 'The Next One' })];
    // Four chords of two beats, in A major.
    const path = songPaths(ids[0]).analysis;
    const analysis = await readJson(path);
    analysis.key = { ...analysis.key, tonic: 9 };
    analysis.chords.segments = Array.from({ length: 32 }, (_, i) => ({ start: i, end: i + 1, label: ['F#:min7', 'C#:min7', 'D', 'E'][i % 4] }));
    await writeJson(path, analysis);
    // What the announcer says, and where the session is told to go.
    window.__said = [];
    const out = document.getElementById('announcer');
    new MutationObserver(() => { if (out.textContent) window.__said.push({ t: performance.now(), text: out.textContent }); })
      .observe(out, { childList: true, characterData: true, subtree: true });
    window.__seeks = [];
    const { session } = ctx.services;
    const seek = session.seek.bind(session);
    session.seek = (x, o) => { window.__seeks.push(x); return seek(x, o); };
    session.addEventListener('loading', () => requestAnimationFrame(() => {
      const status = document.getElementById('play-status');
      const box = status.getBoundingClientRect();
      window.__loading = { text: status.textContent, seen: document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === status };
    }));
    return ids;
  });

  /** What `#play-status` said while the last song loaded, and whether nothing hid it. */
  const loading = () => page.evaluate(() => window.__loading);

  await step('a song that opens brings its status and the transport to the top', async () => {
    const top = () => page.evaluate(() => Math.round(document.getElementById('transport').getBoundingClientRect().top));
    await openSong(page, first);
    check(await inViewport(page, '#chord-strip') && (await top()) < 200, `the first song: the transport is at ${await top()}`);
    check((await loading()).seen && (await loading()).text === 'Loading “On the Stand”…', `while the first song loads: ${JSON.stringify(await loading())}`);
    await scrollTo(9999);
    check((await top()) < 0, 'the page did not scroll');
    await page.evaluate((id) => window.__session.services.session.open(id), second);
    check(await inViewport(page, '#chord-strip') && (await top()) >= 0, `the second song: the transport is at ${await top()}`);
    check((await loading()).seen && (await loading()).text === 'Loading “The Next One”…', `while the second song loads: ${JSON.stringify(await loading())}`);
  });
  await page.evaluate((id) => window.__session.services.session.open(id), first);
  await page.waitForFunction(() => window.__session.services.session.loaded && window.__session.services.session.peaks, null, { timeout: 30000 });
  await page.evaluate(() => { location.hash = '#session/play'; });
  await page.waitForFunction(() => !document.getElementById('play').hidden);

  for (const window_ of SIZES[on]) {
    const name = window_.join('x');
    await step(`layout ${name}`, async () => {
      await size(window_);
      const r = await page.evaluate(async (dock) => {
        const buttons = [...document.querySelectorAll(dock)].map((b) => b.shadowRoot.querySelector('[part~="button"]'));
        const outside = [];
        const end = document.documentElement.scrollHeight - innerHeight;
        for (let y = 0; ; y = Math.min(end, y + 40)) {
          scrollTo({ top: y, behavior: 'instant' });
          await new Promise((done) => { requestAnimationFrame(done); });
          for (const b of buttons) {
            const box = b.getBoundingClientRect();
            if (box.top < 0 || box.left < 0 || box.bottom > innerHeight || box.right > document.documentElement.clientWidth) outside.push([y, b.textContent.trim(), Math.round(box.top)]);
          }
          if (y === end) break;
        }
        // Everything that scrolls sideways, in shadow roots too.
        const sideways = [];
        const look = (root) => {
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) look(el.shadowRoot);
            if (el.scrollWidth > el.clientWidth + 1 && ['auto', 'scroll'].includes(getComputedStyle(el).overflowX)) sideways.push(el.id || (el.getRootNode().host?.localName ?? el.localName));
          }
        };
        look(document.getElementById('play'));
        const boxes = buttons.map((b) => b.getBoundingClientRect());
        return {
          end, outside: outside.slice(0, 5), sideways,
          targets: boxes.map((b) => [Math.round(b.width), Math.round(b.height)]),
          cut: buttons.filter((b) => b.scrollWidth > b.clientWidth + 1).length,
          rows: new Set(boxes.slice(1).map((b) => Math.round(b.top))).size,
          sameHeight: Math.abs(boxes[0].bottom - boxes[4].bottom) < 2 && Math.abs(boxes[0].top - boxes[1].top) < 2,
        };
      }, DOCK);
      metrics[`layout ${name}`] = r;
      check(r.end > 500 && !r.outside.length, `${name}: dock buttons outside the window at [scroll, button, top] ${JSON.stringify(r.outside)}`);
      check(r.targets.length === 5 && r.targets.every(([w, h]) => w >= 48 && h >= 48) && !r.cut, `${name}: dock buttons of ${JSON.stringify(r.targets)}, ${r.cut} with a cut text`);
      check(r.rows === (window_[0] < 640 ? 2 : 1) && r.sameHeight, `${name}: the cues stand in ${r.rows} rows, Play as high as they: ${r.sameHeight}`);
      check(await noSidewaysScroll(page), `${name}: the page is wider than the window`);
      check(r.sideways.every((id) => id === 'section-list'), `${name}: scrolls sideways: ${r.sideways}`);

      // Every control, one after the other, as a keyboard, a switch or a screen reader walks through them.
      await page.evaluate(() => { scrollTo({ top: 0, behavior: 'instant' }); document.getElementById('play-title').focus({ preventScroll: true }); });
      const walked = [];
      for (;;) {
        await page.keyboard.press('Tab');
        await page.waitForTimeout(30);
        const at = await page.evaluate(() => {
          const host = document.activeElement;
          if (!host?.closest('#play')) return null;
          let el = host;
          while (el.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
          const box = el.getBoundingClientRect();
          const dock = document.getElementById('cues').getBoundingClientRect();
          const covered = !host.closest('#cues') && box.right > dock.left && box.left < dock.right && box.bottom > dock.top && box.top < dock.bottom;
          return { id: host.id || host.dataset.cue || host.dataset.tempo || host.textContent.trim().slice(0, 20), covered, top: Math.round(box.top), bottom: Math.round(box.bottom) };
        });
        if (!at || walked.length > 100) break;
        walked.push(at);
      }
      const ids = walked.map((w) => w.id);
      metrics[`tabbed ${name}`] = walked.length;
      check(['cue-play', 'next', 'bar-forward', 'loop-here', 'tap-tempo', 'section-0', '5', 'mix-mute-drums', 'improvise'].every((id) => ids.includes(id)), `${name}: Tab went to ${ids}`);
      const bad = walked.filter((w) => w.covered || w.top < 0 || w.bottom > window_[1]);
      check(!bad.length, `${name}: controls with the focus under the dock or outside the window: ${JSON.stringify(bad)}`);
    });
  }

  await step('two messages: the dock stays in the window, and the focus comes out from under them', async () => {
    const send = (type, detail) => page.evaluate(([t, d]) => window.__session.bus.dispatchEvent(new CustomEvent(t, { detail: d })), [type, detail]);
    for (const thing of ['place in the song', 'second message']) await send('error', { message: `The spec lost its ${thing}.`, detail: 'more', fatal: false });
    for (const window_ of SIZES[on]) {
      const name = window_.join('x');
      await size(window_);
      await scrollTo(0);
      const out = await page.evaluate((dock) => [...document.querySelectorAll(dock)].map((b) => b.getBoundingClientRect())
        .filter((b) => b.top < 0 || b.bottom > innerHeight).map((b) => [Math.round(b.top), Math.round(b.bottom)]), DOCK);
      check(!out.length, `${name}: dock buttons outside the window at the top of the page: ${JSON.stringify(out)}`);
      for (const [key, from] of [['Tab', '#play-title'], ['Shift+Tab', '#follow-lead']]) {
        await page.keyboard.press('Shift');
        await page.locator(from).evaluate((el) => { el.scrollIntoView({ block: 'center', behavior: 'instant' }); el.focus({ preventScroll: true }); });
        const covered = [];
        let walked = 0;
        for (; walked < 100; walked++) {
          await page.keyboard.press(key);
          await page.waitForTimeout(30);
          const at = await page.evaluate(() => {
            const host = document.activeElement;
            if (!host?.closest('#play')) return null;
            let el = host;
            while (el.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
            const box = el.getBoundingClientRect();
            return { id: host.id || host.textContent.trim().slice(0, 20), top: Math.round(box.top), under: box.top + box.height / 2 < document.getElementById('alerts').getBoundingClientRect().bottom };
          });
          if (!at) break;
          if (at.under) covered.push(at);
        }
        check(walked > 20 && !covered.length, `${name}, ${key}: ${walked} controls, under the messages ${JSON.stringify(covered)}`);
      }
    }
    await page.evaluate(() => document.getElementById('alerts').replaceChildren());
  });

  await step('a window that the dock would fill', async () => {
    if (!phone) return;
    // What these phones have left at 200, 175 and 175 % zoom.
    for (const window_ of [[195, 332], [183, 325], [482, 194]]) {
      const name = window_.join('x');
      await size(window_);
      const hidden = await page.evaluate(async () => {
        const wanted = new Set(['#position', '#play-pause', '#section-list wa-button', '#tempo', '#loop', '#mix-mute-guitar', '#follow-toggle', '#cue-play', '[data-cue="next"]']);
        const end = document.documentElement.scrollHeight - innerHeight;
        for (let y = 0; wanted.size; y = Math.min(end, y + 12)) {
          scrollTo({ top: y, behavior: 'instant' });
          for (const s of wanted) {
            const el = document.querySelector(s);
            const box = el.getBoundingClientRect();
            const hit = document.elementFromPoint(Math.min(box.x + box.width / 2, innerWidth - 1), box.y + box.height / 2);
            if (hit && (el === hit || el.contains(hit))) wanted.delete(s);
          }
          if (y === end) break;
        }
        return [...wanted];
      });
      check(!hidden.length, `${name}: never in reach of a finger: ${hidden}`);
      const from = await pointOf(page, cueButton('next'));
      const y = await scrollY();
      await swipe(page, from, { x: from.x, y: from.y - 100 });
      check((await scrollY()) > y, `${name}: a swipe from a cue does not move the page`);
    }
    await size(upright);
  });

  // focus() without its scroll stands for WebKit, which leaves a wa-select where it is.
  await step('a select that takes the focus behind the dock comes out', async () => {
    for (const window_ of SIZES[on]) {
      await size(window_);
      await page.keyboard.press('Shift');
      const covered = await page.evaluate(async () => {
        const frame = () => new Promise((done) => { requestAnimationFrame(done); });
        const under = (el) => el.getBoundingClientRect().bottom > document.getElementById('cues').getBoundingClientRect().top;
        const out = [];
        for (const id of ['count-in-bars', 'loop-from', 'loop-to']) {
          const el = document.getElementById(id);
          document.activeElement.blur();
          const dock = document.getElementById('cues').getBoundingClientRect();
          scrollBy({ top: el.getBoundingClientRect().top - dock.top - 20, behavior: 'instant' });
          await frame();
          const before = under(el);
          el.focus({ preventScroll: true });
          await frame();
          out.push([id, before, under(el)]);
        }
        return out;
      });
      check(covered.every(([, before, after]) => before && !after), `${window_.join('x')}: under the dock before and after the focus: ${JSON.stringify(covered)}`);
    }
  });

  await step('a tap on a control half under the dock works and leaves the page', async () => {
    await size(upright);
    const state = () => page.evaluate(() => [window.__session.store.get('transport').tempoPct, window.__session.store.get('countIn').enabled].join());
    for (const [target, want] of [['[data-tempo="5"]', '105,false'], ['#count-in', '105,true']]) {
      const at = await page.evaluate(async (s) => {
        const box = () => document.querySelector(s).getBoundingClientRect();
        scrollBy({ top: box().top + box().height / 2 - document.getElementById('cues').getBoundingClientRect().top, behavior: 'instant' });
        await new Promise((done) => { setTimeout(done, 200); });
        return { x: box().x + 12, y: box().y + 6 };
      }, target);
      const still = await noPageScroll(page, () => tap(page, at));
      check(still && (await state()) === want, `${target}: tempo and count-in ${await state()}, the page stood still: ${still}`);
    }
    await page.evaluate(() => { const { session } = window.__session.services; session.setTempo(100); session.setCountIn({ enabled: false }); });
  });

  await step('Play three times, and beside Settings only while another view shows', async () => {
    check(await page.getByRole('heading', { name: 'Cues', exact: true }).count() === 1, 'no heading leads to the dock');
    await size(upright);
    await stand(2);
    check(!(await page.evaluate(() => document.getElementById('mini-play').checkVisibility())), 'Play beside Settings shows on the Play view');
    await scrollTo(1500);
    await tap(page, '#cue-play');
    await page.waitForFunction(() => window.__session.services.session.position().state === 'playing', null, { timeout: 5000 });
    check((await song()).play.join() === 'Pause,Pause,Pause', `the Play buttons say ${(await song()).play}`);
    check(/^(Verse 1, bar [1-4] of 4)$/.test(await text('#cue-status')) || /^Intro, bar 2 of 2$/.test(await text('#cue-status')), `the status line says "${await text('#cue-status')}"`);
    await tap(page, '#session-views > wa-tab[panel="library"]');
    await page.waitForFunction(() => document.getElementById('play').hidden);
    check(await page.evaluate(() => document.getElementById('mini-play').checkVisibility()), 'no Play beside Settings on the Songs view');
    await tap(page, '#mini-play');
    await page.waitForFunction(() => window.__session.services.session.position().state === 'paused', null, { timeout: 5000 });
    check((await song()).play.join() === 'Play,Play,Play', `the Play buttons say ${(await song()).play} after a pause`);
    await selectView(page, 'play');
    check(!(await page.evaluate(() => document.getElementById('mini-play').checkVisibility())), 'Play beside Settings stayed');
  });

  await step('status line: the cue, else the band, else the place', async () => {
    await stand(8.1);
    check((await text('#cue-status')) === 'Verse 1, bar 3 of 4', `at 8.1 s: "${await text('#cue-status')}"`);
    const said = await page.evaluate(async () => {
      const { store } = window.__session;
      const [cues, improv] = [store.get('cues'), store.get('improv')];
      const lines = [];
      for (const [path, value] of [
        ['improv', { ...improv, enabled: true, lastDecision: 'Band: repeating the solo section' }],
        ['cues', { ...cues, status: 'Next: Chorus, lands at bar 7' }],
        ['cues', cues],
        ['improv', improv],
      ]) {
        store.set(path, value);
        await new Promise((done) => { setTimeout(done); });
        lines.push(document.getElementById('cue-status').textContent);
      }
      return lines;
    });
    check(said.join('|') === 'Band: repeating the solo section|Next: Chorus, lands at bar 7|Band: repeating the solo section|Verse 1, bar 3 of 4', `the status line went ${said}`);
  });

  await step('quick keys', async () => {
    await stand(5);
    await tap(page, '#loop-here');
    const loop = await page.evaluate(() => window.__session.store.get('loop'));
    check(loop.enabled && loop.fromSection === 1 && loop.toSection === 1 && (await innerAttr(page, '#loop-here', 'aria-pressed')) === 'true', `Loop here: ${JSON.stringify(loop)}`);
    await tap(page, '#loop-here');
    check(!(await page.evaluate(() => window.__session.store.get('loop').enabled)) && (await innerAttr(page, '#loop-here', 'aria-pressed')) === 'false', 'Loop here again');

    // From another section the button moves the loop there.
    await tap(page, '#loop-here');
    await page.evaluate(() => window.__session.services.session.seekToSection(2));
    await page.waitForFunction(() => document.getElementById('loop-here').shadowRoot.querySelector('button').getAttribute('aria-pressed') === 'false', null, { timeout: 5000 });
    await tap(page, '#loop-here');
    const moved = await page.evaluate(() => window.__session.store.get('loop'));
    check(moved.enabled && moved.fromSection === 2 && moved.toSection === 2 && (await innerAttr(page, '#loop-here', 'aria-pressed')) === 'true', `Loop here in the next section: ${JSON.stringify(moved)}`);
    await tap(page, '#loop-here');

    const guitar = () => page.evaluate(() => window.__session.store.get('mix').guitar.mute);
    check((await guitar()) && (await innerAttr(page, '#part-mute', 'aria-pressed')) === 'false', 'your part does not start muted');
    await tap(page, '#part-mute');
    check(!(await guitar()) && (await innerAttr(page, '#part-mute', 'aria-pressed')) === 'true', 'My part did not bring your part back');
    await tap(page, '#part-mute');
    check(await guitar(), 'My part again');

    await page.evaluate(() => {
      window.__cues = [];
      window.__session.bus.addEventListener('cue', (e) => window.__cues.push(`${e.detail.cue} ${e.detail.phase} ${e.detail.source}`));
    });
    for (const cue of ['previous', 'tap-tempo', 'next']) await tap(page, cueButton(cue));
    const cues = await page.evaluate(() => window.__cues);
    metrics.cues = cues;
    check(['previous', 'tap-tempo', 'next'].every((c) => cues.filter((q) => q.startsWith(`${c} tap`)).length === 1), `one touch each on three cue buttons: ${cues}`);

    // Follow mode takes the tempo, and without headphones your part.
    const follow = (enabled) => page.evaluate((v) => { const { store } = window.__session; store.set('follow', { ...store.get('follow'), enabled: v }); }, enabled);
    await follow(true);
    check((await disabled(cueButton('tap-tempo'))) && (await disabled('#part-mute')) && !(await disabled('#loop-here')), 'Tap tempo and My part in Follow mode without headphones');
    await page.evaluate(() => window.__session.settings.set('headphones', true));
    check((await disabled(cueButton('tap-tempo'))) && !(await disabled('#part-mute')), 'Tap tempo and My part in Follow mode with headphones');
    await page.evaluate(() => window.__session.settings.set('headphones', false));
    await follow(false);
    check(!(await disabled(cueButton('tap-tempo'))) && !(await disabled('#part-mute')), 'Tap tempo and My part after Follow mode');
  });

  await step('steps by a bar', async () => {
    await stand(5);
    for (const [button, x] of [['#bar-forward', 6], ['#bar-forward', 8], ['#bar-back', 6], ['#bar-back', 4]]) {
      await tap(page, button);
      await near(x).catch(async () => check(false, `${button} should go to ${x}, the song is at ${(await song()).x}`));
    }
    // After a finger the arrows are a pedal's; Tab gives them to the slider.
    await page.keyboard.press('Tab');
    await page.focus('#position [role="slider"]');
    for (const [key, x] of [['ArrowRight', 6], ['ArrowUp', 8], ['ArrowLeft', 6], ['ArrowDown', 4]]) {
      await page.keyboard.press(key);
      await near(x).catch(async () => check(false, `${key} should go to ${x}, the song is at ${(await song()).x}`));
    }
    await stand(1);
    await tap(page, '#bar-back');
    check(!(await song()).seeks.length, 'a step back from the first bar');

    // While the band plays, each press counts from where the last one goes.
    await playFrom(4);
    await song();
    await page.evaluate(() => { for (let i = 0; i < 3; i++) document.getElementById('bar-forward').click(); });
    const jumped = (await song()).seeks;
    check(jumped.join() === '6,8,10', `three quick steps while the song plays go to ${jumped}`);
    await page.waitForFunction(() => window.__session.services.session.position().x >= 10, null, { timeout: 1500 }).catch(async () => check(false, `after them the song is at ${(await song()).x}`));
    await page.waitForTimeout(300);
    await tap(page, '#bar-forward');
    const last = await song();
    check(last.seeks.length === 1 && last.seeks[0] === 2 * Math.floor(last.x / 2) + 2 || last.x >= last.seeks[0], `a step after they were heard: ${JSON.stringify(last)}`);
    // As fast as a hand taps, the first jumps are heard while the next are on their way.
    for (const ms of [350, 450]) {
      await playFrom(4);
      await page.evaluate(async (gap) => {
        for (let i = 0; i < 4; i++) {
          document.getElementById('bar-forward').click();
          await new Promise((done) => { setTimeout(done, gap); });
        }
      }, ms);
      const { seeks } = await song();
      check(seeks.join() === '6,8,10,12', `four steps ${ms} ms apart go to ${seeks}`);
    }
    // Bluetooth plays a jump later than the app makes it: a step in between counts from its target too.
    await page.evaluate(() => {
      const { engine } = window.__session.services.session;
      const heard = engine.audibleTime.bind(engine);
      engine.audibleTime = () => heard() - 0.3;
    });
    await playFrom(4);
    await page.evaluate(async () => {
      const forward = document.getElementById('bar-forward');
      const passed = new Promise((done) => { window.__session.bus.addEventListener('edge-passed', done, { once: true }); });
      forward.click();
      await passed;
      forward.click();
      delete window.__session.services.session.engine.audibleTime;
    });
    const { seeks } = await song();
    check(seeks.join() === '6,8', `a step after a jump that is not heard yet: ${seeks}`);
    await pause();
  });

  await step('tempo steps: every tap counts, not every tap is spoken', async () => {
    await page.evaluate(() => { window.__session.services.session.setTempo(100); window.__said.length = 0; });
    for (const by of [5, 1, 1, -1, 5, 1]) await tap(page, `[data-tempo="${by}"]`);
    const pct = await page.evaluate(() => window.__session.store.get('transport').tempoPct);
    await page.waitForTimeout(1300);
    const said = (await page.evaluate(() => window.__said)).filter((s) => s.text.startsWith('Tempo'));
    metrics.tempo = said;
    check(pct === 112, `+5 +1 +1 −1 +5 +1 make ${pct}%`);
    check(said[0].text === 'Tempo 105%' && said.at(-1).text === 'Tempo 112%', `spoken: ${JSON.stringify(said)}`);
    check(said.every((s, i) => i === 0 || s.t - said[i - 1].t > 950), `spoken more than once a second: ${JSON.stringify(said)}`);
    await page.evaluate(() => window.__session.services.session.setTempo(100));
  });

  await step('a scrub names the beat where it lands', async () => {
    const thumb = '#position [part~="thumb"]';
    /** The readout and the bar and beat that a seek to the slider's value, or to the spot on the timeline, lands on. */
    const preview = (x = null) => page.evaluate(async (at) => {
      const { snapToGrid } = await import('/js/engine/planner.js');
      const { grid, playing } = window.__session.services.session;
      const to = at ?? document.getElementById('position').value;
      const { bar, beat } = grid.musicalPos(playing ? snapToGrid(grid, to, 'beat') : to);
      return { to, readout: document.getElementById('position-readout').textContent, want: `Bar ${bar + 1}.${beat + 1} · `, spoken: document.getElementById('position').shadowRoot.querySelector('[role="slider"]').getAttribute('aria-valuetext') };
    }, x);
    const names = (p) => p.readout.startsWith(p.want);
    for (const playing of [true, false]) {
      await (playing ? playFrom(2) : stand(2));
      await song();
      for (const dx of [83, 97, 111]) {
        let held;
        await drag(page, thumb, { dx, held: async () => { held = await preview(); } });
        const { seeks } = await song();
        check(names(held) && held.spoken.startsWith(`Bar ${held.want.match(/\d+/)[0]} of 16`), `a scrub by ${dx} px, playing ${playing}: ${JSON.stringify(held)}`);
        check(seeks.length === 1 && seeks[0] === held.to, `the scrub to ${held.to} sought to ${seeks}`);
        await page.waitForFunction((want) => document.getElementById('position-readout').textContent.startsWith(want.slice(0, want.indexOf('.'))), held.want, { timeout: 3000, polling: 20 })
          .catch(async () => check(false, `${held.want} did not come: ${await text('#position-readout')}`));
      }
    }
    // The timeline, and a finger that the system takes away.
    await playFrom(2);
    await song();
    const from = await pointOf(page, '#timeline', { fx: 0.3 });
    const width = await page.evaluate(() => document.getElementById('timeline').getBoundingClientRect().width);
    let held;
    await drag(page, from, { dx: 90, cancel: true, held: async () => { held = await preview((0.3 + 90 / width) * 32); } });
    check(names(held), `a finger on the timeline: ${JSON.stringify(held)}`);
    await page.waitForTimeout(200);
    const after = await song();
    check(!after.seeks.length && after.state === 'playing' && (await text('#position-readout')).startsWith(`Bar ${Math.floor(after.x / 2) + 1}.`), `after the cancel: ${JSON.stringify(after)}, "${await text('#position-readout')}"`);
    await pause();
    // A mouse whose release went to a context menu: the scrub ends when it comes back.
    await stand(2);
    await page.evaluate(({ x, y }) => document.getElementById('timeline').dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1, clientX: x, clientY: y, bubbles: true })), from);
    const pressed = await text('#position-readout');
    await page.mouse.move(from.x + 20, from.y);
    await page.waitForTimeout(100);
    check(!pressed.startsWith('Bar 2.1') && (await text('#position-readout')).startsWith('Bar 2.1') && !(await song()).seeks.length, `a mouse without its release: "${pressed}", then "${await text('#position-readout')}"`);
  });

  await step('chord strip', async () => {
    await size(upright);
    await stand(0);
    /** The names inside the strip, how many beats it shows ahead of the line, and its letters. */
    const strip = () => page.evaluate(() => {
      const el = document.getElementById('chord-strip');
      const box = el.getBoundingClientRect();
      const names = [...el.querySelectorAll('span')].map((s) => ({ text: s.textContent, box: s.getBoundingClientRect() }));
      const beatPx = (names[1].box.left - names[0].box.left) / 2;
      const line = names[0].box.left;
      const ctx = document.createElement('canvas').getContext('2d');
      const css = getComputedStyle(el);
      ctx.font = `${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
      return {
        shown: names.filter((n) => n.text && n.box.left >= line - 1 && n.box.left + ctx.measureText(n.text).width <= box.right).map((n) => n.text),
        blank: names.filter((n) => !n.text).length, ahead: Math.round(((box.right - line) / beatPx) * 10) / 10, beatPx: Math.round(beatPx), font: css.fontSize, width: Math.round(box.width),
      };
    });
    const now = await strip();
    metrics.strip = { [upright.join('x')]: now };
    check(now.shown.includes('F♯m7') && now.shown.includes('C♯m7') && !now.blank, `the strip shows ${JSON.stringify(now)}`);
    check(now.font === '20px' && now.beatPx >= 35 && [6, 7, 8].includes(now.ahead), `the scale of the strip: ${JSON.stringify(now)}`);
    // Turned, it is laid out again.
    await size([upright[1], upright[0]]);
    const turned = await strip();
    metrics.strip.turned = turned;
    check(turned.beatPx > now.beatPx === upright[1] > upright[0] && turned.ahead === 8, `turned: ${JSON.stringify(turned)}`);
    await size(upright);
    check((await strip()).beatPx === now.beatPx, `turned back: ${JSON.stringify(await strip())}`);
  });

  await step('sections and Stems', async () => {
    await stand(0);
    await pointOf(page, '#section-list');
    const rows = () => page.evaluate(() => new Set([...document.querySelectorAll('#section-list > li')].map((li) => Math.round(li.getBoundingClientRect().top))).size);
    if (phone) {
      check((await rows()) === 1, `the sections stand in ${await rows()} rows`);
      const still = await noPageScroll(page, () => stand(29));
      const place = await page.evaluate(() => {
        const list = document.getElementById('section-list').getBoundingClientRect();
        const button = document.querySelector('#section-list li:last-child wa-button').getBoundingClientRect();
        return { list: [list.left, list.right], button: [button.left, button.right], scrolled: document.getElementById('section-list').scrollLeft };
      });
      check(still && place.scrolled > 0 && place.button[1] <= place.list[1] + 1, `the row at the last section, page still ${still}: ${JSON.stringify(place)}`);
    }
    await tap(page, '#section-list li:nth-child(4) wa-button');
    await page.waitForTimeout(400); // the kit opens a tooltip after 150 ms
    check((await song()).seeks.join().endsWith('20') || Math.abs((await song()).x - 20) < 0.1, `Verse 2 is at ${(await song()).x}`);
    const tips = await page.evaluate(() => [...document.querySelectorAll('#section-list wa-tooltip')].filter((t) => t.checkVisibility()).length);
    check(!tips, `${tips} tooltips after a touch on a section`);

    for (const window_ of SIZES[on]) {
      await size(window_);
      await page.keyboard.press('Shift'); // after a key the page scrolls clear of the dock
      await page.evaluate(() => document.getElementById('mix-mute-drums').scrollIntoView({ block: 'center', behavior: 'instant' }));
      const r = await page.evaluate(() => {
        const width = (q) => Math.round(document.querySelector(q).getBoundingClientRect().width);
        const box = document.querySelector('#mix-mute-drums').shadowRoot.querySelector('[part~="control"]').getBoundingClientRect();
        const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
        const at = (dx, dy) => document.elementFromPoint(x + dx, y + dy)?.id;
        return { level: document.getElementById('mix-level-drums').checkVisibility(), volume: width('#mix-vol-drums'), meets: [at(-21, 0), at(21, 0), at(0, -21), at(0, 21)], x, y };
      });
      const name = window_.join('x');
      metrics[`stems ${name}`] = r;
      check(r.level === window_[0] >= 480 && r.volume >= 72, `${name}: the Stems ${JSON.stringify(r)}`);
      check(r.meets.every((id) => id === 'mix-mute-drums'), `${name}: 21 px around Mute a finger meets ${r.meets}`);
      const mute = () => page.evaluate(() => window.__session.store.get('mix').drums.mute);
      const before = await mute();
      await tap(page, { x: r.x + 18, y: r.y });
      check((await mute()) !== before, `${name}: a touch 18 px beside the box of Mute`);
      await tap(page, { x: r.x + 18, y: r.y });
    }
    await size(upright);
  });

  await step('nothing is drawn outside the window', async () => {
    await playFrom(2);
    /** What changes in 600 ms: drawings of the timeline, moves of the strip, levels, and the readout as a sign of life. */
    const busy = () => page.evaluate(async () => {
      const n = { timeline: 0, strip: 0, levels: 0, readout: 0 };
      const canvas = CanvasRenderingContext2D.prototype;
      const { drawImage } = canvas;
      canvas.drawImage = function (...args) {
        if (this.canvas.id === 'timeline') n.timeline++;
        return drawImage.apply(this, args);
      };
      const watch = (el, key, what) => {
        const o = new MutationObserver((list) => { n[key] += list.length; });
        o.observe(el, what);
        return o;
      };
      const observers = [
        watch(document.getElementById('chord-strip').firstElementChild, 'strip', { attributes: true }),
        watch(document.getElementById('mixer-rows'), 'levels', { attributes: true, subtree: true, attributeFilter: ['value'] }),
        watch(document.getElementById('position-readout'), 'readout', { childList: true, subtree: true, characterData: true }),
      ];
      await new Promise((done) => { setTimeout(done, 600); });
      canvas.drawImage = drawImage;
      for (const o of observers) o.disconnect();
      return n;
    });
    const at = async (selector) => {
      await page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: 'center', behavior: 'instant' }), selector);
      await page.waitForTimeout(200);
      return busy();
    };
    const r = { figure: await at('#timeline'), practice: await at('#grid-tools'), stems: await at('#mixer-rows') };
    await size([upright[0], 400]);
    r.practiceLow = await at('#grid-tools');
    await size(upright);
    metrics.drawn = r;
    check(r.figure.timeline > 5 && r.figure.strip > 5, `with the timeline in the window: ${JSON.stringify(r.figure)}`);
    check(!r.practiceLow.timeline && !r.practiceLow.strip && !r.practiceLow.levels && r.practiceLow.readout > 0, `with neither in the window: ${JSON.stringify(r.practiceLow)}`);
    check(phone ? !r.stems.levels : r.stems.levels > 5, `with the Stems in the window: ${JSON.stringify(r.stems)}`);
    await pause();
  });

  await step('what the system does to the sound', async () => {
    const life = (value) => page.evaluate(async (v) => {
      window.__session.store.set('audioLife', v);
      window.__session.bus.dispatchEvent(new CustomEvent('audio-life', { detail: v }));
      await new Promise((done) => { setTimeout(done); });
      return document.getElementById('play-status').textContent;
    }, value);
    const said = [await life({ state: 'interrupted' }), await life({ state: 'blocked' }), await life({ state: 'running' })];
    metrics.audioLife = said;
    // The dock says it too, before the cue: the page may stand where the other line is out of the window.
    await life({ state: 'blocked' });
    check((await text('#cue-status')) === said[1], `the dock during a call: "${await text('#cue-status')}"`);
    // Another view has neither line.
    await page.evaluate(() => { window.__toggle = window.__session.services.session.togglePlay; window.__session.services.session.togglePlay = async () => null; });
    await selectView(page, 'footswitch');
    await tap(page, '#mini-play');
    check((await text('#alerts [data-field="message"]')) === said[1], `Play beside Settings during a call: "${await text('#alerts')}"`);
    await tap(page, '#alerts wa-button[data-action="dismiss-alert"]');
    await page.evaluate(() => { window.__session.services.session.togglePlay = window.__toggle; });
    await selectView(page, 'play');
    await life({ state: 'running' });
    check((await text('#cue-status')) !== said[1], 'the dock after the call');
    check(said[0].includes('Press Play') && said[1].includes('End the call') && said[2] === '', `the status went ${JSON.stringify(said)}`);
    // A song that is opened during the call says that it loads, and only then what Play is for.
    await life({ state: 'interrupted' });
    await page.evaluate((id) => window.__session.services.session.open(id), second);
    check((await loading()).text === 'Loading “The Next One”…' && (await text('#play-status')) === said[0], `a song opened during a call: "${(await loading()).text}", then "${await text('#play-status')}"`);
    await page.evaluate(() => window.__session.services.session.close());
    check((await text('#play-status')) === '', `without a song: "${await text('#play-status')}"`);
    await page.evaluate((id) => window.__session.services.session.open(id), first);
    await life({ state: 'running' });

    await page.evaluate(() => {
      const { session } = window.__session.services;
      window.__restarts = 0;
      session.restartAudio = async () => { window.__restarts++; return true; };
    });
    await life({ state: 'running', crackling: true });
    await life({ state: 'running', crackling: true });
    const offers = () => page.evaluate(() => [...document.querySelectorAll('#alerts wa-callout')].map((c) => c.querySelector('p').textContent));
    check((await offers()).join() === 'The sound crackles. Use a larger buffer?', `the offer: ${JSON.stringify(await offers())}`);
    await tap(page, '#alerts wa-callout wa-button');
    const r = await page.evaluate(() => ({ buffer: window.__session.settings.get('audioBuffer'), restarts: window.__restarts }));
    check(r.buffer === 'steady' && r.restarts === 1 && !(await offers()).length, `after "Use a larger buffer": ${JSON.stringify(r)}, ${JSON.stringify(await offers())}`);
    await page.evaluate(() => { delete window.__session.services.session.restartAudio; });
  });

  await step('without a song: every button is off, and the last song is offered', async () => {
    // As after a start whose own open failed: there is an offer only once the session has let the song go.
    await page.evaluate(async () => {
      const ctx = window.__session;
      let song = null;
      window.__opened = 0;
      ctx.services.restore = { pending: () => song, open: async () => { window.__opened++; return true; } };
      await ctx.services.session.close();
      song = { songId: 'x', title: 'On the Stand', x: 4 };
    });
    await page.waitForFunction(() => document.querySelector('#play-empty wa-button').checkVisibility(), null, { timeout: 2000 }).catch(() => check(false, 'no offer before the next change of view'));
    await page.evaluate(() => { location.hash = '#session/library'; });
    await page.waitForFunction(() => document.getElementById('play').hidden);
    const off = await page.evaluate(() => [...document.querySelectorAll('#cue-play, #bar-steps > *, #quick-keys > *, #tempo-steps > *')].map((b) => b.disabled));
    check(off.length === 11 && off.every(Boolean), `without a song: ${off}`);
    check(!(await page.evaluate(() => document.getElementById('mini-play').checkVisibility())), 'Play beside Settings without a song');
    await selectView(page, 'play');
    check((await text('#play-empty wa-button')) === 'Continue with On the Stand', `the offer: "${await text('#play-empty')}"`);
    await tap(page, '#play-empty wa-button');
    check((await page.evaluate(() => window.__opened)) === 1, 'the offer did not open the song');
    check(await page.evaluate(() => document.activeElement.id === 'play-title'), 'the focus is not on the title after the offer');
  });

  await page.evaluate(async (ids) => {
    const { removeSeed } = await import('/test/browser/seed.js');
    for (const id of ids) await removeSeed(window.__session, id);
  }, [first, second]);
  return { ok: failures.length === 0, failures, metrics };
};
