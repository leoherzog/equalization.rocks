// JSDoc type definitions shared by every package (ARCHITECTURE.md §2.3, §3, §4, [IN §7], [GF §4.5]).
// This module exports nothing at runtime. Reference a type with
//   /** @typedef {import('../contracts/types.js').JumpEdge} JumpEdge */
// Units (§0.2): seconds unless a name ends in Ms or Frames; t = context time, x = song time,
// a = arrangement time; dB unless a name ends in Gain; bars and beats 0-based, beatInBar 1-based.

// ============================================================================================
// Names and identifiers
// ============================================================================================

/** @typedef {'drums'|'bass'|'other'|'vocals'|'guitar'|'piano'} StemName */
/** @typedef {'guitar'|'bass'|'keys'|'vocals'|'drums'} Instrument  "Your instrument" (js/contracts/instruments.js); its stem is `instrumentStem(modelId, instrument)` */
/** @typedef {'htdemucs6s'|'htdemucs6s_full'|'scnet4'|'beatthis'|'linkseg'|'chordmini'|'cqtplan'} ModelId */
/** @typedef {'htdemucs6s'|'htdemucs6s_full'|'scnet4'} SeparationModelId */
/** @typedef {'separation'|'beats'|'sections'|'chords'|'cqt-plan'} ModelKind */
/** @typedef {'webgpu'|'wasm'} Backend */
/** @typedef {'hf'|'local'} ModelSource */
/** @typedef {'separation'|'analysis'|'io'|'follower'} WorkerName */

/**
 * One registry row (js/contracts/models.json, §2.2), with `id` added by models.js.
 * @typedef {{ id: ModelId, kind: ModelKind, repo: string, rev: string, file: string, bytes: number,
 *             sha256: string, license: string, attribution?: string,
 *             io?: 'core'|'full'|'scnet', stems?: 6|4, segment?: number, mirror?: ModelId }} ModelSpec
 *  `io`, `stems`, `segment` only for separation models; `mirror` only on htdemucs6s.
 */

/**
 * OPFS record next to cached model bytes: `models/<repo~>@<rev>/<file>.json` (§4.2).
 * @typedef {{ sha256: string, bytes: number, fetchedAt: string, url: string }} ModelRecord
 */

/**
 * `selftest/gpu-parity.json` entry (§4.2, §5.2), keyed by `parityKey(adapterInfo)`.
 * @typedef {{ ok: boolean, snrDb: number, repeatDb: number, ortVersion: string, browser: string, date: string }} GpuParityRecord
 */

// ============================================================================================
// Audio buffers and shared memory (§3.5)
// ============================================================================================

/** @typedef {{ frames: number, sampleRate: number, channels: SharedArrayBuffer[] }} Pcm  planar float32 */

/**
 * SharedArrayBuffers of the frame-stamped capture ring (js/contracts/sab-layouts.js).
 * @typedef {{ nSlots: number, maxQuantum: number, nCh: number, ctrl: SharedArrayBuffer,
 *             stamps: SharedArrayBuffer, counts: SharedArrayBuffer, data: SharedArrayBuffer }} SlotRingSabs
 */

// ============================================================================================
// App context, store, settings, services (§2.1, §2.3, §2.4)
// ============================================================================================

/**
 * @typedef {{ store: Store, bus: EventTarget, services: Services, settings: Settings,
 *             announce(msg: string): void, getAudioContext(): Promise<AudioContext> }} AppContext
 */

/**
 * Dot-path observable store (js/state/store.js, F4).
 * @typedef {{ get(path: string): any, set(path: string, value: any): void,
 *             update(path: string, fn: (old: any) => any): void,
 *             subscribe(path: string, fn: (value: any, path: string) => void): () => void }} Store
 */

