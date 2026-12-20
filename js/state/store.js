// App state store: a dot-path observable store (ARCHITECTURE.md §2.3, §2.4).
// Pure module: no browser globals at import time, so Node tests can import it.
//
// Semantics
// - Paths are dot-separated keys ('transport.state'); '' (or no path) is the root.
// - Updates are copy-on-write: set('a.b', v) gives the root and 'a' new identities and leaves every
//   other branch shared. Values handed out by get() are the stored references; treat them as read-only.
// - subscribe(path, fn) calls fn(value, path) once per microtask batch when:
//   * a set/update in the batch targeted `path` itself or one of its descendants ("the path and its
//     ancestors" fire for every write, even when the written value is identical), or
//   * a set/update targeted an ancestor of `path` and the value at `path` changed identity.
//   Subscribers are not called at subscribe time.

/**
 * @typedef {import('../contracts/types.js').Store} Store
 */

/** @param {string|undefined|null} path @returns {string[]} */
function splitPath(path) {
  if (path === undefined || path === null || path === '') return [];
  if (typeof path !== 'string') throw new TypeError(`store path must be a string, got ${typeof path}`);
  const parts = path.split('.');
  if (parts.some((p) => p === '')) throw new TypeError(`invalid store path: ${JSON.stringify(path)}`);
  return parts;
}

/** @param {any} obj @param {string[]} parts */
function getIn(obj, parts) {
  let cur = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[p];
  }
  return cur;
}

/** Copy-on-write assignment. @param {any} obj @param {string[]} parts @param {number} i @param {any} value */
function setIn(obj, parts, i, value) {
  if (i === parts.length) return value;
  const key = parts[i];
  const base = obj !== null && typeof obj === 'object' ? obj : {};
  const copy = Array.isArray(base) ? base.slice() : { ...base };
  copy[key] = setIn(base[key], parts, i + 1, value);
  return copy;
}

/** @param {unknown} err */
function report(err) {
  if (typeof globalThis.reportError === 'function') globalThis.reportError(err);
  else console.error(err);
}

/**
 * Create a store.
 * @param {object} [initial] initial root value (copied shallowly)
 * @returns {Store & { paths(): string[] }}
 */
export function createStore(initial = {}) {
  let root = { ...initial };
  /** @type {Map<string, Set<{fn: Function, last: any}>>} */
  const subs = new Map();
  /** paths written since the last flush */
  const written = new Set();
  let scheduled = false;

  function flush() {
    scheduled = false;
    const writes = [...written];
    written.clear();
    for (const [path, set] of subs) {
      const sp = path === '' ? '' : `${path}.`;
      // Written at this path or below it: always fire (the path and its ancestors).
      const direct = writes.some((w) => w === path || path === '' || w.startsWith(sp));
      // Written above it: fire only if the value here changed.
      const above = !direct && writes.some((w) => w === '' || path.startsWith(`${w}.`));
      if (!direct && !above) continue;
      const value = getIn(root, splitPath(path));
      for (const sub of [...set]) {
        if (!set.has(sub)) continue; // unsubscribed by an earlier callback in this flush
        if (!direct && Object.is(sub.last, value)) continue;
        sub.last = value;
        try {
          sub.fn(value, path);
        } catch (err) {
          report(err);
        }
      }
    }
    // A callback may have written again: those writes form the next batch (already scheduled).
  }

  function markWritten(path) {
    written.add(path);
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(flush);
    }
  }

  return {
    /** @param {string} [path] */
    get(path) {
      return getIn(root, splitPath(path));
    },
    /** @param {string} path @param {any} value */
    set(path, value) {
      const parts = splitPath(path);
      root = parts.length ? setIn(root, parts, 0, value) : (value !== null && typeof value === 'object' ? value : {});
      markWritten(parts.join('.'));
    },
    /** @param {string} path @param {(old: any) => any} fn */
    update(path, fn) {
      if (typeof fn !== 'function') throw new TypeError('store.update needs a function');
      this.set(path, fn(this.get(path)));
    },
    /**
     * @param {string} path
     * @param {(value: any, path: string) => void} fn
     * @returns {() => void} unsubscribe
     */
    subscribe(path, fn) {
      if (typeof fn !== 'function') throw new TypeError('store.subscribe needs a function');
      const key = splitPath(path).join('.');
      const sub = { fn, last: getIn(root, splitPath(key)) };
      let set = subs.get(key);
      if (!set) subs.set(key, (set = new Set()));
      set.add(sub);
      return () => {
        set.delete(sub);
        if (!set.size && subs.get(key) === set) subs.delete(key);
      };
    },
    /** Paths that currently have subscribers (diagnostics). */
    paths() {
      return [...subs.keys()];
    },
  };
}
