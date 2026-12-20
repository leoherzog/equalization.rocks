// Worker RPC envelope kinds, every worker op and event name, and AudioWorklet port message types
// (ARCHITECTURE.md §3.2–3.4, §3.7, §10.2). Pure data.

/** RPC envelope kinds (§3.2). */
export const KIND = Object.freeze({
  REQ: 'req',
  CANCEL: 'cancel',
  RES: 'res',
  EVT: 'evt',
});

/** Worker request ops (§3.3, §3.4). */
export const OP = Object.freeze({
  // separation-worker (one instance per job)
  SEP_INIT: 'sep/init',
  SEP_SEPARATE: 'sep/separate',
  SEP_THROTTLE: 'sep/throttle',
  SEP_SELFTEST: 'sep/selftest',
  SEP_BENCHMARK: 'sep/benchmark',
  // io-worker (page lifetime)
  IO_LOAD_STEMS: 'io/load-stems',
  // analysis-worker (one instance per job)
  AN_INIT: 'an/init',
  AN_STAGE_A: 'an/stage-a',
  AN_STAGE_B: 'an/stage-b',
  AN_REGRID: 'an/regrid',
  AN_FOLLOWER_REF: 'an/follower-ref',
  // follower-worker (page lifetime)
  FOL_INIT: 'fol/init',
  FOL_LOAD: 'fol/load',
  FOL_CONFIGURE: 'fol/configure',
  FOL_START: 'fol/start',
  FOL_TIMEMAP: 'fol/timemap',
  FOL_TEMPO: 'fol/tempo',
  FOL_EDGE: 'fol/edge',
  FOL_STOP: 'fol/stop',
  FOL_RECORD: 'fol/record',
  FOL_ESTIMATE_BLEED: 'fol/estimate-bleed',
  FOL_REPLAY: 'fol/replay',
});

/** Worker → main events (`{kind: 'evt', op, reqId, data}`), §3.3–3.4. */
export const EVT = Object.freeze({
  SEP_PROGRESS: 'sep/progress',
  AN_PROGRESS: 'an/progress',
  FOL_UPDATE: 'fol/update',
  FOL_LEVEL: 'fol/level',
  FOL_DIAG: 'fol/diag',
});

/** Names accepted by `getWorker` (js/util/worker-pool.js); file `workers/<name>-worker.js`. */
export const WORKER = Object.freeze({
  SEPARATION: 'separation',
  ANALYSIS: 'analysis',
  IO: 'io',
  FOLLOWER: 'follower',
});

/** Workers that live for one job and are terminated by the job owner (§2.2). */
export const PER_JOB_WORKERS = Object.freeze(['separation', 'analysis']);

/** Which worker serves which ops and emits which events. */
export const WORKER_OPS = Object.freeze({
  separation: Object.freeze({
    ops: Object.freeze([OP.SEP_INIT, OP.SEP_SEPARATE, OP.SEP_THROTTLE, OP.SEP_SELFTEST, OP.SEP_BENCHMARK]),
    events: Object.freeze([EVT.SEP_PROGRESS]),
  }),
  io: Object.freeze({ ops: Object.freeze([OP.IO_LOAD_STEMS]), events: Object.freeze([]) }),
  analysis: Object.freeze({
    ops: Object.freeze([OP.AN_INIT, OP.AN_STAGE_A, OP.AN_STAGE_B, OP.AN_REGRID, OP.AN_FOLLOWER_REF]),
    events: Object.freeze([EVT.AN_PROGRESS]),
  }),
  follower: Object.freeze({
    ops: Object.freeze([OP.FOL_INIT, OP.FOL_LOAD, OP.FOL_CONFIGURE, OP.FOL_START, OP.FOL_TIMEMAP, OP.FOL_TEMPO,
      OP.FOL_EDGE, OP.FOL_STOP, OP.FOL_RECORD, OP.FOL_ESTIMATE_BLEED, OP.FOL_REPLAY]),
    events: Object.freeze([EVT.FOL_UPDATE, EVT.FOL_LEVEL, EVT.FOL_DIAG]),
  }),
});

/** `sep/init` policies (`settings.modelPolicy`). */
export const SEP_POLICIES = Object.freeze(['auto', 'htdemucs6s', 'scnet4']);

/** ORT execution providers / separation backends. */
export const BACKENDS = Object.freeze(['webgpu', 'wasm']);

/** `sep/progress` phases (§3.3). */
export const SEP_PHASE = Object.freeze({
  DOWNLOAD: 'download',
  PREPARE: 'prepare',
  PARITY: 'parity',
  SEPARATE: 'separate',
  SPOT_CHECK: 'spot-check',
  FINALIZE: 'finalize',
  PAUSED: 'paused',
});

/** `sep/selftest` test names (§3.3). */
export const SEP_SELFTEST = Object.freeze({
  ISTFT: 'istft',
  GPU_VS_CPU: 'gpu-vs-cpu',
  FULL_PARITY: 'full-parity',
});

/** `an/progress` stages (§3.3). */
export const AN_STAGE = Object.freeze({
  DOWNLOAD: 'download',
  BEATS: 'beats',
  DBN: 'dbn',
  SECTIONS: 'sections',
  CHORDS: 'chords',
  JUMP: 'jump',
  INTENSITY: 'intensity',
  FOLLOWER_REF: 'follower-ref',
});

/** States reported in `FollowerUpdate.state` (the follower's internal SEED never leaves the worker). */
export const FOLLOWER_STATES = Object.freeze(['IDLE', 'TRACK', 'SETTLE', 'SILENT', 'LOST']);

/** `FollowerUpdate.lostCause` values other than null [GF §5.4]. */
export const LOST_CAUSES = Object.freeze(['a', 'b', 'c']);

/** `fol/configure` coarse-tier modes. */
export const COARSE_MODES = Object.freeze(['lost-only', 'monitor', 'off']);

/** `fol/diag` kinds (§3.4). */
export const FOL_DIAG = Object.freeze({
  LOST: 'lost',
  RELOCATE: 'relocate',
  SUGGEST: 'suggest',
  GAP: 'gap',
  OVERFLOW: 'overflow',
  BLEED: 'bleed',
});

/** Control-log ops the follower applies at frame boundaries and writes to a take's control.json (§10.2). */
export const CONTROL_OP = Object.freeze({
  START: 'start',
  TIMEMAP: 'timemap',
  TEMPO: 'tempo',
  EDGE: 'edge',
  CONFIGURE: 'configure',
  STOP: 'stop',
});

/** AudioWorklet processor names (§3.7). */
export const PROCESSOR = Object.freeze({
  CAPTURE: 'session-capture',
  RECORDER: 'session-recorder',
  STRETCH: 'signalsmith-stretch',
});

/**
 * `session-capture` port message types (§3.7): `{type: PORT.CAPTURE_START, ring: SlotRingSabs}` and
 * `{type: PORT.CAPTURE_STOP}`. The `session-recorder` request is a bare `{from, to}` [IN §9].
 */
export const PORT = Object.freeze({
  CAPTURE_START: 'capture-start',
  CAPTURE_STOP: 'capture-stop',
});

/** Every op name, for validation. */
export const ALL_OPS = Object.freeze(Object.values(OP));
/** Every worker event name, for validation. */
export const ALL_EVTS = Object.freeze(Object.values(EVT));