/**
 * The persisted settings values (§4.6); `DEFAULT_SETTINGS` has this shape. §4.6 calls the stored
 * object "Settings"; in code `Settings` is the service below and this is its `snapshot()`.
 * @typedef {{ modelPolicy: 'auto'|'htdemucs6s'|'scnet4', instrument: Instrument, sinkId: string,
 *             clickVolume: number, colorScheme: ''|'dark'|'light', renderSize: 'default'|64|'64',
 *             countIn: boolean, countInBars: 1|2, followKnob: number, feelOffsetMs: number,
 *             headphones: boolean, vampBars: 1|2|4, nextQuantize: 'bar'|'phrase', defaultXfadeMs: number,
 *             improvise: boolean, intensityFollow: boolean, pauseSeparationWhilePlaying: boolean,
 *             debugOverlay: boolean }} SettingsValues
 */

/**
 * Settings service (js/state/settings.js, F4).
 * @typedef {{ get<K extends keyof SettingsValues>(key: K): SettingsValues[K],
 *             set<K extends keyof SettingsValues>(key: K, value: SettingsValues[K]): void,
 *             snapshot(): SettingsValues,
 *             subscribe(key: keyof SettingsValues, fn: (value: any) => void): () => void }} Settings
 */

/**
 * `ctx.services`. Every peer may be missing in earlier phases; services must tolerate that (§2.1).
 * The concrete APIs are documented in §2.5–§2.14 by their owners.
 * @typedef {{ songs?: object, importer?: object, session?: object, footswitch?: object, cues?: object,
 *             input?: object, follow?: object, improviser?: object, calibration?: object, takes?: object }} Services
 */

// ---- store paths (§2.3), each with one writer ----

/** @typedef {'ready'|'importing'|'failed'|'cancelled'|'incomplete'} SongStatus  library row status (S7 decides the exact set) */
/** @typedef {{ songId: string, title: string, durationS: number, bpm: number|null, modelId: SeparationModelId|null, bytes: number, status: string }} SongSummary  `store.library` entry */
/** @typedef {{ fileName: string, stage: string, value: number, max: number, label: string, error?: string }} ImportJobState  `store.imports[jobId]` */
/** @typedef {{ songId: string, title: string, modelId: SeparationModelId, instrument: Instrument, instrumentStem: StemName, stems: StemName[], stageB: string } | null} SongState  `store.song`; instrument = the normalized setting the song was opened with */
/** @typedef {'stopped'|'count-in'|'playing'|'paused'} TransportStateName */
/** @typedef {{ state: TransportStateName, x: number, a: number, bar: number, beat: number, section: number, rate: number, tempoPct: number }} TransportState  `store.transport` (≤ 10 Hz) */
/** @typedef {{ mute: boolean, solo: boolean, volDb: number }} StemMix */
/** @typedef {Partial<Record<StemName, StemMix>>} MixState  `store.mix` */
/** @typedef {{ enabled: boolean, fromSection: number, toSection: number }} LoopState  `store.loop` */
/** @typedef {{ enabled: boolean, bars: 1|2 }} CountIn  `store.countIn` and `manifest.user.countIn` */
/** @typedef {{ granted: boolean, deviceId: string, label: string, channel: 0|1|'sum', channels: number }} InputState  `store.input` */
/** @typedef {{ enabled: boolean, available: boolean, reason: string, state: FollowerState, lostCause: LostCause|null, conf: number, bpm: number|null, kappa: number, levelDb: number }} FollowStoreState  `store.follow` */
/** @typedef {{ pending: { cue: Cue, edgeId: string, label: string, atBar: number }[], vamping: boolean }} CuesState  `store.cues` */
/** @typedef {{ enabled: boolean, intensity: number, lastDecision: string }} ImprovState  `store.improv` */
/** @typedef {{ devices: { key: string, name: string, source: string, status: string, last: string }[], learning: Cue|null }} FootswitchState  `store.footswitch` */

// ============================================================================================
// Musical structure (§2.3, §4.5, Appendix A)
// ============================================================================================

/** @typedef {'silence'|'verse'|'chorus'|'intro'|'outro'|'inst'|'bridge'|'unknown'} SectionLabel  'unknown' = Foote fallback */

