// The shared instrument-input service, `ctx.services.input` (ARCHITECTURE.md §2.11, §8.6, §10.1).
//
// The single owner of the instrument input. Follow mode and the latency bench both get
// their audio through openChain(): every chain has a stable one-channel `mono` GainNode, fed from
// the one shared MediaStream through `makeInputChain` ([IN §8.1]). A chain follows the selected
// channel unless it was opened with its own `channel` (the bench opens one on the loopback channel
// without changing the Follow selection). Changing the device or channel re-feeds open chains in
// place, so whatever is connected to `mono` (the capture worklet) stays connected. Device choices run
// one after another, and one that cannot be opened leaves the previous input selected. The stream is
// open only while at least one chain is open; allow() opens it once (from a click) to obtain
// permission and device labels. An input that drops out is opened again when it is chosen or when the
// browser lists it again, or by reopen(), which never takes another one in its place.
//
// Writes `store.input` = `{granted, deviceId, label, channel, channels, silent, test}` (§2.3; `channels` 0 = not
// known; `silent` says why nothing comes in from an open input; `test` is
// true while a test source is set). The selection `{deviceId, label, channel}` persists in
// localStorage under `session.input.v1`, and the label is the fallback match when a deviceId
// changes [IN §8.1]. On Android nothing is stored until the user chooses: until then the service takes the best input
// that has a name (`pickInput`), at every opening and whenever the devices change.
//
// Where the browser does not tell the number of channels (Safari), the first chain listens for it (`probeChannels`).
// A second channel of zeros, and one channel on a phone or tablet, end on input 1.
//
// Test hook (only when `navigator.webdriver === true` on localhost, §12): setTestSource(node)
// replaces what feeds every chain's `mono` on that node's context, so specs can play an
// AudioBufferSourceNode as the instrument without getUserMedia (§13.1).
//
// Browser only; nothing runs at import time.

import { getDevice } from '../../shared/device.js';
import { LS, testHooksEnabled } from '../contracts/constants.js';
import { EV, emit, on } from '../contracts/events.js';
import { isInputChannel, listInputs as listAudioInputs, makeInputChain, openInstrumentInput, pickInput, probeChannels } from './input.js';

/** localStorage key of the persisted selection `{deviceId, label, channel}` (`LS.input`). */
export const INPUT_STORAGE_KEY = LS.input;

/** `deviceId` reported in `store.input` while a test source is set. */
export const TEST_DEVICE_ID = 'test-source';

/** @typedef {import('./input.js').InputChannel} InputChannel */
/** @typedef {import('./input.js').InstrumentInput} InstrumentInput */

