// BLE-MIDI 1.0 packet parser (ARCHITECTURE.md §2.12, [IN §3]).
//
// Packet format, as implemented by BlueZ profiles/midi/libmidi.c (restated, not copied): byte 0 is the
// header 0b10hhhhhh carrying the 6 high bits of a 13-bit millisecond timestamp; every full MIDI message
// is preceded by a timestamp byte 0b1lllllll (7 low bits); a low part that goes down within a packet
// means the high part rolled over. Running status may follow with or without its own timestamp byte,
// real-time bytes (F8–FF) may be interleaved, and SysEx may span packets (a continuation packet is the
// header followed by raw data bytes; the closing F7 has a timestamp byte in front of it).
//
// Pure module: no browser globals. Parser state lives in a `BleMidiState`, one per connection.

/**
 * Length in bytes (status included) of a MIDI message that starts with `status`; 0 for a data byte.
 * @param {number} status
 * @returns {number}
 */
export function midiMessageLength(status) {
  if (status < 0x80) return 0;
  if (status < 0xC0) return 3;          // 8n note off, 9n note on, An poly aftertouch, Bn CC
  if (status < 0xE0) return 2;          // Cn program change, Dn channel aftertouch
  if (status < 0xF0) return 3;          // En pitch bend
  switch (status) {
    case 0xF1: case 0xF3: return 2;     // MTC quarter frame, song select
    case 0xF2: return 3;                // song position
    default: return 1;                  // F4/F5 undefined, F6 tune request, F8–FF real-time (F0/F7 handled apart)
  }
}

/** @typedef {{ runningStatus: number, sysex: number[] | null }} BleMidiState  one per connection */

/** @returns {BleMidiState} a fresh parser state (no running status, no open SysEx) */
export const createBleMidiState = () => ({ runningStatus: 0, sysex: null });

/**
 * Parse one BLE-MIDI 1.0 packet (a notification value of the MIDI I/O characteristic).
 * Malformed packets (shorter than 2 bytes, or a byte 0 that is not a header) yield no messages.
 * A message cut off at the end of a packet is dropped (BLE-MIDI never splits non-SysEx messages).
 * @param {DataView} dv
 * @param {BleMidiState} st parser state of this connection, updated in place
 * @returns {{ t: number, data: Uint8Array }[]} t = device timestamp in ms (0..8191)
 */
export function parseBleMidiPacket(dv, st) {
  /** @type {{ t: number, data: Uint8Array }[]} */
  const out = [];
  const n = dv.byteLength;
  if (n < 2) return out;
  const header = dv.getUint8(0);
  if ((header & 0xC0) !== 0x80) return out;            // not a BLE-MIDI header
  let tsHigh = header & 0x3F;
  let tsLow = -1;
  let i = 1;
  const ts = () => ((tsHigh << 7) | Math.max(tsLow, 0)) & 0x1FFF;
  const take = (/** @type {number} */ status, /** @type {number} */ from, /** @type {number} */ count) => {
    const msg = new Uint8Array(1 + count);
    msg[0] = status;
    for (let k = 0; k < count; k++) msg[1 + k] = dv.getUint8(from + k);
    return msg;
  };
  while (i < n) {
    let b = dv.getUint8(i);
    if (!(b & 0x80)) {
      // A data byte with no timestamp in front: SysEx continuation or running status.
      if (st.sysex) { st.sysex.push(b); i++; continue; }
      if (!st.runningStatus) { i++; continue; }         // stray data byte
      const need = midiMessageLength(st.runningStatus) - 1;
      if (i + need > n) break;
      out.push({ t: ts(), data: take(st.runningStatus, i, need) });
      i += need;
      continue;
    }
    // A timestamp byte.
    const low = b & 0x7F;
    if (tsLow >= 0 && low < tsLow) tsHigh = (tsHigh + 1) & 0x3F;
    tsLow = low;
    i++;
    if (i >= n) break;
    b = dv.getUint8(i);
    if (b & 0x80) {
      if (b >= 0xF8) { out.push({ t: ts(), data: Uint8Array.of(b) }); i++; continue; } // real-time
      if (b === 0xF0) { st.sysex = [0xF0]; st.runningStatus = 0; i++; continue; }
      if (b === 0xF7) {
        if (st.sysex) { st.sysex.push(0xF7); out.push({ t: ts(), data: Uint8Array.from(st.sysex) }); }
        st.sysex = null;
        i++;
        continue;
      }
      st.sysex = null;                                   // any other status aborts an open SysEx
      const len = midiMessageLength(b);
      if (i + len > n) break;
      st.runningStatus = b < 0xF0 ? b : 0;               // system common clears running status
      out.push({ t: ts(), data: take(b, i + 1, len - 1) });
      i += len;
    } else {
      // A timestamp followed by a data byte: running status with its own timestamp.
      if (st.sysex) { st.sysex.push(b); i++; continue; }
      if (!st.runningStatus) { i++; continue; }
      const need = midiMessageLength(st.runningStatus) - 1;
      if (i + need > n) break;
      out.push({ t: ts(), data: take(st.runningStatus, i, need) });
      i += need;
    }
  }
  return out;
}