/**
 * @typedef {{ i: number, startBar: number, endBar: number, start: number, end: number,
 *             label: SectionLabel, group: string, name: string }} Section
 *  endBar exclusive; start = bars[startBar].start, end = bars[endBar − 1].end; name e.g. "Chorus 2".
 *  Sections are contiguous and cover bars 0 … nBars − 1.
 */

/** @typedef {{ i: number, start: number, end: number, firstBeat: number, beatCount: number }} Bar  end = next bar's start; the last bar's end = durationS */
/** @typedef {{ songBpm: number, localBpm: number[] }} Tempo  localBpm per beat; derived from beats and beatConf by `tempoOf` (grid.js, fix round 4) */
/** @typedef {{ meter: 3|4|null, tempoScale: 1|2|0.5, downbeatShift: number }} GridUser  user grid overrides */
/** @typedef {{ uncertain: boolean, fMeasure: number, nearBound: boolean, user: GridUser }} GridFlags */

/** @typedef {'maj'|'min'|'dim'|'aug'|'sus'} TriadQuality */
/** @typedef {{ root: number, q: TriadQuality }} Triad  root 0–11 (C = 0) */
/** @typedef {{ start: number, end: number, label: string }} ChordSegment  label from ChordMini's 170-class vocabulary [ANA §4.1] */

/**
 * @typedef {{ beatChord: number[], beatChordConf: number[], beatTriad: (Triad|null)[], segments: ChordSegment[] }} Chords
 *  beatChord = ChordMini class index (0–169: 14·root + quality, 168 'X', 169 'N'); beatTriad = triadOf(beatChord)
 */

/** @typedef {{ tonic: number, mode: 'major'|'minor' }} KeyName */
/** @typedef {{ tonic: number, mode: 'major'|'minor', conf: number, alt: KeyName }} Key */

/** @typedef {{ from: number, to: number, d: number, q: number }} JumpGraphEdge  cut at the bar line starting bar `from`, land at bar `to`; q ≤ 1 */

/**
 * Jump graph [ANA §5.5]; ∞ is written as null in every q array.
 * @typedef {{ version: 1, tau: number|null, edges: JumpGraphEdge[],
 *             vampQ: { 1: (number|null)[], 2: (number|null)[], 4: (number|null)[] },
 *             againQ: (number|null)[], nextQ: (number|null)[], outQ: (number|null)[] }} Jump
 *  edges: ≤ 4 per cut bar, best first; vampQ[n][b] per bar; againQ per section; nextQ, outQ per bar.
 */

/** @typedef {{ onsetRate: number[], activeFrac: number[] }} PartRates  per-bar onsets/s and active fraction (0–1) of one stem's follower reference */

/**
 * Per-bar intensity data (§4.5, §9.5).
 * @typedef {{ stems: StemName[], barDb: number[][], drumOnsetsPerBeat: number[],
 *             instrumentOnsetRate: number[]|null, instrumentActiveFrac: number[]|null,
 *             parts?: Partial<Record<StemName, PartRates>> }} Intensity
 *  barDb[k][bar] = RMS dB of stems[k] in that bar (finite; silence floored by the writer);
 *  instrumentOnsetRate (onsets/s) and instrumentActiveFrac (0–1) per bar, from the legacy stem's follower
 *  reference (instrumentStem(modelId, 'guitar')); parts (optional, instruments round D29) holds the same rates
 *  for any other stem whose reference was built, never for the legacy stem.
 */

/** @typedef {{ stemsModelId: SeparationModelId|'truth'|null, models: { beatthis: string, linkseg: string|null, chordmini: string|null } }} AnalysisInputs  model SHA-256s, or 'truth' in synthetic fixtures */

