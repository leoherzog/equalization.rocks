// The shared instrument-input service, `ctx.services.input` (ARCHITECTURE.md §2.11, §8.6, §10.1).
//
// The single owner of the instrument input. Follow mode (R3) and the latency bench (B1) both get
// their audio through openChain(): every chain has a stable one-channel `mono` GainNode, fed from
// the one shared MediaStream through `makeInputChain` ([IN §8.1]). A chain follows the selected
// channel unless it was opened with its own `channel` (the bench opens one on the loopback channel
// without changing the Follow selection). Changing the device or channel re-feeds open chains in
// place, so whatever is connected to `mono` (the capture worklet) stays connected. The stream is
// open only while at least one chain is open; allow() opens it once (from a click) to obtain
// permission and device labels.
//
// Writes `store.input` = `{granted, deviceId, label, channel, channels, test}` (§2.3; `test` is
// true while a test source is set). The selection `{deviceId, label, channel}` persists in
// localStorage under `session.input.v1`, and the label is the fallback match when a deviceId
// changes [IN §8.1].
//
// Test hook (only when `navigator.webdriver === true` on localhost, §12): setTestSource(node)
// replaces what feeds every chain's `mono` on that node's context, so specs can play an
// AudioBufferSourceNode as the instrument without getUserMedia (§13.1).
//
// Browser only; nothing runs at import time.

import { LS } from '../contracts/constants.js';
import { EV, emit } from '../contracts/events.js';
import { isInputChannel, listInputs as listAudioInputs, makeInputChain, openInstrumentInput } from './input.js';

/** localStorage key of the persisted selection `{deviceId, label, channel}` (`LS.input`). */
export const INPUT_STORAGE_KEY = LS.input;

/** `deviceId` reported in `store.input` while a test source is set. */
export const TEST_DEVICE_ID = 'test-source';

/** @typedef {import('./input.js').InputChannel} InputChannel */

/**
 * `store.input`.
 * @typedef {{ granted: boolean, deviceId: string, label: string, channel: InputChannel, channels: number, test: boolean }} InputState
 */

/**
 * A chain returned by openChain(). `stream`, `src` and `split` describe the current feed and change
 * when the device, the channel or the test source changes; `mono` never does.
 * @typedef {{ readonly stream: MediaStream|null, readonly src: AudioNode|null,
 *             readonly split: ChannelSplitterNode|null, readonly mono: GainNode,
 *             readonly channel: InputChannel, readonly closed: boolean, close(): void }} InputChainHandle
 */

/**
 * `ctx.services.input`.
 * @typedef {{ allow(): Promise<InputState>, list(): Promise<MediaDeviceInfo[]>,
 *             select(sel: { deviceId?: string, channel?: InputChannel }): Promise<InputState>,
 *             readonly current: InputState,
 *             openChain(audioCtx: BaseAudioContext, opts?: { channel?: InputChannel }): Promise<InputChainHandle>,
 *             setTestSource?: (node: AudioNode|null) => void }} InputService
 */

/**
 * Are test hooks allowed here (`navigator.webdriver === true` on localhost, §12)?
 * @returns {boolean}
 */
export function testHooksEnabled() {
  const host = globalThis.location?.hostname;
  return globalThis.navigator?.webdriver === true && (host === 'localhost' || host === '127.0.0.1' || host === '[::1]');
}

/**
 * Register `ctx.services.input` and publish `store.input`. Resolves after the microphone
 * permission state has been read (a persisted grant counts as granted).
 * @param {import('../contracts/types.js').AppContext} ctx
 * @returns {Promise<void>}
 */
export async function install(ctx) {
  const svc = createInputService(ctx);
  ctx.services.input = svc;
  await svc.ready;
}

/**
 * Create the input service without registering it (install() uses this).
 * @param {Partial<import('../contracts/types.js').AppContext>} ctx
 * @param {{ testHooks?: boolean,
 *           openInput?: (deviceId?: string) => Promise<import('./input.js').InstrumentInput>,
 *           listInputs?: () => Promise<MediaDeviceInfo[]> }} [opts]
 *   test hooks default to testHooksEnabled(); `openInput` and `listInputs` default to the real
 *   getUserMedia and enumerateDevices wrappers (tests pass stand-ins, since no automated test may
 *   call getUserMedia, §13.1)
 * @returns {InputService & { ready: Promise<void> }}
 */
