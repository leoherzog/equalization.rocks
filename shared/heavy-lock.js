// One heavy thing at a time on a phone or tablet (ARCHITECTURE.md §15.1): decoding, analysing, separating and playing share
// the memory, in Session Musician and in the Mixer. On other computers nothing waits. Pure at import time.

import { getDevice } from './device.js';
import { note } from './flight-log.js';

const LOCK_NAME = 'equalization-heavy-work';

/** @typedef {'import'|'mixer-load'|'mixer-split'} HeavyName */

/** The holder in this page. @type {{ name: HeavyName, onAsked?: (name: HeavyName) => void }|null} */
let holder = null;
/** Who waits in this page. @type {Set<{ name: HeavyName }>} */
const waiting = new Set();

/**
 * Run `fn` while nobody else on this device does heavy work. Never nested: a long job takes the lock for one step at a
 * time. Runs `fn` at once on a device that is not a phone or tablet.
 * @template T
 * @param {HeavyName} name
 * @param {() => T|Promise<T>} fn
 * @param {{ onWait?: (holder: HeavyName|null) => void, onAsked?: (name: HeavyName) => void, signal?: AbortSignal }} [o]
 *  onWait: somebody else holds the lock, null in another tab; onAsked: another caller of this page waits for ours; signal:
 *  ends the waiting, not `fn`
 * @returns {Promise<T>}
 */
export async function withHeavyLock(name, fn, { onWait, onAsked, signal } = {}) {
  const locks = globalThis.navigator?.locks;
  if (!locks || !getDevice().handheld) return fn();

  const run = async () => {
    holder = { name, onAsked };
    try {
      const result = fn();
      for (const other of [...waiting]) onAsked?.(other.name);
      return await result;
    } finally {
      holder = null;
    }
  };

  let free = true;
  const result = await locks.request(LOCK_NAME, { ifAvailable: true }, (lock) => {
    free = lock !== null;
    return free ? run() : undefined;
  });
  if (free) return /** @type {T} */ (result);

  const me = { name };
  waiting.add(me);
  note('heavy-lock', `${name} waits`);
  onWait?.(holder?.name ?? null);
  holder?.onAsked?.(name);
  try {
    return await locks.request(LOCK_NAME, { signal }, () => {
      waiting.delete(me);
      return run();
    });
  } finally {
    waiting.delete(me);
  }
}

/** Does the Mixer of this page, or another tab, hold the lock? It may take long. @returns {Promise<boolean>} */
export async function heldElsewhere() {
  if (holder) return holder.name.startsWith('mixer');
  const { held = [] } = await globalThis.navigator?.locks?.query() ?? {};
  return held.some((l) => l.name === LOCK_NAME);
}

/**
 * Take the heavy lock from a page that the phone has stopped, before the Web Lock `name` that it also holds is taken from
 * it: it would hold both for ever. The next in line has the heavy lock then.
 * @param {string} name
 */
export async function freeHeavyLock(name) {
  const { locks } = globalThis.navigator;
  const { held = [] } = await locks.query();
  const pageOf = (/** @type {string} */ lock) => held.find((l) => l.name === lock)?.clientId;
  if (pageOf(LOCK_NAME) && pageOf(LOCK_NAME) === pageOf(name)) await locks.request(LOCK_NAME, { steal: true }, () => {});
}

/** @type {'import'|'mixer'|null} */
let heapOf = null;

/**
 * Whose model has had its memory in this page. On iOS before Safari 27.3 the memory of a worker that has ended can stay until
 * the tab is closed, and a second one beside it would be too much, so a page there gives it only once. Null elsewhere.
 */
export const heapOwner = () => heapOf;

/** @param {'import'|'mixer'|null} who null: its model never got that far */
export function setHeapOwner(who) {
  if (getDevice().beforeSafari273) heapOf = who;
}

/** An open song of this size may stay beside an import or a split. */
export const SMALL_SONG = 64 * 2 ** 20;

/** @typedef {{ who: 'session'|'mixer', bytes: number, close?: () => Promise<unknown> }} Playing */
/** @type {Set<Playing>} */
const playing = new Set();
/** @type {Set<(list: Playing[]) => void>} */
const listeners = new Set();

const announce = () => { for (const fn of [...listeners]) fn([...playing]); };

/**
 * Say that a tool plays and how much memory it needs. Playing takes no lock; an import that hears of it pauses by
 * `limits.whilePlaying`. Records nothing on a device that is not a phone or tablet.
 * @param {'session'|'mixer'} who
 * @param {number} bytes
 * @param {() => Promise<unknown>} [close] gives the memory back
 * @returns {() => void} release, safe to call twice
 */
export function holdPlaying(who, bytes, close) {
  if (!getDevice().handheld) return () => {};
  const entry = { who, bytes, ...(close && { close }) };
  playing.add(entry);
  announce();
  return () => {
    if (playing.delete(entry)) announce();
  };
}

/**
 * @param {(list: Playing[]) => void} fn called now and at every change
 * @returns {() => void} off
 */
export function onPlaying(fn) {
  listeners.add(fn);
  fn([...playing]);
  return () => { listeners.delete(fn); };
}

/** Close the open song unless it is small: a phone has no memory for it beside a split. */
export async function closeLargeSong() {
  await Promise.allSettled([...playing].map(({ who, bytes, close }) => who === 'session' && bytes > SMALL_SONG && close?.()));
}