/**
 * `analysis.json` (§4.5), validated by `validateAnalysis`. `revision` (optional, integration round 4): the
 * `ANALYSIS_REVISION` of the code that wrote it; absent = 1 (before fix round 4), re-run on open (§4.7).
 * @typedef {{ schema: 1, version: number, revision?: number, songId: string, durationS: number, inputs: AnalysisInputs,
 *             beats: number[], beatInBar: number[], beatConf: number[], meter: 3|4, pickupBeats: number,
 *             bars: Bar[], tempo: Tempo, gridFlags: GridFlags,
 *             sections: Section[], sectionsSource: 'linkseg'|'foote'|'truth',
 *             stageB: 'pending'|'done'|'failed'|'skipped',
 *             chords: Chords|null, key: Key|null, jump: Jump|null, intensity: Intensity|null }} Analysis
 */

/** Result of stage A (`an/stage-a`): an Analysis with `stageB: 'pending'` and the stage-B fields null. @typedef {Analysis} AnalysisA */
/** Result of stage B, merged into analysis.json. @typedef {{ chords: Chords|null, key: Key|null, jump: Jump|null, intensity: Intensity|null }} AnalysisB */

/**
 * @typedef {{ sr: number, featureVersion: number, modelId: SeparationModelId, file: string, stem?: StemName }} FollowerRef
 *  manifest `followerRefs` entry; file relative to the song dir; stem absent = the legacy stem,
 *  instrumentStem(modelId, 'guitar') (instruments round D27)
 */

// ============================================================================================
// Song manifest (§4.5)
// ============================================================================================

/**
 * @typedef {{ status: 'none'|'running'|'done'|'failed'|'cancelled', modelId: SeparationModelId|null,
 *             modelSha256: string|null, backend: Backend|null, stems: { name: StemName, file: string }[],
 *             segmentsDone: number, segments: number, seconds: number|null, rtf: number|null, error?: string }} SeparationState
 */
/** @typedef {{ status: 'none'|'running'|'stage-a'|'done'|'failed', version: number, dir: string, stageB: 'pending'|'running'|'done'|'failed'|'skipped', error?: string }} AnalysisState */
/**
 * @typedef {{ meter: 3|4|null, tempoScale: 1|2|0.5, downbeatShift: number, tempoPct: number,
 *             mix: Partial<Record<StemName, StemMix>>|null, lastX: number, countIn: CountIn|null,
 *             mixPart?: StemName }} SongUserPrefs
 *  countIn null = use the Settings defaults; mixPart = the player's stem when `mix` was saved, written only
 *  for a non-legacy stem (absent = the legacy stem, instruments round D32). Like the `mix` keys it may name a
 *  stem the current model lacks (the song was separated again with another model since, and `user` was
 *  kept); it still names the part the mix was saved for, so it differs from the current part's stem and the
 *  mix is read as saved for another part (songMix: that part's and the current part's rows take defaults).
 */
/**
 * @typedef {{ schema: 1, songId: string, title: string, fileName: string, fileSize: number, fileType: string,
 *             createdAt: string, updatedAt: string, durationS: number, frames: number, sampleRate: 44100,
 *             source: { sampleRate: number, channels: number }, mix: { file: string },
 *             separation: SeparationState, analysis: AnalysisState, followerRefs: FollowerRef[],
 *             user: SongUserPrefs }} SongManifest
 */

/**
 * `stems/<modelId>/progress.json` (§2.7).
 * @typedef {{ segmentsDone: number, segments: number, starts: number[], finalizedUntil: number,
 *             mu: number, sigma: number, border: number, padded: number }} Progress
 */

// ============================================================================================
// Cues, commands, footswitch ([IN §7], §9, §11.4)
// ============================================================================================

/** @typedef {'again'|'next'|'previous'|'vamp'|'out'|'start-stop'|'tap-tempo'|'count-in'} Cue  [IN §7] */
/** @typedef {'tap'|'hold-start'|'hold-end'} CuePhase */
/** @typedef {{ cue: Cue, phase: CuePhase, time: number, source: string }} CueEvent  time = performance.now() base */
/**
 * @typedef {'play-pause'|'to-start'|'loop-section'|'tempo-up'|'tempo-down'|'tempo-up-5'|'tempo-down-5'
 *           |'follow-toggle'|'count-in-toggle'|'guide-toggle'} Command  keyboard shortcuts (§11.4)
 */
