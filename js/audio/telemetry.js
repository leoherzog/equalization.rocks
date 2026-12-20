// Glitch and latency telemetry (ARCHITECTURE.md §2.11; [IN §8.3]).
//
// `AudioContext.playbackStats` and `MediaStreamTrack.stats` update once per second, so they are
// polled at 1 Hz. Browser only; nothing runs at import time.

/**
 * @typedef {object} AudioTelemetry
 * @property {object|null} out `ctx.playbackStats.toJSON()` (underrunDuration, underrunEvents,
 *   totalDuration, averageLatency, minimumLatency, maximumLatency; seconds), or null where absent
 * @property {object|null} inp `track.stats.toJSON()` (deliveredFrames, totalFrames, their durations,
 *   latency, averageLatency, minimumLatency, maximumLatency; ms), or null where absent
 * @property {number} newUnderruns output underrun events since the previous update
 * @property {number} newDroppedInputFrames input frames dropped (total − delivered) since the previous update
 * @property {number} renderQuantumSize the context's render quantum (128 when the attribute is missing)
 * @property {number} baseLatency
 * @property {number} outputLatency
 */

/**
 * @param {any} obj
 * @param {string} key
 * @returns {object|null}
 */
function readStats(obj, key) {
  if (!obj || !(key in obj)) return null;
  try {
    const s = obj[key];
    return s && typeof s.toJSON === 'function' ? s.toJSON() : null;
  } catch {
    return null; // for example the stats of an ended track
  }
}

/**
 * Poll output underruns (`ctx.playbackStats`) and input frame drops (`track.stats`) every
 * `intervalMs` (1 s by default) and report them. The first update counts from the moment the
 * monitor started.
 * @param {BaseAudioContext} ctx
 * @param {MediaStreamTrack|null} track the instrument input track, or null
 * @param {(t: AudioTelemetry) => void} onUpdate
 * @param {{ intervalMs?: number }} [opts]
 * @returns {() => void} stop
 */
export function monitorAudio(ctx, track, onUpdate, { intervalMs = 1000 } = {}) {
  const dropped = (/** @type {any} */ inp) => (inp ? Math.max(0, (inp.totalFrames ?? 0) - (inp.deliveredFrames ?? 0)) : 0);
  let lastUnderruns = /** @type {any} */ (readStats(ctx, 'playbackStats'))?.underrunEvents ?? 0;
  let lastDropped = dropped(readStats(track, 'stats'));
  const id = setInterval(() => {
    const out = /** @type {any} */ (readStats(ctx, 'playbackStats'));
    const inp = /** @type {any} */ (readStats(track, 'stats'));
    const underruns = out?.underrunEvents ?? lastUnderruns;
    const drops = inp ? dropped(inp) : lastDropped;
    const c = /** @type {any} */ (ctx);
    onUpdate({
      out,
      inp,
      newUnderruns: Math.max(0, underruns - lastUnderruns),
      newDroppedInputFrames: Math.max(0, drops - lastDropped),
      renderQuantumSize: c.renderQuantumSize ?? 128,
      baseLatency: c.baseLatency ?? 0,
      outputLatency: c.outputLatency ?? 0,
    });
    lastUnderruns = underruns;
    lastDropped = drops;
  }, intervalMs);
  return () => clearInterval(id);
}
