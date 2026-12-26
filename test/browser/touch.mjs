// Finger gestures for the browser specs, sent through CDP (Playwright's own touchscreen can only tap), and three
// checks of what a gesture or a layout did to the page. The page needs a context with `hasTouch`:
//
//   launch({ contextOptions: { baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } })
//
// A target is a point { x, y } in the window or a Playwright selector, which stands for the middle of its element
// ('#tempo [part~="thumb"]': CSS selectors pierce open shadow roots).

/** @typedef {{ x: number, y: number }} Point */
/** @typedef {Point | string} Target */

/** The CDP session of each page. */
const sessions = new WeakMap();

/** Send one touch event with the fingers that are down after it. @param {import('playwright').Page} page @param {'touchStart'|'touchMove'|'touchEnd'|'touchCancel'} type @param {Point[]} points */
async function touch(page, type, points) {
  if (!sessions.has(page)) sessions.set(page, await page.context().newCDPSession(page));
  await sessions.get(page).send('Input.dispatchTouchEvent', { type, touchPoints: points.map((p, id) => ({ ...p, id })) });
}

/** Bring an element to the middle of the window, unless a finger on its own middle already meets it. */
async function reveal(page, target) {
  if (typeof target !== 'string') return;
  const moved = await page.locator(target).first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    const at = [r.x + r.width / 2, r.y + r.height / 2];
    let hit = document.elementFromPoint(...at);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(...at);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    for (let n = hit; n; n = n.assignedSlot ?? n.parentNode ?? n.host) if (n === el) return false;
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    return true;
  });
  // A finger right after a scroll only stops it (shared/touch-sliders.js).
  if (moved) await settled(page);
}

/**
 * The point of a target in the window, brought into view first; `fx` and `fy` choose another place than its middle.
 * @param {import('playwright').Page} page @param {Target} target @param {{ fx?: number, fy?: number }} [at]
 * @returns {Promise<Point>}
 */
export async function pointOf(page, target, { fx = 0.5, fy = 0.5 } = {}) {
  if (typeof target !== 'string') return target;
  await reveal(page, target);
  const box = await page.locator(target).first().boundingBox();
  if (!box) throw new Error(`pointOf: ${target} is not visible`);
  return { x: box.x + fx * box.width, y: box.y + fy * box.height };
}

/** Wait until the page has stood still for a tenth of a second (a lifted finger can leave it gliding). */
async function settled(page) {
  await page.evaluate(async () => {
    const place = () => [scrollX, scrollY].join();
    for (let last = null; last !== place();) {
      last = place();
      await new Promise((r) => { setTimeout(r, 100); });
    }
  });
}

/** The places of fingers that move evenly along their ways, one array for each moment. */
const straight = (ways, steps) => Array.from({ length: steps + 1 }, (_, n) =>
  ways.map(({ from, to }) => ({ x: from.x + ((to.x - from.x) * n) / steps, y: from.y + ((to.y - from.y) * n) / steps })));

/** Put fingers down, take them from place to place and lift them. @param {Point[][]} places */
async function gesture(page, places, { ms, held, cancel = false }) {
  await touch(page, 'touchStart', places[0]);
  for (const points of places.slice(1)) {
    await touch(page, 'touchMove', points);
    await page.waitForTimeout(ms / (places.length - 1));
  }
  await held?.();
  await touch(page, cancel ? 'touchCancel' : 'touchEnd', []);
  await settled(page);
}

/** @param {import('playwright').Page} page @param {Target} target @param {{ fx?: number, fy?: number }} [at] as in pointOf */
export async function tap(page, target, at) {
  await touch(page, 'touchStart', [await pointOf(page, target, at)]);
  await touch(page, 'touchEnd', []);
  await settled(page);
}

/**
 * Drag from a target by dx, dy. `held` runs while the finger is still down; `cancel` ends the touch as a call or a
 * system gesture does.
 * @param {import('playwright').Page} page @param {Target} target
 * @param {{ dx?: number, dy?: number, steps?: number, ms?: number, held?: () => Promise<void>, cancel?: boolean }} o
 */
export async function drag(page, target, { dx = 0, dy = 0, steps = 10, ms = 200, held, cancel }) {
  const from = await pointOf(page, target);
  await gesture(page, straight([{ from, to: { x: from.x + dx, y: from.y + dy } }], steps), { ms, held, cancel });
}

/** Swipe from one point to another. @param {import('playwright').Page} page @param {Target} from @param {Point} to @param {{ steps?: number, ms?: number }} [o] */
export async function swipe(page, from, to, { steps = 12, ms = 200 } = {}) {
  await gesture(page, straight([{ from: await pointOf(page, from), to }], steps), { ms });
}

/**
 * Take a finger from a target through places given as [dx, dy] from its start, for ways that are not straight.
 * @param {import('playwright').Page} page @param {Target} target @param {[number, number][]} places @param {{ ms?: number }} [o]
 */
export async function trace(page, target, places, { ms = 200 } = {}) {
  const { x, y } = await pointOf(page, target);
  await gesture(page, [[0, 0], ...places].map(([dx, dy]) => [{ x: x + dx, y: y + dy }]), { ms });
}

/**
 * Two fingers at once, each from its own target by its own dx, dy. Both targets must fit in the window together.
 * @param {import('playwright').Page} page
 * @param {{ target: Target, dx?: number, dy?: number }} a @param {{ target: Target, dx?: number, dy?: number }} b
 * @param {{ steps?: number, ms?: number }} [o]
 */
export async function twoFingers(page, a, b, { steps = 10, ms = 200 } = {}) {
  await reveal(page, a.target);
  await reveal(page, b.target);
  const ways = [];
  for (const { target, dx = 0, dy = 0 } of [a, b]) {
    const from = await pointOf(page, target);
    ways.push({ from, to: { x: from.x + dx, y: from.y + dy } });
  }
  await gesture(page, straight(ways, steps), { ms });
}

/** Whether the page is where it was after `fn`. @param {import('playwright').Page} page @param {() => Promise<unknown>} fn */
export async function noPageScroll(page, fn) {
  const place = () => page.evaluate(() => [scrollX, scrollY].join());
  const before = await place();
  await fn();
  await settled(page);
  return (await place()) === before;
}

/** Whether nothing makes the page wider than the window. @param {import('playwright').Page} page */
export async function noSidewaysScroll(page) {
  return page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
}

/** Whether a target lies wholly inside the window where the page stands now. @param {import('playwright').Page} page @param {string} target */
export async function inViewport(page, target) {
  const box = await page.locator(target).first().boundingBox();
  if (!box) return false;
  const { width, height } = await page.evaluate(() => ({ width: document.documentElement.clientWidth, height: innerHeight }));
  return box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height;
}