/** @typedef {{ source: string, deviceKey: string, deviceName: string, control: string, value: number, pressed: boolean, trigger?: boolean, time: number }} RawSwitchEvent  time = performance.now() base */
/** @typedef {{ id: string, reportId: number, byte: number, mask: number, value: number }} RawControl  HID/USB decoded control [IN §4] */
/** @typedef {{ id: string, source: string, deviceKey: string, control: string, tap: Cue|null, hold: Cue|null, trigger?: boolean, raw?: RawControl }} Binding  deviceKey '*' = any device */

// ============================================================================================
// Engine (§7)
// ============================================================================================

/** @typedef {'again'|'next'|'previous'|'vamp'|'out'|'loop'|'seek'|'improv'|'end'} EdgeKind */
/** @typedef {'requested'|'ready'|'committed'|'passed'|'cancelled'} EdgeStatus */
/** @typedef {Partial<Record<StemName, 'xfade'|'duck'>>} StemPolicy */

/**
 * @typedef {{ id: string, kind: EdgeKind,
 *              cutX: number, landX: number, xfadeS: number, quality: number,
 *              stemPolicy: StemPolicy,
 *              status: EdgeStatus, reason?: string,
 *              tIn?: number, tOut?: number, tBar?: number, aCut?: number, clipId?: string, runId?: number }} JumpEdge
 *  tBar = context time at which the landing point landX is emitted (§7.3); aCut = arrangement position there.
 *  kind 'seek' = controller correction (follower remaps, never transplants, §8.3); 'end' = stop at song end.
 *  quality may be Infinity (forbidden by a hard rule; explicit cues only) in memory.
 */

/**
 * Argument of `engine.requestEdge` (§7.4): bar form `{kind, cutBar, landBar, quality, …}` or seconds
 * form `{kind, cutX, landX, …}`.
 * @typedef {{ kind: EdgeKind, cutBar?: number, landBar?: number, cutX?: number, landX?: number,
 *             quality?: number, xfadeS?: number, stemPolicy?: StemPolicy }} EdgeRequest
 */
/** @typedef {{ ok: true, edge: JumpEdge } | { ok: false, reason: string, earliestBar?: number }} EdgeRequestResult */
/** @typedef {{ deltaS: number, quantize: 'beat'|'bar' }} SeekRequest */
/** @typedef {{ rate: number, seek?: SeekRequest|null, diag?: object }} RateCommand  what a rate source returns */

/**
 * @typedef {{ output: number, input: number, rate: number, active: boolean, a0: number,
 *             kind: 'song'|'clip'|'silent', clipId?: string, runId: number }} TimeSegment
 *  output = context time t, input = virtual source position v (§7.1)
 */

/**
 * @typedef {{ t0: number, t1: number, x0: number, a0: number, rate: number, active: boolean }} XSegment
 *  engine position in song time x and arrangement time a for context times [t0, t1): clip interiors are split
 *  at the crossfade midpoint and expressed in x (§7.3); produced by TimeMap.toXSegments, sent to the follower.
 */

/**
 * @typedef {{ now: number, tS: number, aPlan: (t: number) => number, beatLenAtA: (a: number) => number,
 *              kappaRef: number, rPrev: number, rateLimits: [number, number], clipActive: boolean,
 *              navPending: boolean }} TickCtx  passed to the rate source every tick (§7.4)
 */

/** @typedef {{ t: number, x: number, a: number, bar: number, beat: number, section: number, rate: number, state: TransportStateName, runId: number }} AudibleState  engine.audibleState() (§7.7) */

/**
 * A pre-rendered jump clip (js/engine/splicer.js); `v` positions in seconds on the virtual source timeline.
 * @typedef {{ id: string, key: string, vStart: number, vXfStart: number, vXfEnd: number, vEnd: number,
 *             buffers: Partial<Record<StemName, Float32Array[]>> }} Clip
 */

// ============================================================================================
// Follow mode (§8, [GF])
// ============================================================================================

