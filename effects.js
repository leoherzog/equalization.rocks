// Effect metadata, the decibel format and DSP helpers shared by the Signal Chain and Mixer tabs, and the stored form
// of a signal chain. Pure at import time.

/** `defaults` and `ranges` ([min, max]) name the same settings. */
export const EFFECTS = {
  equalization: {
    label: 'Equalization',
    icon: 'sliders',
    description: 'Changes the volume on specific lower or higher frequencies which changes how things sound.',
    defaults: { sub: 0, low: 0, lowMid: 0, mid: 0, highMid: 0, presence: 0, high: 0, brilliance: 0, air: 0 },
    ranges: {
      sub: [-12, 12], low: [-12, 12], lowMid: [-12, 12], mid: [-12, 12], highMid: [-12, 12],
      presence: [-12, 12], high: [-12, 12], brilliance: [-12, 12], air: [-12, 12],
    },
  },
  compressor: {
    label: 'Compressor',
    icon: 'compress',
    description: 'Makes the quiet parts louder and the loud parts quieter.',
    defaults: { threshold: -24, ratio: 4, attack: 10, release: 100 },
    ranges: { threshold: [-60, 0], ratio: [1, 20], attack: [0, 200], release: [10, 1000] },
  },
  delay: {
    label: 'Delay',
    icon: 'clock',
    description: 'Adds an echo by repeating the sound after a short pause.',
    defaults: { time: 250, feedback: 30, mix: 50 },
    ranges: { time: [1, 2000], feedback: [0, 100], mix: [0, 100] },
  },
  reverb: {
    label: 'Reverb',
    icon: 'church',
    description: 'Simulates the sound of a room, from a small closet to a cathedral.',
    defaults: { decay: 2, mix: 50 },
    ranges: { decay: [0.1, 5], mix: [0, 100] },
  },
  distortion: {
    label: 'Distortion',
    icon: 'bolt',
    description: 'Adds grit and crunch by clipping the audio signal.',
    defaults: { drive: 50, mix: 50 },
    ranges: { drive: [0, 100], mix: [0, 100] },
  },
  gate: {
    label: 'Noise Gate',
    icon: 'door-closed',
    description: 'Silences the sound when it drops below a certain volume, cutting out background noise.',
    defaults: { threshold: -40, attack: 5, release: 50 },
    ranges: { threshold: [-80, 0], attack: [0, 100], release: [5, 500] },
  },
  panner: {
    label: 'Stereo Panner',
    icon: 'arrows-left-right',
    description: 'Moves the sound left or right in the stereo field.',
    defaults: { pan: 0 },
    ranges: { pan: [-100, 100] },
  },
};

/** Formats decibels with a plus sign or a true minus sign, which is as wide as the plus. */
export const signedDb = (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v)} dB`;

/**
 * Builds a stereo reverb impulse response: noise under a (1 - t/decay)^decay envelope, silent at `decay` seconds.
 * @param {BaseAudioContext} ctx Context whose sample rate the buffer uses.
 * @param {number} decay Tail length in seconds, also the envelope exponent.
 * @returns {AudioBuffer}
 */
export function makeImpulseResponse(ctx, decay) {
  const rate = ctx.sampleRate;
  const length = Math.max(rate * decay, 1);
  const buffer = ctx.createBuffer(2, length, rate);
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, decay);
    }
  }
  return buffer;
}

/**
 * Builds a soft-clip WaveShaper curve. The shaper's input range -1..1 stands for signal levels -headroom..headroom,
 * so the node feeding the shaper must scale by 1 / headroom.
 * @param {number} drive 0..100; 0 is a straight line.
 * @param {number} [headroom] Signal level at the curve's ends.
 * @returns {Float32Array}
 */
export function makeDistortionCurve(drive, headroom = 1) {
  const k = drive * 2;
  // A straight line needs only its two ends. Otherwise an odd length puts a point at exactly x = 0, so silence
  // maps to 0 and the curve adds no DC offset.
  const n = drive ? 44101 : 2;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = headroom * ((2 * i) / (n - 1) - 1);
    curve[i] = ((Math.PI + k) * x) / (Math.PI + k * Math.abs(x));
  }
  return curve;
}

/** @typedef {{ type: string, params: Record<string, number> }} Effect */

/**
 * The text that localStorage['equalization.chain'] keeps. The song is not in it.
 * @param {Effect[]} chain
 * @param {number} outputVolume
 */
export function packChain(chain, outputVolume) {
  return JSON.stringify({ v: 1, chain: chain.map(({ type, params }) => ({ type, params })), outputVolume });
}

/**
 * Read what `packChain()` wrote. An effect that this version does not know is left out, a number that is missing takes
 * its default, and one out of range the nearest value that a slider can reach.
 * @param {string|null} text
 * @returns {{ chain: Effect[], outputVolume: number }}
 */
export function unpackChain(text) {
  let stored = null;
  try {
    stored = JSON.parse(text ?? 'null');
  } catch { /* not ours: start empty */ }
  if (stored?.v !== 1 || !Array.isArray(stored.chain)) stored = { chain: [] };
  const within = (value, fallback, [min, max]) => (Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback);
  const chain = [];
  for (const effect of stored.chain) {
    if (!Object.hasOwn(EFFECTS, effect?.type)) continue;
    const { defaults, ranges } = EFFECTS[effect.type];
    const params = Object.fromEntries(Object.entries(defaults)
      .map(([key, fallback]) => [key, within(effect.params?.[key], fallback, ranges[key])]));
    chain.push({ type: effect.type, params });
  }
  return { chain, outputVolume: within(stored.outputVolume, 100, [0, 100]) };
}

/**
 * How long a chain sounds after its input has gone silent, in seconds: echoes and reverb down to -60 dB, one after
 * the other.
 * @param {Effect[]} chain
 */
export function chainTail(chain) {
  let seconds = 0;
  for (const { type, params } of chain) {
    if (type === 'reverb') seconds += params.decay;
    if (type === 'delay') seconds += (params.time / 1000) * (1 + Math.log(1e-3) / Math.log(delayFeedback(params.feedback)));
  }
  return seconds;
}

/** The gain of a delay's feedback from its setting of 0 to 100: below 1, or the echo would never end. */
export const delayFeedback = (feedback) => Math.min(feedback / 100, 0.95);
