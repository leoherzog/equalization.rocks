// The shared instrument-input service, `ctx.services.input` (ARCHITECTURE.md §2.11, §8.6, §10.1).
//
// The single owner of the instrument input. Follow mode (R3) and the latency bench (B1) both get
// their audio through openChain(): every chain has a stable one-channel `mono` GainNode, fed from
// the one shared MediaStream through `makeInputChain` ([IN §8.1]). A chain follows the selected
// channel unless it was opened with its own `channel` (the bench opens one on the loopback channel
// without changing the Follow selection). Changing the device or channel re-feeds open chains in
// place, so whatever is connected to `mono` (the capture worklet) stays connected. Device choices run
// one after another, and one that cannot be opened leaves the previous input selected. The stream is
// open only while at least one chain is open; allow() opens it once (from a click) to obtain
// permission and device labels. An input that drops out is opened again when it is chosen or when the
// browser lists it again.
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
 * The options of an input-device select: the test source alone while one is set, else the listed devices, the
 * saved device when it is not among them, and "Default input" (value '') when no device is chosen or listed.
 * Without permission there is nothing to choose, so the select's placeholder shows.
 * @param {Partial<InputState>|null|undefined} state `store.input`
 * @param {readonly { deviceId: string, label: string }[]} devices what list() resolved to
 * @returns {{ value: string, label: string }[]}
 */
export function inputOptions(state, devices) {
  const { granted = false, test = false, deviceId = '', label = '' } = state ?? {};
  if (test) return [{ value: deviceId, label: label || 'Test source' }];
  if (!granted) return [];
  const opts = devices.filter((d) => d.deviceId).map((d, i) => ({ value: d.deviceId, label: d.label || `Input ${i + 1}` }));
  const listed = (/** @type {string} */ id) => opts.some((o) => o.value === id);
  if (deviceId && !listed(deviceId)) opts.push({ value: deviceId, label: label || 'Selected input' });
  if (!opts.length || (!deviceId && !listed('default'))) opts.push({ value: '', label: 'Default input' });
  return opts;
}

/**
 * What to tell the player when allow() or a device choice was rejected.
 * @param {unknown} err the getUserMedia error
 * @returns {string}
 */
export function inputErrorText(err) {
  const { name, message } = /** @type {any} */ (err) ?? {};
  if (name === 'NotAllowedError') return 'Audio input was blocked. Allow the microphone for this site in the browser’s address bar, then try again.';
  return `The audio input could not be opened: ${message ?? err}`;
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
 *           listInputs?: () => Promise<MediaDeviceInfo[]>,
 *           mediaDevices?: EventTarget }} [opts]
 *   test hooks default to testHooksEnabled(); `openInput` and `listInputs` default to the real
 *   getUserMedia and enumerateDevices wrappers (tests pass stand-ins, since no automated test may
 *   call getUserMedia, §13.1); `mediaDevices` fires `devicechange`
 * @returns {InputService & { ready: Promise<void> }}
 */