/** @typedef {'IDLE'|'TRACK'|'SETTLE'|'SILENT'|'LOST'} FollowerState */
/** @typedef {'a'|'b'|'c'} LostCause */

/**
 * @typedef {{ frame: number, tCap: number, refFrame: number, refSec: number, arrSec: number, epoch: number,
 *              remapSec: number, state: FollowerState, lostCause: LostCause|null,
 *              conf: number, kappaMeas: number|null, levelDb: number, gateOpen: boolean, runId: number }} FollowerUpdate
 *  [GF §4.5] + runId/levelDb/gateOpen/lostCause; remapSec = sum of seek remap steps in this run (§8.4)
 */

/** @typedef {{ tCap: number, levelDb: number, gateDb: number, lp: number, onsetRate: number, gateOpen: boolean }} FollowLevel  `fol/level`, 10 Hz */

/** @typedef {{ kind: 'lost'|'relocate'|'suggest'|'gap'|'overflow'|'bleed', [k: string]: any }} FollowDiag  `fol/diag` */

/** @typedef {{ frame: number, op: 'start'|'timemap'|'tempo'|'edge'|'configure'|'stop', args: object }} ControlEntry  follower control log / control.json */

/**
 * Decoded follower reference (§4.4, js/follow/reference.js).
 * @typedef {{ F: Float32Array, active: Uint8Array, lowres: Float32Array, onsetRaw: Float32Array, onsetRawF?: Float32Array,
 *             nRef: number, nLR: number, D: number,
 *             meta: { profile?: Record<string, number|string|null>, onsetScaleFloorF?: number, onsetRawF?: boolean, [k: string]: any },
 *             instrumentOnsetRate?: number[], instrumentActiveFrac?: number[] }} RefFeatures
 *  Instruments round D30: meta.profile = the resolved FollowProfile (js/follow/profile.js), written only for a
 *  non-default profile; meta.onsetScaleFloorF and meta.onsetRawF (true) only when that profile compresses F,
 *  and then onsetRawF holds the per-frame compressed onset sum that pre-seeds the live history.
 */

// ============================================================================================
// Latency and bench (§10)
// ============================================================================================

/**
 * One non-guitar instrument's calibration slot (instruments round D33).
 * @typedef {{ bleedG: number[]|null, noiseFloorDb: number|null, channel: 0|1|'sum'|null, biasMs: number }} PartCalibration
 *  channel = the input channel the bleed was measured on (the bleed applies only there); biasMs as in Calibration
 */

/**
 * @typedef {{ rttFrames: number, rttMs: number, jitterMs: number, polarity: 1|-1, psr: number, runs: number,
 *              sampleRate: number, renderQuantumSize: number, baseLatency: number, outputLatency: number,
 *              engineOffsetMs: number, bleedG: number[]|null, noiseFloorDb: number|null, headphones: boolean,
 *              biasMs: number, loopChannel: 0|1|null,
 *              inputLabel: string, sinkId: string, date: string, method: 'cable'|'acoustic'|'estimate',
 *              outputLabel?: string, parts?: Partial<Record<'bass'|'keys'|'vocals'|'drums', PartCalibration>> }} Calibration
 *  biasMs = the controller's learned player/algorithm offset (§8.5), 0 until learned; loopChannel = input channel
 *  that carried the loopback sweep (§10.1); outputLabel = the output device's name when it was measured ('' when
 *  unknown; additive, fix round 4 T4: follow-service compares it with the output in use, §8.6). The top-level
 *  bleedG, noiseFloorDb and biasMs are guitar's; parts (optional, instruments round D33) holds every other
 *  instrument's, keyed by instrument.
 */

/**
 * Take `meta.json` (§10.2).
 * @typedef {{ takeId: string, songId: string, createdAt: string, mode: 'fixed'|'follow', rate0: number,
 *             calibration: Calibration|null, sampleRate: number, firstFrame: number, frames: number,
 *             gaps: [number, number][], settings: SettingsValues, appVersion: string, refStem?: StemName }} TakeMeta
 *  refStem = the stem of the follower reference the take was recorded against, written only for a non-legacy
 *  stem (absent = the legacy stem of the meta's refModelId, instruments round D35)
 */

