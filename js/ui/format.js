// Display formatting for readouts (ARCHITECTURE.md §2.4). Pure module.
// Minus signs are U+2212 so negative numbers keep the width of positive ones with tabular figures.

const MINUS = '−';
const DASH = '—';

/** @param {unknown} x @returns {x is number} */
const finite = (x) => typeof x === 'number' && Number.isFinite(x);

/**
 * Song time as minutes:seconds, e.g. `fmtTime(62.5)` → "1:02.5", `fmtTime(30, 0)` → "0:30".
 * @param {number} s seconds
 * @param {number} [decimals=1] digits after the seconds (0–3)
 * @returns {string} "—" for non-finite input
 */
export function fmtTime(s, decimals = 1) {
  if (!finite(s)) return DASH;
  const d = Math.max(0, Math.min(3, Math.trunc(decimals)));
  const scale = 10 ** d;
  const units = Math.round(Math.abs(s) * scale); // round once, so 59.96 → "1:00.0"
  const sign = s < 0 && units > 0 ? MINUS : '';
  const minutes = Math.floor(units / (60 * scale));
  const rest = units - minutes * 60 * scale;
  const secs = Math.floor(rest / scale);
  const frac = rest - secs * scale;
  const fracText = d ? `.${String(frac).padStart(d, '0')}` : '';
  return `${sign}${minutes}:${String(secs).padStart(2, '0')}${fracText}`;
}

/**
 * ISO 8601 duration for `<time datetime>`, e.g. `fmtIsoDuration(62.5)` → "PT1M2.5S".
 * Rounded to milliseconds; hours appear from 3600 s.
 * @param {number} s seconds (negative values are formatted by magnitude with a leading "-")
 * @returns {string} "PT0S" for zero or non-finite input
 */
export function fmtIsoDuration(s) {
  if (!finite(s)) return 'PT0S';
  const ms = Math.round(Math.abs(s) * 1000);
  const sign = s < 0 && ms > 0 ? '-' : '';
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const secMs = ms % 60000;
  let out = 'PT';
  if (h) out += `${h}H`;
  if (m) out += `${m}M`;
  if (secMs || (!h && !m)) {
    const whole = Math.floor(secMs / 1000);
    const frac = secMs % 1000;
    out += frac ? `${whole}.${String(frac).padStart(3, '0').replace(/0+$/, '')}S` : `${whole}S`;
  }
  return `${sign}${out}`;
}

/**
 * Level or gain in decibels with one decimal, e.g. −12 → "−12.0 dB", 3 → "+3.0 dB", 0 → "0.0 dB",
 * −Infinity → "−∞ dB".
 * @param {number} db
 * @param {{ unit?: string, decimals?: number }} [opts] unit defaults to "dB" (use "dBFS" for levels)
 * @returns {string}
 */
export function fmtDb(db, { unit = 'dB', decimals = 1 } = {}) {
  if (db === -Infinity) return `${MINUS}∞ ${unit}`;
  if (db === Infinity) return `+∞ ${unit}`;
  if (!finite(db)) return `${DASH} ${unit}`;
  const text = Math.abs(db).toFixed(decimals);
  const zero = Number(text) === 0;
  const sign = zero ? '' : db < 0 ? MINUS : '+';
  return `${sign}${text} ${unit}`;
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/**
 * Byte count in decimal (SI) units: "512 B", "1.6 MB", "412 MB", "1.2 GB". One decimal below 10 units.
 * @param {number} n bytes
 * @returns {string}
 */
export function fmtBytes(n) {
  if (!finite(n) || n < 0) return DASH;
  if (n < 1000) return `${Math.round(n)} B`;
  let i = 0;
  let v = n;
  while (v >= 1000 && i < BYTE_UNITS.length - 1) {
    v /= 1000;
    i++;
  }
  let text = v < 10 ? v.toFixed(1) : String(Math.round(v));
  if (Number(text) >= 1000 && i < BYTE_UNITS.length - 1) {
    i++;
    text = (v / 1000).toFixed(1);
  }
  return `${text} ${BYTE_UNITS[i]}`;
}

/**
 * Tempo, e.g. `fmtBpm(118.46)` → "118.5 BPM", `fmtBpm(120, 0)` → "120 BPM".
 * @param {number|null|undefined} bpm
 * @param {number} [decimals=1]
 * @returns {string} "—" when unknown
 */
export function fmtBpm(bpm, decimals = 1) {
  if (!finite(bpm)) return DASH;
  return `${bpm.toFixed(decimals)} BPM`;
}

/**
 * A fraction as a percentage, e.g. `fmtPct(0.82)` → "82%", `fmtPct(1)` → "100%".
 * @param {number} x fraction (1 = 100 %)
 * @param {number} [decimals=0]
 * @returns {string}
 */
export function fmtPct(x, decimals = 0) {
  if (!finite(x)) return DASH;
  const text = (x * 100).toFixed(decimals);
  return `${Number(text) === 0 ? text.replace('-', '') : text.replace('-', MINUS)}%`;
}

/**
 * Musical position for display, 1-based: `barBeat(11, 2)` → "Bar 12.3".
 * Takes the 0-based `bar` and `beat` that `Grid.musicalPos()` returns (beat = 0-based index within the bar).
 * Bar −1 (the pickup) shows as "Pickup.3"; a missing beat shows the bar only ("Bar 12").
 * @param {number} bar 0-based bar index (−1 = pickup)
 * @param {number|null} [beat] 0-based beat within the bar
 * @returns {string}
 */
export function barBeat(bar, beat) {
  if (!finite(bar)) return DASH;
  const head = bar < 0 ? 'Pickup' : `Bar ${Math.floor(bar) + 1}`;
  return finite(beat) ? `${head}.${Math.floor(beat) + 1}` : head;
}
