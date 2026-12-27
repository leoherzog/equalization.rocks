// The shortest use of Session Musician from start to end, inside the app's page and in any engine: start, put a song into the
// library, open it, play, Next, pause. tools/run-engine-tests.mjs imports it into /#session. The page needs the test hooks
// of js/boot.js (localhost and navigator.webdriver).

/** The value of `fn` as soon as it is true, or an error after `ms`. */
async function until(what, ms, fn) {
  const end = performance.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (performance.now() > end) throw new Error(`${what}: not within ${ms / 1000} s`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Run the steps, up to the first that fails, and publish window.__testResult (harness.js). */
export async function runFlow() {
  const { test, assert, metric, finish } = await import('./harness.js');
  const { removeSeed, seedSong } = await import('./seed.js');
  /** @type {any} */
  let app;
  let session;
  let songId = null;

  const steps = {
    async boot() {
      app = await until('start', 30000, () => {
        if (document.getElementById('gate')) throw new Error(`the gate shows: ${document.getElementById('gate').textContent.trim().replace(/\s+/g, ' ')}`);
        return globalThis.__session?.ready && globalThis.__session;
      });
      await app.ready;
      session = app.services.session;
      const broken = Object.entries(app.features).filter(([, state]) => state !== 'loaded').map(([name]) => name);
      assert(!broken.length, `features that did not load: ${broken.join(', ')}`);
      assert(crossOriginIsolated, 'the page is not isolated');
      // The rule for .wa-cluster is in a sheet that the kit only imports, so it stands for the sheets that index.html links itself.
      // It comes from another host than the app and can be later.
      await until('the style of the kit', 5000, () => getComputedStyle(document.querySelector('.wa-cluster')).columnGap !== 'normal');
      metric('userAgent', navigator.userAgent);
    },
    async seed() {
      songId = await seedSong(app, { title: 'Flow' });
      const row = await until('the row in the library', 5000, () => document.querySelector(`#library-rows tr[data-song-id="${songId}"]`));
      assert(row.textContent.includes('Flow'), `library row: ${row.textContent}`);
    },
    async open() {
      await session.open(songId);
      assert(session.loaded && session.songId === songId, 'the song is not open');
    },
    // From the start of the first verse, so that Next (to the chorus) cannot be mistaken for the song going on by itself.
    async play() {
      await session.seekToSection(1);
      const from = session.position().x;
      await session.play({ countIn: false });
      await until('playing', 5000, () => session.playing);
      await new Promise((r) => setTimeout(r, 3000));
      const played = session.position().x - from;
      metric('playedS', played, 's');
      assert(played > 2 && played < 4, `${played.toFixed(2)} s played in 3 s`);
    },
    async next() {
      const from = session.position();
      assert(from.section === 1, `section ${from.section} before Next`);
      const t0 = performance.now();
      document.querySelector('#cues wa-button[data-cue="next"]').click();
      await until('the cue', 1000, () => document.getElementById('cue-status').textContent);
      const to = await until('the next section', 4000, () => session.position().section === 2 && session.position());
      metric('nextS', (performance.now() - t0) / 1000, 's');
      assert(to.x - from.x > (performance.now() - t0) / 1000 + 1, `Next went from ${from.x.toFixed(2)} to ${to.x.toFixed(2)}`);
    },
    async pause() {
      session.pause();
      await until('paused', 3000, () => !session.playing);
      const { x } = session.position();
      await new Promise((r) => setTimeout(r, 500));
      assert(session.position().x === x, 'the position moved after the pause');
    },
    async cleanup() {
      await removeSeed(app, songId);
      assert(!document.querySelector(`#library-rows tr[data-song-id="${songId}"]`), 'the song is still in the library');
    },
  };
  for (const [name, fn] of Object.entries(steps)) if (!(await test(name, fn))) break;
  return finish();
}