export function createInputService(ctx, {
  testHooks = testHooksEnabled(),
  openInput = openInstrumentInput,
  listInputs = listAudioInputs,
} = {}) {
  const saved = loadSelection();
  /** The real selection; `store.input` overlays the test source on it. */
  const state = {
    granted: false,
    deviceId: saved.deviceId,
    label: saved.label,
    channel: /** @type {InputChannel} */ (saved.channel),
    channels: 0,
  };
  /** @type {MediaStream|null} */
  let stream = null;
  /** Device id the open `stream` came from (meaningful only while `stream` is set). */
  let streamDeviceId = '';
  /** @type {Promise<MediaStream>|null} */
  let opening = null;
  /** @type {AudioNode|null} */
  let testSource = null;
  /** @type {Set<Chain>} */
  const chains = new Set();

  /**
   * @typedef {{ kind: 'test', node: AudioNode } |
   *           { kind: 'stream', stream: MediaStream, src: MediaStreamAudioSourceNode, split: ChannelSplitterNode, mono: GainNode }} Feed
   * @typedef {{ ac: BaseAudioContext, fixed: InputChannel|null, mono: GainNode, feed: Feed|null }} Chain
   */

  /** @returns {InputState} */
  function published() {
    if (testSource) {
      return { granted: true, deviceId: TEST_DEVICE_ID, label: 'Test source', channel: state.channel, channels: 1, test: true };
    }
    return { ...state, test: false };
  }

  function publish() {
    ctx.store?.set('input', published());
  }

  function persist() {
    try {
      globalThis.localStorage?.setItem(INPUT_STORAGE_KEY, JSON.stringify({ deviceId: state.deviceId, label: state.label, channel: state.channel }));
    } catch { /* storage unavailable or full: the selection just does not persist */ }
  }

  /** @param {Chain} chain */
  function unwire(chain) {
    const f = chain.feed;
    chain.feed = null;
    if (!f) return;
    if (f.kind === 'test') {
      try { f.node.disconnect(chain.mono); } catch { /* not connected */ }
    } else {
      f.mono.disconnect();
      f.split.disconnect();
      f.src.disconnect();
    }
  }

  /** Feed a chain from the test source (same context) or the stream, else leave it silent. @param {Chain} chain */
  function wire(chain) {
    unwire(chain);
    if (testSource && testSource.context === chain.ac) {
      testSource.connect(chain.mono);
      chain.feed = { kind: 'test', node: testSource };
    } else if (stream) {
      const inner = makeInputChain(chain.ac, stream, chain.fixed ?? state.channel);
      inner.mono.connect(chain.mono);
      chain.feed = { kind: 'stream', stream, ...inner };
    }
  }

  function rewireAll() {
    for (const chain of chains) wire(chain);
  }

  /** Does any open chain need the real stream (not fed by the test source)? */
  function streamNeeded() {
    for (const chain of chains) if (!(testSource && testSource.context === chain.ac)) return true;
    return false;
  }

  /** @param {MediaStream|null} s */
  function stopStream(s) {
    if (s) for (const t of s.getTracks()) t.stop();
  }

  /**
   * Adopt a newly opened input as the current stream and record what it is.
   * @param {import('./input.js').InstrumentInput} input
   */
  function adopt(input) {
    const old = stream;
    stream = input.stream;
    state.granted = true;
    state.deviceId = input.settings.deviceId ?? state.deviceId;
    streamDeviceId = state.deviceId;
    state.label = input.track.label || state.label;
    state.channels = input.settings.channelCount ?? 1;
    input.track.addEventListener('ended', () => {
      if (stream !== input.stream) return;
      stream = null;
      for (const chain of chains) if (chain.feed?.kind === 'stream') unwire(chain);
      console.warn('input-service: the audio input track ended');
      if (ctx.bus) {
        emit(ctx.bus, EV.ERROR, {
          message: 'The audio input stopped. Check that the interface is connected, then choose the input again.',
          fatal: false,
        });
      }
    });
    rewireAll();
    if (old && old !== stream) stopStream(old);
    persist();
    publish();
  }

  /**
   * Open the selected device (falling back to a device with the saved label, then the default
   * input when the saved deviceId is gone).
   * @param {string} deviceId
   * @returns {Promise<import('./input.js').InstrumentInput>}
   */
  async function openDevice(deviceId) {
    try {
      return await openInput(deviceId || undefined);
    } catch (e) {
      const name = /** @type {any} */ (e)?.name;
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        state.granted = false;
        publish();
        throw e;
      }
      if (!deviceId || (name !== 'OverconstrainedError' && name !== 'NotFoundError')) throw e;
      const byLabel = state.label ? (await listInputs()).find((d) => d.label === state.label && d.deviceId !== deviceId) : undefined;
      if (byLabel) {
        try { return await openInput(byLabel.deviceId); } catch { /* fall through to the default */ }
      }
      console.warn(`input-service: input ${deviceId} is unavailable (${name}); using the default input`);
      return openInput(undefined);
    }
  }

  /** The current stream, opened on demand (concurrent callers share one getUserMedia). */
  async function acquire() {
    if (stream) return stream;
    if (!opening) {
      opening = openDevice(state.deviceId)
        .then((input) => { adopt(input); return input.stream; })
        .finally(() => { opening = null; });
    }
    return opening;
  }

  /** Stop the stream when no open chain uses it. */
  function releaseIfUnused() {
    if (stream && !streamNeeded()) {
      const s = stream;
      stream = null;
      for (const chain of chains) if (chain.feed?.kind === 'stream') unwire(chain);
      stopStream(s);
    }
  }

  async function readPermission() {
    try {
      const status = await navigator.permissions.query({ name: /** @type {PermissionName} */ ('microphone') });
      const apply = async () => {
        if (status.state === 'granted') {
          state.granted = true;
          await refreshLabel();
        } else if (!stream) {
          state.granted = false;
        }
        publish();
      };
      status.addEventListener('change', () => { apply().catch(() => {}); });
      await apply();
    } catch {
      publish(); // no Permissions API for the microphone: allow() decides
    }
  }

  /** With permission, labels are visible: fill in the saved device's label, or re-find it by label. */
  async function refreshLabel() {
    const inputs = await listInputs();
    const byId = state.deviceId ? inputs.find((d) => d.deviceId === state.deviceId) : undefined;
    if (byId) {
      if (byId.label) state.label = byId.label;
    } else if (state.label) {
      const byLabel = inputs.find((d) => d.label === state.label);
      if (byLabel) state.deviceId = byLabel.deviceId;
    }
  }

  /** @type {InputService & { ready: Promise<void> }} */
  const svc = {
    ready: Promise.resolve(),

    get current() {
      return published();
    },

    /**
     * Ask for input permission (call it from a click: it may show the browser's prompt). Opens the
     * selected input once to learn its id, label and channel count, then closes it again unless a
     * chain is using it. Rejects with the getUserMedia error (NotAllowedError when refused).
     */
    async allow() {
      if (testSource) return published();
      if (stream) return published();
      await acquire();
      releaseIfUnused();
      return published();
    },

    /** The audio inputs (labels are empty until permission is granted). */
    list() {
      return listInputs();
    },

    /**
     * Choose the device and/or the channel (0 = input 1, 1 = input 2, 'sum'). Open chains follow
     * the change in place (chains opened with their own channel keep it).
     */
    async select({ deviceId, channel } = {}) {
      if (channel !== undefined && !isInputChannel(channel)) throw new TypeError(`input.select: channel must be 0, 1 or 'sum', got ${String(channel)}`);
      if (deviceId !== undefined && typeof deviceId !== 'string') throw new TypeError('input.select: deviceId must be a string');
      const deviceChanged = deviceId !== undefined && deviceId !== state.deviceId;
      if (channel !== undefined) state.channel = channel;
      if (deviceChanged) {
        state.deviceId = deviceId;
        const match = (await listInputs()).find((d) => d.deviceId === deviceId);
        // An open of the previous selection may be in flight (allow() or openChain()): let it finish
        // first. It adopts and records the device it opened, which would otherwise overwrite this choice.
        if (opening) await opening.catch(() => {});
        if (!(stream && streamDeviceId === deviceId)) {
          state.deviceId = deviceId;
          state.label = match?.label ?? '';
          state.channels = 0;
          if (stream) {
            adopt(await openDevice(deviceId)); // re-feeds open chains, then stops the old stream
            releaseIfUnused(); // allow() may have released the stream while this open was running
            return published();
          }
        }
      }
      if (channel !== undefined) {
        for (const chain of chains) if (chain.fixed === null && chain.feed?.kind === 'stream') wire(chain);
      }
      persist();
      publish();
      return published();
    },

    /**
     * Open a chain on `audioCtx`. Its `mono` carries the selected channel (or `opts.channel`) of the
     * selected input, or the test source when one is set on this context. Opens the input stream if
     * it is not open yet (after allow(), without a prompt).
     */
    async openChain(audioCtx, { channel } = {}) {
      if (channel !== undefined && !isInputChannel(channel)) throw new TypeError(`input.openChain: channel must be 0, 1 or 'sum', got ${String(channel)}`);
      if (testSource !== null && testSource.context !== audioCtx) {
        // Falling through to getUserMedia here would hang a headless test (§13.1): fail loudly.
        throw new Error('input.openChain: the test source belongs to another AudioContext');
      }
      /** @type {Chain} */
      const chain = {
        ac: audioCtx,
        fixed: channel ?? null,
        mono: new GainNode(audioCtx, { channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers' }),
        feed: null,
      };
      // Registered before the await, so a chain closing meanwhile does not release the stream.
      chains.add(chain);
      if (testSource === null) {
        try {
          await acquire();
        } catch (e) {
          chains.delete(chain);
          releaseIfUnused();
          throw e;
        }
      }
      if (!chain.feed) wire(chain); // a freshly adopted stream has already fed every registered chain
      let closed = false;
      return {
        get stream() { return chain.feed?.kind === 'stream' ? chain.feed.stream : null; },
        get src() { return chain.feed ? (chain.feed.kind === 'stream' ? chain.feed.src : chain.feed.node) : null; },
        get split() { return chain.feed?.kind === 'stream' ? chain.feed.split : null; },
        mono: chain.mono,
        get channel() { return chain.fixed ?? state.channel; },
        get closed() { return closed; },
        close() {
          if (closed) return;
          closed = true;
          unwire(chain);
          chain.mono.disconnect();
          chains.delete(chain);
          releaseIfUnused();
        },
      };
    },
  };

  if (testHooks) {
    /**
     * Test hook: feed every chain on `node.context` (open now or opened later) from `node` instead
     * of the input stream, and report `{granted: true, deviceId: 'test-source', test: true}` in
     * `store.input`. `null` restores the stream feed (silent if the stream is not open).
     * @param {AudioNode|null} node
     */
    svc.setTestSource = (node) => {
      if (node !== null && !(node instanceof AudioNode)) throw new TypeError('input.setTestSource: expected an AudioNode or null');
      testSource = node;
      rewireAll();
      releaseIfUnused();
      publish();
    };
  }

  svc.ready = readPermission();
  return svc;
}

/** @returns {{ deviceId: string, label: string, channel: InputChannel }} */
function loadSelection() {
  /** @type {{ deviceId: string, label: string, channel: InputChannel }} */
  const sel = { deviceId: '', label: '', channel: 0 };
  try {
    const raw = globalThis.localStorage?.getItem(INPUT_STORAGE_KEY);
    if (!raw) return sel;
    const o = JSON.parse(raw);
    if (typeof o?.deviceId === 'string') sel.deviceId = o.deviceId;
    if (typeof o?.label === 'string') sel.label = o.label;
    if (isInputChannel(o?.channel)) sel.channel = o.channel;
  } catch { /* corrupt or unavailable: defaults */ }
  return sel;
}
