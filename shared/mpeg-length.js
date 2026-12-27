// The length of an MP3 or AAC (ADTS) file, counted from the headers of its frames: only some of these files state it, and a
// browser guesses it from the first frame. For Session Musician and the Mixer on phones and tablets, which cannot hold a
// song that is too long. Pure.

export const MP3_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
export const ADTS_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
/** kbit/s of an MP3 frame, by the number in its header: MPEG-1, then MPEG-2 and 2.5. */
const MP3_KBITS = [
  [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
];

/** Read at a time. */
const CHUNK = 2 ** 20;
/** A frame with the header of the next one is never longer. */
const TWO_HEADERS = 2 ** 13 + 7;
/** The first frame lies this near to the start of the file or the end of its ID3 tag. */
const SEARCH = 2 ** 16;

/** Where the frames of an MP3 or AAC file begin: after its ID3 tag. @param {Uint8Array} b its first bytes */
export function framesAt(b) {
  if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return 0;
  const size = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
  return 10 + size + (b[5] & 0x10 ? 10 : 0);
}

/** The bytes and the seconds of the frame whose header is at `at`, or null. @param {Uint8Array} b @param {number} at */
function frameAt(b, at) {
  const [b0, b1, b2, b3, b4, b5, b6] = b.subarray(at, at + 7);
  if (b0 !== 0xff) return null;
  if ((b1 & 0xf6) === 0xf0) {
    const bytes = ((b3 & 3) << 11) | (b4 << 3) | (b5 >> 5);
    const rate = ADTS_RATES[(b2 >> 2) & 0xf];
    return rate && bytes > 7 ? { bytes, seconds: ((b6 & 3) + 1) * 1024 / rate } : null;
  }
  const version = (b1 >> 3) & 3;
  const rate = MP3_RATES[version]?.[(b2 >> 2) & 3];
  const kbits = MP3_KBITS[version === 3 ? 0 : 1][b2 >> 4];
  if ((b1 & 0xe6) !== 0xe2 || !rate || !kbits) return null;
  const samples = version === 3 ? 1152 : 576;
  return { bytes: Math.floor(samples * 125 * kbits / rate) + ((b2 >> 1) & 1), seconds: samples / rate };
}

/**
 * The length of an MP3 or AAC file in whole seconds, never more than a decoder makes of it, or null when no frames are found.
 * What lies between frames is passed over.
 * @param {Blob} file
 * @returns {Promise<number|null>}
 */
export async function mpegSeconds(file) {
  const start = framesAt(new Uint8Array(await file.slice(0, 10).arrayBuffer()));
  let seconds = 0;
  for (let from = start; from < file.size && (seconds || from < start + SEARCH);) {
    const b = new Uint8Array(await file.slice(from, from + CHUNK).arrayBuffer());
    const end = from + b.length < file.size ? b.length - TWO_HEADERS : b.length;
    let at = 0;
    for (let inStep = false; at < end && (seconds || at < SEARCH);) {
      const frame = b[at] === 0xff ? frameAt(b, at) : null;
      // Two headers in a row begin the count: one alone can be any bytes.
      inStep = frame !== null && at + frame.bytes <= b.length && (inStep || frameAt(b, at + frame.bytes) !== null);
      if (inStep) seconds += frame.seconds;
      at += inStep ? frame.bytes : 1;
    }
    from += at;
  }
  return Math.floor(seconds) || null;
}