/** Per-beat features of the jump graph (js/analysis/jumpgraph.js, [ANA §5.1]). @typedef {{ timbre: Float32Array, chroma: Float32Array, loud: Float32Array, conf: Float32Array, nBeats: number }} BeatFeatures */

/** Parsed `cqt-plan.bin` (js/analysis/cqt.js, [ANA §4.2]); the shape is owned by S5. @typedef {object} Plan */

// ============================================================================================
// Worker RPC (§3.2) and op payloads (§3.3, §3.4)
// ============================================================================================

/** @typedef {{ kind: 'req', id: number, op: string, args: any }} RpcRequest */
/** @typedef {{ kind: 'cancel', id: number }} RpcCancel */
/** @typedef {{ name: string, message: string, stack?: string, props?: Record<string, string|number|boolean|null> }} RpcError */
/** @typedef {{ kind: 'res', id: number, ok: true, result: any } | { kind: 'res', id: number, ok: false, error: RpcError }} RpcResponse */
/** @typedef {{ kind: 'evt', op: string, reqId: number|null, data: any }} RpcEvent  reqId null = unsolicited */

/**
 * @typedef {{ call(op: string, args?: any, opts?: { transfer?: Transferable[], signal?: AbortSignal,
 *                  onEvent?: (data: any, evt: RpcEvent) => void }): Promise<any>,
 *             on(evtOp: string, fn: (data: any, evt: RpcEvent) => void): () => void,
 *             terminate(): void, readonly closed: boolean, readonly pending: number }} RpcClient
 */

/** @typedef {{ emit(evtOp: string, data?: any, transfer?: Transferable[]): void, signal: AbortSignal, id: number, op: string }} RpcHandlerContext */
/** @typedef {(args: any, ctx: RpcHandlerContext) => any} RpcHandler */

// ---- separation-worker ----
/** @typedef {{ policy: 'auto'|'htdemucs6s'|'scnet4', modelSource: ModelSource, numThreads?: number }} SepInitArgs */
/** @typedef {{ vendor: string, architecture: string, description: string }} AdapterInfo */
/** @typedef {{ backend: Backend, modelId: SeparationModelId, adapter: AdapterInfo|null, parity: { ok: boolean, snrDb: number, cached: true }|null, reason: string }} SepInitResult */
/** @typedef {{ songId: string, modelId: SeparationModelId, frames: number, pcm: Pcm, paths: { stems: Partial<Record<StemName, string[]>>, progress: string[] }, resume: boolean }} SepSeparateArgs */
/** @typedef {{ modelId: SeparationModelId, backend: Backend, segments: number, seconds: number, rtf: number, parity: object|null, spotCheckDb: number|null }} SepSeparateResult */
/** @typedef {{ phase: 'download'|'prepare'|'parity'|'separate'|'spot-check'|'finalize'|'paused', loaded?: number, total?: number, segment?: number, segments?: number, rtf?: number, etaS?: number }} SepProgress */
/** @typedef {{ paused: boolean }} SepThrottleArgs */
/** @typedef {{ tests: ('istft'|'gpu-vs-cpu'|'full-parity')[], pcm: Pcm }} SepSelftestArgs */
/** @typedef {{ results: { name: string, ok: boolean, metric: number, unit: string, detail: string }[] }} SepSelftestResult */
/** @typedef {{ models: ModelId[], backends: Backend[], segments: number, pcm?: Pcm }} SepBenchmarkArgs */
/** @typedef {{ rows: { modelId: ModelId, backend: Backend, threads: number, msPerSegment: number, rtf: number, msSessionCreate: number }[] }} SepBenchmarkResult */

// ---- io-worker ----
/** @typedef {{ paths: Partial<Record<StemName, string[]>>, frames: number, targets: Partial<Record<StemName, Pcm>> }} IoLoadStemsArgs */
/** @typedef {{ ms: number }} IoLoadStemsResult */