/**
 * `store.input`. `silent`: the system muted the open track, the track ended, or the system stopped the audio
 * (`EV.AUDIO_LIFE`); null while sound can come in.
 * @typedef {{ granted: boolean, deviceId: string, label: string, channel: InputChannel, channels: number,
 *             silent: 'muted'|'ended'|'stopped'|null, test: boolean }} InputState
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
 *             reopen(): Promise<InputState>,
 *             setTestSource?: (node: AudioNode|null) => void }} InputService
 */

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
  if (name === 'NotAllowedError') {
    const { ios, android } = getDevice();
    if (ios) return 'The microphone is blocked: allow it for this website in the browser’s page menu or in the Settings app, then try again.';
    if (android) return 'The microphone is blocked: tap the icon beside the address, allow the microphone, then try again.';
    return 'Audio input was blocked. Allow the microphone for this site in the browser’s address bar, then try again.';
  }
  if (name === 'InvalidStateError') return 'The microphone is not free now: end a call or close other apps that use it, then try again.';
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
 *           openInput?: (deviceId?: string) => Promise<InstrumentInput>,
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
  /** The open input. @type {InstrumentInput|null} */
  let live = null;
  /** Device id that `live` came from (meaningful only while it is set). */
  let liveDeviceId = '';
  /** The track of the last input ended by itself, and no other one is open. */
  let ended = false;
  /** The system stopped the audio (`EV.AUDIO_LIFE`). */
  let stopped = false;
  /** Android, and the user chose no input: the service chooses. */
  let automatic = getDevice().android && !saved.deviceId;
  /** The one open in flight, for a chain or for a device choice. @type {Promise<void>|null} */
  let opening = null;
  /** The search for the number of channels, while it runs. @type {Promise<void>|null} */
  let probing = null;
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
    const halted = stopped ? 'stopped' : null;
    if (testSource) {
      return { granted: true, deviceId: TEST_DEVICE_ID, label: 'Test source', channel: state.channel, channels: 1, silent: halted, test: true };
    }
    // What is wrong with the track comes first: it stays when the audio runs again.
    return { ...state, silent: ended ? 'ended' : live?.track.muted ? 'muted' : halted, test: false };
  }

  function publish() {
    ctx.store?.set('input', published());
  }

  function persist() {
    const { deviceId, label } = automatic ? { deviceId: '', label: '' } : state;
    try {
      globalThis.localStorage?.setItem(INPUT_STORAGE_KEY, JSON.stringify({ deviceId, label, channel: state.channel }));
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
    } else if (live) {
      const inner = makeInputChain(chain.ac, live.stream, chain.fixed ?? state.channel);
      inner.mono.connect(chain.mono);
      chain.feed = { kind: 'stream', stream: live.stream, ...inner };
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

  /** @param {InstrumentInput} input */
  function stopInput(input) {
    for (const t of input.stream.getTracks()) t.stop();
    input.release();
  }

  /** Every chain that follows the selected channel gets its feed again. */
  function rewireFollowing() {
    for (const chain of chains) if (chain.fixed === null && chain.feed?.kind === 'stream') wire(chain);
  }

  /** Take over what is known about the number of channels, and input 1 where there is no other. @param {number} n */
  function setChannels(n) {
    state.channels = n;
    if (n !== 1 || state.channel === 0) return;
    state.channel = 0;
    rewireFollowing();
  }

  /**
   * Adopt a newly opened input as the current one and record what it is.
   * @param {InstrumentInput} input
   * @param {{ deviceId: string, label: string }} asked used where the browser does not name the device
   */
  function adopt(input, asked) {
    const old = live;
    const { track, settings } = input;
    live = input;
    ended = false;
    state.granted = true;
    state.deviceId = settings.deviceId ?? asked.deviceId;
    liveDeviceId = state.deviceId;
    state.label = track.label || asked.label;
    state.channels = settings.channelCount ?? 0;
    for (const type of ['mute', 'unmute']) track.addEventListener(type, () => { if (live === input) publish(); });
    track.addEventListener('ended', () => {
      if (live !== input) return;
      live = null;
      ended = true;
      for (const chain of chains) if (chain.feed?.kind === 'stream') unwire(chain);
      input.release();
      console.warn('input-service: the audio input track ended');
      // On a phone a call can end the track. Whoever uses the microphone says so and opens it again.
      if (ctx.bus && !getDevice().handheld) {
        emit(ctx.bus, EV.ERROR, {
          message: 'The audio input stopped. Reconnect the interface to carry on, or choose another input.',
          fatal: false,
        });
      }
      publish();
    });
    rewireAll();
    // Phones have one channel. On a computer the choice stays for the interface that will be connected again.
    if (getDevice().handheld) setChannels(state.channels);
    if (old) stopInput(old);
    persist();
    publish();
    void findChannels();
  }

  /** Listen to the open input until its number of channels is known; without a running chain nothing is known. */
  async function listen() {
    while (live && !state.channels) {
      const input = live;
      const chain = [...chains].find((c) => c.feed?.kind === 'stream' && c.ac.state === 'running');
      if (chain?.feed?.kind !== 'stream') return;
      const [first, second] = await probeChannels(chain.ac, chain.feed.split);
      if (live !== input) continue;
      if (!first && !second) return;
      setChannels(second ? 2 : 1);
      persist();
      publish();
    }
  }

  function findChannels() {
    probing ??= listen().finally(() => { probing = null; });
    return probing;
  }

  /**
   * Android calls the default input only "Default", so open the best one that has a name. The names are there after
   * the permission, for which the default input is opened first.
   * @returns {Promise<InstrumentInput>}
   */
  async function openBest() {
    let best = pickInput(await listInputs());
    if (!best) {
      const input = await openInput(undefined);
      best = pickInput(await listInputs());
      if (!best) return input;
      stopInput(input);
    }
    try {
      return await openInput(best.deviceId);
    } catch (e) {
      if (refused(e)) throw e;
      return openInput(undefined);
    }
  }

  const refused = (/** @type {any} */ e) => e?.name === 'NotAllowedError' || e?.name === 'SecurityError';

  /**
   * Open a device (falling back to a device with the same label, then the default input when the deviceId
   * is gone, unless `only` this one will do).
   * @param {string} deviceId
   * @param {string} label
   * @param {boolean} only
   * @returns {Promise<InstrumentInput>}
   */
  async function openDevice(deviceId, label, only) {
    try {
      return await (automatic ? openBest() : openInput(deviceId || undefined));
    } catch (e) {
      const name = /** @type {any} */ (e)?.name;
      if (refused(e)) {
        state.granted = false;
        publish();
        throw e;
      }
      if (only || !deviceId || (name !== 'OverconstrainedError' && name !== 'NotFoundError')) throw e;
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
   * @param {string} deviceId @param {string} label @param {boolean} [only] no other device in its place
   */
  function open(deviceId, label, only = false) {
    opening = openDevice(deviceId, label, only)
      .then((input) => adopt(input, { deviceId, label }))
      .finally(() => { opening = null; });
    return opening;
  }

  /** Have an input open (concurrent callers share one getUserMedia). */
  async function acquire() {
    if (!live) await (opening ?? open(state.deviceId, state.label));
  }

  /**
   * Select a device: open it when a stream is open or a chain waits for one, else only record it.
   * @param {string} deviceId
   */
  async function chooseDevice(deviceId) {
    const match = (await listInputs()).find((d) => d.deviceId === deviceId);
    // The open in flight records the device it opened, which would otherwise overwrite this choice.
    while (opening) await opening.catch(() => {});
    const wasAutomatic = automatic;
    automatic = getDevice().android && (!deviceId || deviceId === 'default');
    if (automatic) {
      await followBest();
    } else if (live && liveDeviceId === deviceId) {
      state.deviceId = deviceId;
    } else if (live || streamNeeded()) {
      try {
        await open(deviceId, match?.label ?? ''); // re-feeds open chains, then stops the old stream
      } catch (e) {
        automatic = wasAutomatic;
        throw e;
      }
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

  /** Android: go to the best input that is there now. */
  async function followBest() {
    while (opening) await opening.catch(() => {});
    const best = pickInput(await listInputs());
    if (!best || (live && liveDeviceId === best.deviceId)) return;
    if (streamNeeded()) await open(best.deviceId, best.label);
    else if (state.granted) {
      state.deviceId = best.deviceId;
      state.label = best.label;
      publish();
    }
  }

  /** The selected input as the browser lists it now, by its id or else by its name; undefined while it is not connected. */
  async function findSelected() {
    const { deviceId, label } = state;
    const inputs = await listInputs();
    return inputs.find((d) => d.deviceId === deviceId && (!label || d.label === label))
      ?? inputs.find((d) => label !== '' && d.label === label);
  }

  /** Open the selected input again once the browser lists it after its track ended. */
  async function reopenIfBack() {
    if (live || opening || !streamNeeded()) return;
    const back = await findSelected();
    if (!back || live || opening || !streamNeeded()) return;
    await open(back.deviceId, back.label, true);
    releaseIfUnused();
    ctx.announce?.('The audio input is connected again.');
  }

  /** Stop the input when no open chain uses it. */
  function releaseIfUnused() {
    if (streamNeeded() || !(live || ended)) return;
    const { silent } = published();
    const input = live;
    live = null;
    ended = false;
    for (const chain of chains) if (chain.feed?.kind === 'stream') unwire(chain);
    if (input) stopInput(input);
    if (silent) publish();
  }

  async function readPermission() {
    try {
      const status = await navigator.permissions.query({ name: /** @type {PermissionName} */ ('microphone') });
      const apply = async () => {
        if (status.state === 'granted') {
          state.granted = true;
          await refreshLabel();
        } else if (!live) {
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
    if (automatic) {
      const best = pickInput(inputs);
      if (best) Object.assign(state, { deviceId: best.deviceId, label: best.label });
      return;
    }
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
      if (testSource || live) return published();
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
        rewireFollowing();
      }
      if (deviceId !== undefined) await queueDevice(() => chooseDevice(deviceId));
      persist();
      publish();
      return published();
    },

    /**
     * Open a chain on `audioCtx`. Its `mono` carries the selected channel (or `opts.channel`) of the
     * selected input, or the test source when one is set on this context. Opens the input stream if
     * it is not open yet (after allow(), without a prompt). Where the number of channels is not known, a chain on
     * input 2 or on both is ready up to a second later, on the channel that has sound.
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
      const found = findChannels();
      if (chain.fixed === null && state.channel !== 0) await found;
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

    /**
     * Open the selected input again: its track has ended, or the system keeps it muted. One that is not connected
     * stays selected and is opened when it is back. Rejects as select() does.
     */
    async reopen() {
      if (!testSource) {
        await queueDevice(async () => {
          while (opening) await opening.catch(() => {});
          // Ten minutes after a microphone was last open, Safari lists inputs without an id: only opening it tells.
          const nameless = (await listInputs()).some((d) => !d.deviceId);
          const back = automatic || !state.deviceId || nameless ? state : await findSelected();
          if (!back) return;
          await open(back.deviceId, back.label, true);
          releaseIfUnused();
        });
      }
      return published();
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
    queueDevice(() => (automatic ? followBest() : reopenIfBack()))
      .catch((e) => console.warn('input-service: the audio input could not be opened again', e));
  });
  if (ctx.bus) {
    on(ctx.bus, EV.AUDIO_LIFE, (/** @type {any} */ d) => {
      stopped = d.state !== 'running';
      publish();
      if (!stopped) void findChannels(); // the search needs a context that runs
    });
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
