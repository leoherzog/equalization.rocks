// Instrument input: getUserMedia with all voice processing off, and the channel-picking chain
// (ARCHITECTURE.md §2.11; [IN §8.1]).
//
// The input is never connected to `destination`: the player monitors through the amp or the
// interface's direct monitor, and software monitoring would feed back and add latency.
//
// Browser only; nothing runs at import time.

/**
 * @typedef {{ stream: MediaStream, track: MediaStreamTrack, settings: MediaTrackSettings }} InstrumentInput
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
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      voiceIsolation: false,
      channelCount: { ideal: 2 },
      latency: { ideal: 0 },
    },
    video: false,
  });
  const track = stream.getAudioTracks()[0];
  return { stream, track, settings: track.getSettings() };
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

/**
 * The audio inputs (`kind === 'audioinput'`). Labels are empty until input permission is granted.
 * @returns {Promise<MediaDeviceInfo[]>}
 */
export async function listInputs() {
  if (!globalThis.navigator?.mediaDevices?.enumerateDevices) return [];
  const all = await navigator.mediaDevices.enumerateDevices();
  return all.filter((d) => d.kind === 'audioinput');
}
