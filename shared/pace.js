// The time that a split has left, from its last five segments, and whether the device got warm: phones slow down then. Pure.

export const WARM = 'This takes longer now because the device is warm.';

/**
 * One segment is done. The first one after a start or a pause (`at` 0) has loading in its time and does not count.
 * @param {{ at: number, first: number, last: number[] }} pace
 * @param {number} left segments to go
 * @returns {{ seconds: number|null, warm: boolean }}
 */
export function paceOf(pace, left) {
  const now = performance.now();
  const ms = pace.at && now - pace.at;
  pace.at = now;
  if (ms) {
    pace.first ||= ms;
    pace.last = [...pace.last, ms].slice(-5);
  }
  const seconds = pace.last.length ? pace.last.reduce((a, b) => a + b) / pace.last.length / 1000 * left : null;
  return { seconds, warm: ms > 2 * pace.first };
}

/** @param {number} s */
export const timeLeft = (s) => (s >= 90 ? `about ${Math.round(s / 60)} min left` : `about ${Math.max(1, Math.round(s))} s left`);
