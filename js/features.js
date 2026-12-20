// The fixed list of feature modules that js/app.js loads (ARCHITECTURE.md §2.1).
// Pure data: also imported in Node by tools/run-browser-tests.mjs (the 404 whitelist) and the unit tests.
// Paths are relative to js/app.js. A module that does not exist yet (a later phase) is skipped by app.js;
// see the missing-versus-broken rule in §2.1.

/** Feature modules in install order. Each may export `install(ctx)` and `mount(ctx)`. */
export const FEATURES = Object.freeze([
  './storage/song-store.js',        // S1  install: ctx.services.songs
  './import/pipeline.js',           // S7  install: ctx.services.importer
  './play/session.js',              // S8  install: ctx.services.session (owns the engine)
  './input/footswitch-service.js',  // N1  install: ctx.services.footswitch
  './nav/cue-router.js',            // N2  install: ctx.services.cues
  './audio/input-service.js',       // R1  install: ctx.services.input
  './follow/follow-service.js',     // R3  install: ctx.services.follow
  './nav/improviser.js',            // N3  install: ctx.services.improviser
  './bench/calibration-flow.js',    // B1  install: ctx.services.calibration
  './bench/takes.js',               // B2  install: ctx.services.takes
  './ui/library-view.js',           // S7  mount: Songs view
  './ui/play-view.js',              // S8  mount: Transport card
  './ui/mixer-view.js',             // S8  mount: Mixer card
  './ui/grid-tools.js',             // S8  mount: grid tools
  './ui/follow-view.js',            // R3  mount: Follow me card
  './ui/cues-view.js',              // N2  mount: Cues card
  './ui/footswitch-view.js',        // N1  mount: Footswitch view
  './ui/bench-view.js',             // B2  mount: Test bench view
]);

/**
 * The feature module that owns each view's placeholder (`<p data-placeholder>`): its `mount()` removes it.
 * Keys are view ids (`#library`, …), values are FEATURES entries.
 */
export const VIEW_OWNERS = Object.freeze({
  library: './ui/library-view.js',
  play: './ui/play-view.js',
  footswitch: './ui/footswitch-view.js',
  bench: './ui/bench-view.js',
});
