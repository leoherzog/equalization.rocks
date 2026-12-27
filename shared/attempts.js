// Remembers in which step of a heavy job the page died, so that the next start takes the lighter way for that step
// (ARCHITECTURE.md §15.3). iOS ends a page that needs too much memory without an event. It also ends hidden pages as routine,
// so only a death while the page was visible counts. Pure at import time.

import { note } from './flight-log.js';

const KEY = 'equalization.attempts';

/** @typedef {'import'|'split'} Kind */
/** @typedef {'decode'|'analysis'|'separation'} Step */
/** @typedef {{ step: Step, rung: string|null, at: number }} Attempt */
/** @typedef {Attempt & { count: number, last?: Kill }} Kill last: the kill before it, for `withdraw()` */
/** @typedef {{ running: Record<string, Attempt & { hidden: boolean }>, kills: Record<string, Kill|undefined> }} State */

/** The attempts of this page. @type {Map<Kind, Attempt>} */
const own = new Map();
let started = false;

/** The entries of `v` that are objects, so that a damaged record stops no import. @param {any} v */
const objects = (v) => Object.fromEntries(Object.entries(v ?? {}).filter(([, entry]) => entry && typeof entry === 'object'));

/** @returns {State} */
function read() {
  let stored = null;
  try {
    stored = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? 'null');
  } catch { /* storage is blocked, or the text is no JSON */ }
  return { running: objects(stored?.running), kills: objects(stored?.kills) };
}

/** Let `change` work on the record and store it. @param {(state: State) => void} change */
function update(change) {
  const state = read();
  change(state);
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(state));
  } catch { /* storage is full or blocked: nothing is remembered */ }
}

/**
 * Take back the kill of the attempt that began at `at`. A page that opens in a second window takes a live one for dead,
 * and the live one corrects that whenever it writes.
 * @param {State['kills']} kills @param {string} kind @param {number} at
 */
function withdraw(kills, kind, at) {
  const kill = kills[kind];
  if (kill?.at === at) kills[kind] = kill.last;
}

/** Take out the attempt that began at `at`. One of another window stays. @param {State['running']} running @param {string} kind @param {number} at */
function drop(running, kind, at) {
  if (running[kind]?.at === at) delete running[kind];
}

/** What an earlier page left behind was not ended by it: a kill, unless the page was hidden. Once per page. */
function start() {
  if (started) return;
  started = true;
  update((state) => {
    for (const [kind, { step, rung, at, hidden }] of Object.entries(state.running)) {
      note('page died', { kind, step, rung, hidden });
      if (hidden) continue;
      const last = state.kills[kind];
      state.kills[kind] = { step, rung, at, count: last?.step === step ? last.count + 1 : 1, last: last && { ...last, last: undefined } };
    }
    state.running = {};
  });
}

/** Write the attempts of this page, or take them out. */
function save(present = true) {
  const hidden = globalThis.document?.visibilityState === 'hidden';
  update(({ running, kills }) => {
    for (const [kind, attempt] of own) {
      withdraw(kills, kind, attempt.at);
      if (present) running[kind] = { ...attempt, hidden };
      else drop(running, kind, attempt.at);
    }
  });
}

/** The page goes away: a normal end, so nothing is left behind. */
let leaving = false;
const onPageHide = () => {
  leaving = true;
  save(false);
};
const onVisibility = () => {
  // A page that goes away turns hidden after its `pagehide`; one that comes back from the page cache is visible again.
  if (leaving && document.visibilityState === 'hidden') return;
  leaving = false;
  save();
};

/**
 * Record that a heavy job runs. The record is written at once, since a kill leaves no time for it.
 * @param {Kind} kind
 * @param {{ step: Step, rung?: string|null }} o rung: the way that this step is done
 * @returns {{ step(next: Step, rung?: string|null): void, done(): void, end(): void }} `done()` when the last step went well,
 *  `end()` for every other end: failed, cancelled, stopped. It keeps the last kill; `clearKills()` forgets it.
 */
export function beginAttempt(kind, { step, rung = null }) {
  start();
  globalThis.document?.addEventListener('visibilitychange', onVisibility);
  globalThis.addEventListener?.('pagehide', onPageHide);
  /** @type {Attempt} */
  let attempt = { step, rung, at: Date.now() };
  if (own.has(kind)) save(); // the last write for a job that did not end
  own.set(kind, attempt);
  save();
  /** @param {boolean} well the step went well */
  const leave = (well) => {
    if (own.get(kind) !== attempt) return;
    own.delete(kind);
    update(({ running, kills }) => {
      drop(running, kind, attempt.at);
      withdraw(kills, kind, attempt.at);
      // It went well in the same way as it died before, so the row of deaths is over.
      if (well && kills[kind]?.step === attempt.step && kills[kind].rung === attempt.rung) delete kills[kind];
    });
  };
  return {
    step(next, nextRung = null) {
      if (own.get(kind) !== attempt) return;
      leave(true);
      attempt = { step: next, rung: nextRung, at: Date.now() };
      own.set(kind, attempt);
      save();
    },
    done: () => leave(true),
    end: () => leave(false),
  };
}

/**
 * The last death of the page in a job of this kind, while the page was visible.
 * @param {Kind} kind
 * @returns {{ step: Step, rung: string|null, at: number, count: number }|null} count: deaths in a row in this step
 */
export function lastKill(kind) {
  start();
  return read().kills[kind] ?? null;
}

/** Forget the deaths, when the user wants to try again or the way that died is not used any more. @param {Kind} kind */
export function clearKills(kind) {
  start();
  update(({ kills }) => { delete kills[kind]; });
}
