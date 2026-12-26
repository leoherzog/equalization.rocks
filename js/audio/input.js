// Instrument input: getUserMedia with all voice processing off, and the channel-picking chain
// (ARCHITECTURE.md §2.11; [IN §8.1]).
//
// The input is never connected to `destination`: the player monitors through the amp or the
// interface's direct monitor, and software monitoring would feed back and add latency.
//
// Browser only; nothing runs at import time.

import { holdMic } from '../../shared/audio-session.js';
import { getDevice } from '../../shared/device.js';

/**
 * Echo cancellation on iPhone and iPad, the one place to change it (§15.9). Without it WebKit uses the plain input
 * unit, which the follower needs. One report says that the loudspeaker then plays about 20 dB quieter (WebKit bug
 * 333225); with it the output crackled from iOS 26.2 to 27.0.1 (326286). A test on a device decides.
 */
const IOS_ECHO_CANCELLATION = false;

/**
 * `release` gives the microphone back to the audio session: call it after the tracks have stopped.
 * @typedef {{ stream: MediaStream, track: MediaStreamTrack, settings: MediaTrackSettings, release(): void }} InstrumentInput
 */

/**
 * @typedef {{ src: MediaStreamAudioSourceNode, split: ChannelSplitterNode, mono: GainNode }} InputChain
 */

/** @typedef {0|1|'sum'} InputChannel  input 1 = channel 0, input 2 = channel 1, or the average of both */

/**
 * Is `v` a valid channel pick?
 * @param {unknown} v
 * @returns {v is InputChannel}
 */
export function isInputChannel(v) {
  return v === 0 || v === 1 || v === 'sum';
}

/**
 * Open an instrument input with echo cancellation, noise suppression, auto gain and voice
 * isolation off. `channelCount` and `latency` are `ideal` (an `exact` value that the device cannot
 * meet throws OverconstrainedError); check `settings.channelCount`, `sampleRate` and `latency`.
 * On macOS only inputs 1–2 of a larger interface are reachable [IN §8.1].
 * @param {string} [deviceId] exact device to open; the default input when empty
 * @returns {Promise<InstrumentInput>}
 */
export async function openInstrumentInput(deviceId) {
  const release = holdMic();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        echoCancellation: getDevice().ios && IOS_ECHO_CANCELLATION,
        noiseSuppression: false,
        autoGainControl: false,
        voiceIsolation: false,
        channelCount: { ideal: 2 },
        latency: { ideal: 0 },
      },
      video: false,
    });
    const track = stream.getAudioTracks()[0];
    return { stream, track, settings: track.getSettings(), release };
  } catch (e) {
    release();
    throw e;
  }
}

/**
 * Build `MediaStreamAudioSourceNode → ChannelSplitterNode(2) → mono GainNode` for one channel pick.
 * Input 1 = channel 0 (left), input 2 = channel 1 (right), `'sum'` = the average of both (a stereo
 * mic). For a mono stream, output 1 of the splitter is silent. `mono` is a one-channel node
 * (`explicit`), ready for the capture or recorder worklet; it is never connected to `destination`.
 * @param {BaseAudioContext} ctx
 * @param {MediaStream} stream
 * @param {InputChannel} [pick]
 * @returns {InputChain}
 */
export function makeInputChain(ctx, stream, pick = 0) {
  if (!isInputChannel(pick)) throw new TypeError(`makeInputChain: pick must be 0, 1 or 'sum', got ${String(pick)}`);
  const src = new MediaStreamAudioSourceNode(/** @type {AudioContext} */ (ctx), { mediaStream: stream });
  const split = new ChannelSplitterNode(ctx, { numberOfOutputs: 2 });
  const mono = new GainNode(ctx, { channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
  src.connect(split);
  if (pick === 'sum') {
    split.connect(mono, 0);
    split.connect(mono, 1);
    mono.gain.value = 0.5;
  } else {
    split.connect(mono, pick);
  }
  return { src, split, mono };
}

/** How long and how often the probe listens, and the samples that it looks back (0.7 s, more than one step). */
const PROBE = Object.freeze({ stepMs: 100, steps: 10, fftSize: 32768 });

/**
 * Listen to both channels of a running input for a second, or until the second one has sound. Safari does not tell the
 * number of channels, and a mono microphone arrives there with a second channel of zeros (WebKit bug 259193). A real
 * channel is never all zeros, not even in a quiet room.
 * @param {BaseAudioContext} ctx
 * @param {ChannelSplitterNode} split
 * @returns {Promise<[boolean, boolean]>} which of them had a sample other than 0
 */
export async function probeChannels(ctx, split) {
  /** @type {[boolean, boolean]} */
  const heard = [false, false];
  const taps = heard.map((_, channel) => {
    const tap = new AnalyserNode(ctx, { fftSize: PROBE.fftSize });
    split.connect(tap, channel);
    return tap;
  });
  const samples = new Float32Array(PROBE.fftSize);
  for (let i = 0; i < PROBE.steps && !heard[1]; i++) {
    await new Promise((resolve) => { setTimeout(resolve, PROBE.stepMs); });
    taps.forEach((tap, channel) => {
      tap.getFloatTimeDomainData(samples);
      heard[channel] ||= samples.some((v) => v !== 0);
    });
  }
  for (const tap of taps) {
    try { split.disconnect(tap); } catch { /* the chain was closed meanwhile */ }
  }
  return heard;
}

/** Names of Android's inputs, the best first. */
const ANDROID_INPUTS = Object.freeze([/usb/i, /wired/i, /speakerphone|earpiece|microphone/i]);

/**
 * The input to open on Android, where the default one is called only "Default": USB audio, else a wired headset, else
 * the phone's microphone. A Bluetooth headset is never chosen here: its delay is too long.
 * @template {{ deviceId: string, label: string }} T
 * @param {readonly T[]} inputs
 * @returns {T|undefined} undefined when none has a name, as before the permission
 */
export function pickInput(inputs) {
  const named = inputs.filter((d) => d.deviceId && d.deviceId !== 'default' && !/bluetooth/i.test(d.label));
  for (const kind of ANDROID_INPUTS) {
    const best = named.find((d) => kind.test(d.label));
    if (best) return best;
  }
  return undefined;
}

/**
 * The audio inputs (`kind === 'audioinput'`). Labels are empty until input permission is granted.
 * @returns {Promise<MediaDeviceInfo[]>}
 */
export async function listInputs() {
  if (!globalThis.navigator?.mediaDevices?.enumerateDevices) return [];
  const all = await navigator.mediaDevices.enumerateDevices();
  return all.filter((d) => d.kind === 'audioinput');
}
