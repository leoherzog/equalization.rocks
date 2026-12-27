// The fixed list of feature modules that js/app.js loads (ARCHITECTURE.md §2.1).
// Pure data: js/boot.js reads it to preload the modules, and the unit tests import it in Node.
// Paths are relative to js/app.js.

/** Feature modules in install order. Each may export `install(ctx)` and `mount(ctx)`. */
export const FEATURES = Object.freeze([
  './storage/song-store.js',        // install: ctx.services.songs
  './import/pipeline.js',           // install: ctx.services.importer
  './play/session.js',              // install: ctx.services.session (owns the engine)
  './play/restore.js',              // install: ctx.services.restore (the last song, on phones and tablets)
  './input/footswitch-service.js',  // install: ctx.services.footswitch
  './nav/cue-router.js',            // install: ctx.services.cues
  './audio/input-service.js',       // install: ctx.services.input
  './follow/follow-service.js',     // install: ctx.services.follow
  './nav/improviser.js',            // install: ctx.services.improviser
  './bench/calibration-flow.js',    // install: ctx.services.calibration
  './bench/takes.js',               // install: ctx.services.takes
  './ui/library-view.js',           // mount: Songs view
  './ui/song-file-view.js',         // install: ctx.services.songFile (a finished song as a file); mount: its part of Songs
  './ui/play-view.js',              // mount: Transport card
  './ui/mixer-view.js',             // mount: Mixer card
  './ui/grid-tools.js',             // mount: grid tools
  './ui/follow-view.js',            // mount: Follow mode card
  './ui/cues-view.js',              // mount: Cues card
  './ui/footswitch-view.js',        // mount: Footswitch view
  './ui/bench-view.js',             // mount: Test bench view
]);
