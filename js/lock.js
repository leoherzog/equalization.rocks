// The one-tab lock of Session Musician (ARCHITECTURE.md §11.3): two pages must never write the same OPFS files. The page
// that runs Session holds the Web Lock `session-app`. Another page can take it over: it asks on a BroadcastChannel
// of the same name, so that the holder can save first, and steals the lock when no answer comes, because a phone
// stops the pages that it does not show.

const NAME = 'session-app';
/** How long a page waits for a lock that a reloading tab still holds. */
const GRACE_MS = 1500;
/** How long a page that takes the lock over waits for the holder to save and let go. */
const ANSWER_MS = 1000;

/** @type {Set<() => unknown>} */ const askedFns = new Set();
/** @type {Set<() => unknown>} */ const lostFns = new Set();
/** @type {(() => void)|null} lets the held lock go; null while this page has none */
let letGo = null;
/** @type {Promise<unknown>|null} set once this page has lost the lock */
let lost = null;

/** Run every function; one that fails does not stop the others. */
const runAll = (/** @type {Iterable<() => unknown>} */ fns) => Promise.all([...fns].map(async (fn) => {
  try {
    await fn();
  } catch (err) {
    console.error('Session Musician: a step before the page let its lock go failed', err);
  }
}));
const lose = () => { lost ??= runAll(lostFns); return lost; };

/**
 * Ask for the lock once and hold it.
 * @param {LockOptions} options
 * @returns {Promise<boolean>} whether this page holds the lock now
 */
function request(options) {
  return new Promise((resolve) => {
    navigator.locks.request(NAME, options, (lock) => {
      resolve(lock !== null);
      return lock && new Promise((release) => { letGo = () => release(undefined); });
    }).catch(async () => {
      if (!letGo) {
        resolve(false);
        return;
      }
      // The held lock is gone: another page stole it, or the back/forward cache dropped it, and then it may be free.
      letGo = null;
      if (lost || !(await request({ ifAvailable: true }))) await lose();
    });
  });
}

/** Another page asks for the lock. */
async function onMessage(/** @type {MessageEvent} */ { data }) {
  if (data?.type !== 'take-over' || !letGo) return;
  // A page that was stopped reads the message late. The other page has stolen the lock by then and uses the files.
  if (Date.now() - data.at < ANSWER_MS) await runAll(askedFns);
  await lose();
  letGo?.();
  letGo = null;
}

/** @type {BroadcastChannel|null} */
let channel = null;

/**
 * Take the lock and hold it for as long as the page lives or until another page takes it over.
 * @param {{ steal?: boolean }} [opts] `steal`: take it over from the page that holds it
 * @returns {Promise<boolean>} false when another page holds it
 */
export async function takeLock({ steal = false } = {}) {
  // A page that the browser loads ahead of a visit gets no lock before it is shown, and must not count that time.
  const doc = /** @type {any} */ (document);
  if (doc.prerendering) await new Promise((shown) => doc.addEventListener('prerenderingchange', shown, { once: true }));
  if (!channel) {
    channel = new BroadcastChannel(NAME);
    channel.addEventListener('message', onMessage);
  }
  if (steal) channel.postMessage({ type: 'take-over', at: Date.now() });
  // The signal ends only a pending request; a granted lock is not affected by it.
  return (await request({ signal: AbortSignal.timeout(steal ? ANSWER_MS : GRACE_MS) })) || (steal && request({ steal: true }));
}

/**
 * fn() when another page asks for the lock, while this one still holds it: the moment to save. The lock goes when every
 * fn has settled, or is stolen after a second.
 * @param {() => unknown} fn
 * @returns {() => void} off
 */
export function onLockAsked(fn) {
  askedFns.add(fn);
  return () => { askedFns.delete(fn); };
}

/**
 * fn() once when this page must stop because another one runs Session Musician: after the onLockAsked functions, or at
 * once when the lock was stolen. A function that comes later than that is called at once.
 * @param {() => unknown} fn
 * @returns {() => void} off
 */
export function onLockLost(fn) {
  if (lost) void runAll([fn]);
  else lostFns.add(fn);
  return () => { lostFns.delete(fn); };
}