// ---- analysis-worker ----
/** @typedef {{ modelSource: ModelSource, numThreads: number }} AnInitArgs */
/** @typedef {{ songId: string, pcm: Pcm, frames: number, dir: string[], user: GridUser }} AnStageAArgs */
/** @typedef {{ songId: string, modelId: SeparationModelId, stemPaths: Partial<Record<StemName, string[]>>, frames: number, dir: string[], stem?: StemName }} AnStageBArgs  stem = the player's stem for the reference and rates (absent = the legacy stem) */
/** @typedef {(AnalysisB & { followerRef: FollowerRef|null }) | { skipped: true }} AnStageBResult */
/** @typedef {{ songId: string, dir: string[], modelId: SeparationModelId, stemPaths: Partial<Record<StemName, string[]>>, frames: number, mixPath: string[], user: GridUser, stem?: StemName }} AnRegridArgs  stem as in AnStageBArgs */
/** @typedef {Analysis & { followerRef: FollowerRef|null }} AnRegridResult */
/** @typedef {{ songId: string, modelId: SeparationModelId, stemPaths: Partial<Record<StemName, string[]>>, frames: number, sr: number, dir: string[], stem?: StemName }} AnFollowerRefArgs  stem as in AnStageBArgs */
/** @typedef {{ followerRef: FollowerRef, stem: StemName, instrumentOnsetRate: number[], instrumentActiveFrac: number[] }} AnFollowerRefResult  stem = the stem the reference was built from */
/** @typedef {{ stage: 'download'|'beats'|'dbn'|'sections'|'chords'|'jump'|'intensity'|'follower-ref', value: number, max: number }} AnProgress */

// ---- follower-worker ----
/** @typedef {{ ring: SlotRingSabs, sampleRate: number }} FolInitArgs */
/** @typedef {{ beats: number[], beatInBar: number[], meter: 3|4, bars: Bar[], sections: Section[], duration: number, beatConf?: number[] }} FolGrid  `Grid.toFollowerGrid()`; beatConf (fix round 4) weights the Grid's tempo regression */
/** @typedef {{ refPath: string[], grid: FolGrid }} FolLoadArgs */
/** @typedef {{ nRef: number, D: number, profile?: string }} FolLoadResult  profile = the follow profile id of the reference header ('default' when it has none) */
/** @typedef {{ rtFrames: number, bleedG: number[]|null, noiseFloorDb: number|null, coarse: 'lost-only'|'monitor'|'off', tempoAdapt: boolean, adaptBleed: boolean }} FolConfigureArgs */
/** @typedef {{ runId: number, x0: number, a0: number, tStart: number }} FolStartArgs  tStart = context time at which song position x0 is emitted */
/** @typedef {{ runId: number, segs: XSegment[] }} FolTimemapArgs */
/** @typedef {{ kappaHat: number }} FolTempoArgs */
/** @typedef {{ edge: JumpEdge }} FolEdgeArgs  committed edges only, with tIn/tOut/tBar/aCut */
/** @typedef {{ takeId: string|null, paths: object }} FolRecordArgs  takeId null stops recording */
/** @typedef {{ firstFrame: number, frames: number, gaps: [number, number][], control: ControlEntry[] }} FolRecordResult */
/** @typedef {{ seconds: number, rtFrames: number }} FolEstimateBleedArgs */
/** @typedef {{ bleedG: number[], noiseFloorDb: number }} FolEstimateBleedResult */
/** @typedef {{ takeId: string, paths: object, control: ControlEntry[], options: object }} FolReplayArgs */
/** @typedef {{ updates: FollowerUpdate[] }} FolReplayResult */

// ---- AudioWorklet port messages (§3.7) ----
/** @typedef {{ type: 'capture-start', ring: SlotRingSabs } | { type: 'capture-stop' }} CapturePortMessage */
/** @typedef {{ from: number, to: number }} RecorderRequest  context frames; the reply is the transferred Float32Array */

export {};