export function createInputService(ctx, {
  testHooks = testHooksEnabled(),
  openInput = openInstrumentInput,
  listInputs = listAudioInputs,
  mediaDevices = globalThis.navigator?.mediaDevices,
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
  /** The one open in flight, for a chain or for a device choice. @type {Promise<MediaStream>|null} */
  let opening = null;
  /** Settles when the last device choice made so far has finished. @type {Promise<unknown>} */
  let choosing = Promise.resolve();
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
   * @param {{ deviceId: string, label: string }} asked used where the browser does not name the device
   */
  function adopt(input, asked) {
    const old = stream;
    stream = input.stream;
    state.granted = true;
    state.deviceId = input.settings.deviceId ?? asked.deviceId;
    streamDeviceId = state.deviceId;
    state.label = input.track.label || asked.label;
    state.channels = input.settings.channelCount ?? 1;
    input.track.addEventListener('ended', () => {
      if (stream !== input.stream) return;
      stream = null;
      for (const chain of chains) if (chain.feed?.kind === 'stream') unwire(chain);
      console.warn('input-service: the audio input track ended');
      if (ctx.bus) {
        emit(ctx.bus, EV.ERROR, {
          message: 'The audio input stopped. Reconnect the interface to carry on, or choose another input.',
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
   * Open a device (falling back to a device with the same label, then the default input when the deviceId
   * is gone).
   * @param {string} deviceId
   * @param {string} label
   * @returns {Promise<import('./input.js').InstrumentInput>}
   */
  async function openDevice(deviceId, label) {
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
      const byLabel = label ? (await listInputs()).find((d) => d.label === label && d.deviceId !== deviceId) : undefined;
      if (byLabel) {
        try { return await openInput(byLabel.deviceId); } catch { /* fall through to the default */ }
      }
      console.warn(`input-service: input ${deviceId} is unavailable (${name}); using the default input`);
      return openInput(undefined);
    }
  }

  /**
   * Open a device and make it the current input. A rejection leaves the selection as it was.
   * @param {string} deviceId @param {string} label
   * @returns {Promise<MediaStream>}
   */
  function open(deviceId, label) {
    opening = openDevice(deviceId, label)
      .then((input) => { adopt(input, { deviceId, label }); return input.stream; })
      .finally(() => { opening = null; });
    return opening;
  }

  /** The current stream, opened on demand (concurrent callers share one getUserMedia). */
  async function acquire() {
    return stream ?? opening ?? open(state.deviceId, state.label);
  }

  /**
   * Select a device: open it when a stream is open or a chain waits for one, else only record it.
   * @param {string} deviceId
   */
  async function chooseDevice(deviceId) {
    const match = (await listInputs()).find((d) => d.deviceId === deviceId);
    // The open in flight records the device it opened, which would otherwise overwrite this choice.
    while (opening) await opening.catch(() => {});
    if (stream && streamDeviceId === deviceId) {
      state.deviceId = deviceId;
    } else if (stream || streamNeeded()) {
      await open(deviceId, match?.label ?? ''); // re-feeds open chains, then stops the old stream
      releaseIfUnused(); // allow() may have released the stream while this open was running
    } else if (deviceId !== state.deviceId) {
      state.deviceId = deviceId;
      state.label = match?.label ?? '';
      state.channels = 0;
    }
  }

  /** Run a device job after the ones already queued. @param {() => Promise<void>} job */
  function queueDevice(job) {
    const p = choosing.then(job);
    choosing = p.catch(() => {});
    return p;
  }

  /** Open the selected input again once the browser lists it after its track ended. */
  async function reopenIfBack() {
    if (stream || opening || !streamNeeded()) return;
    const { deviceId, label } = state;
    const inputs = await listInputs();
    const back = inputs.find((d) => d.deviceId === deviceId && (!label || d.label === label))
      ?? inputs.find((d) => label !== '' && d.label === label);
    if (!back || stream || opening || !streamNeeded()) return;
    await open(back.deviceId, back.label);
    releaseIfUnused();
    ctx.announce?.('The audio input is connected again.');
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
     * the change in place (chains opened with their own channel keep it). Rejects when the device cannot
     * be opened; the previous input then stays selected.
     */
    async select({ deviceId, channel } = {}) {
      if (channel !== undefined && !isInputChannel(channel)) throw new TypeError(`input.select: channel must be 0, 1 or 'sum', got ${String(channel)}`);
      if (deviceId !== undefined && typeof deviceId !== 'string') throw new TypeError('input.select: deviceId must be a string');
      if (channel !== undefined) {
        state.channel = channel;
        for (const chain of chains) if (chain.fixed === null && chain.feed?.kind === 'stream') wire(chain);
      }
      if (deviceId !== undefined) await queueDevice(() => chooseDevice(deviceId));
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

  mediaDevices?.addEventListener?.('devicechange', () => {
    queueDevice(reopenIfBack).catch((e) => console.warn('input-service: the audio input could not be opened again', e));
  });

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
