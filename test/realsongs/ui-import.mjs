// Real-song suite (fix round 4, T5): import a prepared song through the real UI and copy out what the app
// stored. Restated from the round-3 real-song UI script (`ui-run.mjs`).
//
// In one fresh browser profile (a new origin, so OPFS starts empty):
// 1. open the Songs view, pick the song's mix.wav with #song-file, wait for the announcer's "Ready to play";
// 2. copy manifest.json, analysis.json, the separated stems (.s16) and the follower reference (.bin) out of
//    OPFS into `outDir` (base64 slices of File.slice, byte for byte); the reference is the legacy stem's (the
//    import runs as the guitar), whatever other stems' references the manifest lists, chosen by the suite's own
//    rule (follow-eval.mjs legacyRefEntry);
// 3. run LinkSeg in the page on the import's own beats and mix (WASM, 4 threads, graph optimisation 'all', as
//    the analysis worker) and save its raw outputs (`outDir/linkseg/`), the evidence for the section checks;
// 4. open the song and read the Play view: the instrument's mixer row (first, muted, "your part"), the
//    header's tempo and the tempo readout at 100 % and at the reduced tempo.
// Every console message of error level is recorded (favicon and FEATURES 404s excepted, as the browser test
// runner does).

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { classifyConsole, loadFeaturePaths } from '../../tools/run-browser-tests.mjs';
import { instrumentStem } from '../../js/contracts/stems.js';
import { legacyRefEntry } from './follow-eval.mjs';

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

/** OPFS bytes per page.evaluate when copying files out. */
const COPY_CHUNK = 8 << 20;

/** SHA-256 of a file (the app's song id), streamed. @param {string} file */
export async function fileSha256(file) {
  const h = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

/**
 * @param {any} page
 * @param {string[]} segs  OPFS path segments
 */
async function opfsText(page, segs) {
  return page.evaluate(async (/** @type {string[]} */ s) => {
    let d = await navigator.storage.getDirectory();
    for (const x of s.slice(0, -1)) d = await d.getDirectoryHandle(x);
    return (await (await d.getFileHandle(/** @type {string} */ (s.at(-1)))).getFile()).text();
  }, segs);
}

/**
 * Copy one OPFS file to `dest`, byte for byte.
 * @param {any} page
 * @param {string[]} segs
 * @param {string} dest
 */
async function opfsCopy(page, segs, dest) {
  const size = await page.evaluate(async (/** @type {string[]} */ s) => {
    let d = await navigator.storage.getDirectory();
    for (const x of s.slice(0, -1)) d = await d.getDirectoryHandle(x);
    return (await (await d.getFileHandle(/** @type {string} */ (s.at(-1)))).getFile()).size;
  }, segs);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const fd = fs.openSync(dest, 'w');
  try {
    for (let off = 0; off < size; off += COPY_CHUNK) {
      const b64 = await page.evaluate(async (/** @type {{ s: string[], off: number, n: number }} */ a) => {
        let d = await navigator.storage.getDirectory();
        for (const x of a.s.slice(0, -1)) d = await d.getDirectoryHandle(x);
        const f = await (await d.getFileHandle(/** @type {string} */ (a.s.at(-1)))).getFile();
        const u8 = new Uint8Array(await f.slice(a.off, a.off + a.n).arrayBuffer());
        let str = '';
        for (let i = 0; i < u8.length; i += 0x8000) str += String.fromCharCode.apply(null, Array.from(u8.subarray(i, i + 0x8000)));
        return btoa(str);
      }, { s: segs, off, n: COPY_CHUNK });
      fs.writeSync(fd, Buffer.from(b64, 'base64'));
    }
  } finally {
    fs.closeSync(fd);
  }
  return size;
}

/**
 * LinkSeg's raw outputs on the import's beats and mix, written to `dir` (bt.f64, bound.f32, label.f32,
 * apred.f32, meta.json).
 * @param {any} page
 * @param {string[]} songSegs  OPFS path of the song directory
 * @param {number} frames
 * @param {number[]} beats
 * @param {string} dir
 */
async function dumpLinkSeg(page, songSegs, frames, beats, dir) {
  const meta = await page.evaluate(async (/** @type {{ songSegs: string[], frames: number, beats: number[] }} */ a) => {
    const { ORT_DIR, appUrl } = await import('/js/contracts/constants.js');
    const { MODELS, modelUrl } = await import('/js/contracts/models.js');
    const { pcmFromS16 } = await import('/js/import/decode.js');
    const { mix22kOf } = await import('/js/analysis/stage-a.js');
    const { linksegInputs, runLinkSeg } = await import('/js/analysis/linkseg.js');
    let d = await navigator.storage.getDirectory();
    for (const x of a.songSegs) d = await d.getDirectoryHandle(x);
    const buf = await (await (await d.getFileHandle('mix.s16')).getFile()).arrayBuffer();
    const t0 = performance.now();
    const pcm = pcmFromS16(buf, a.frames);
    const mix22k = mix22kOf(pcm, a.frames);
    const inputs = linksegInputs(mix22k, a.beats);
    const ort = await import(appUrl(`${ORT_DIR}ort.webgpu.min.mjs`));
    ort.env.logLevel = 'error';
    ort.env.wasm.numThreads = 4;
    const model = new Uint8Array(await (await fetch(modelUrl(MODELS.linkseg, 'local'))).arrayBuffer());
    const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'], graphOptimizationLevel: 'all', logSeverityLevel: 3 });
    const out = await runLinkSeg(session, inputs, ort);
    await session.release();
    /** @param {Float32Array|Float64Array} ta */
    const b64 = (ta) => {
      const u8 = new Uint8Array(ta.buffer, ta.byteOffset, ta.byteLength);
      let s = '';
      for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, Array.from(u8.subarray(i, i + 0x8000)));
      return btoa(s);
    };
    /** @type {any} */ (globalThis).__realsongLinkSeg = { bt: b64(Float64Array.from(inputs.bt)), bound: b64(out.bound), label: b64(out.label), apred: b64(out.apred) };
    const sizes = Object.fromEntries(Object.entries(/** @type {any} */ (globalThis).__realsongLinkSeg).map(([k, v]) => [k, /** @type {string} */ (v).length]));
    return { N: out.N, ms: Math.round(performance.now() - t0), threads: ort.env.wasm.numThreads, sizes };
  }, { songSegs, frames, beats });
  fs.mkdirSync(dir, { recursive: true });
  for (const k of ['bt', 'bound', 'label', 'apred']) {
    const parts = [];
    const CH = 4 << 20;
    for (let off = 0; off < meta.sizes[k]; off += CH) {
      parts.push(await page.evaluate((/** @type {{ k: string, off: number, CH: number }} */ a) => /** @type {any} */ (globalThis).__realsongLinkSeg[a.k].slice(a.off, a.off + a.CH), { k, off, CH }));
    }
    fs.writeFileSync(path.join(dir, `${k}.${k === 'bt' ? 'f64' : 'f32'}`), Buffer.from(parts.join(''), 'base64'));
  }
  await page.evaluate(() => { delete (/** @type {any} */ (globalThis)).__realsongLinkSeg; });
  const out = { N: meta.N, ms: meta.ms, threads: meta.threads, source: 'LinkSeg in the page on the import\'s beats and mix.s16: WASM EP, 4 threads, graphOptimizationLevel all' };
  fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify(out, null, 1)}\n`);
  return out;
}

/**
 * Import one song through the UI and read the Play view.
 * @param {{ launch: (o: any) => Promise<any>, startServer: (o?: any) => Promise<any>,
 *   song: import('./songs.mjs').RealSong, profileDir: string, outDir: string, tempoPct: number,
 *   timeoutS: number, serverOptions?: any, log?: (s: string) => void, featuresRoot?: string }} p
 * @returns {Promise<Record<string, any>>} what the UI showed (also written to `outDir/ui.json`); `error` when a
 *   step threw or timed out (the steps after it did not run)
 */
export async function importThroughUi({ launch, startServer, song, profileDir, outDir, tempoPct, timeoutS, serverOptions = {}, log = () => {}, featuresRoot }) {
  const mixPath = path.join(song.dir, 'mix.wav');
  const songId = await fileSha256(mixPath);
  const featurePaths = await loadFeaturePaths(featuresRoot ? path.join(featuresRoot, 'js', 'features.js') : undefined);
  fs.rmSync(profileDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  /** @type {Record<string, any>} */
  const ui = { songId, console: [], ready: false };
  const server = await startServer(serverOptions);
  /** @type {any} */
  let ctx = null;
  try {
    ctx = await launch({ profileDir, contextOptions: { viewport: { width: 1280, height: 900 } } });
    const page = ctx.pages()[0] ?? await ctx.newPage();
    const onConsole = (/** @type {any} */ m) => {
      const verdict = classifyConsole(m, { featurePaths });
      if (verdict === 'fail') ui.console.push(`${m.type()}: ${m.text()}`.slice(0, 500));
    };
    ctx.on('console', onConsole);
    ctx.on('weberror', (/** @type {any} */ we) => ui.console.push(`uncaught: ${we.error()?.message ?? we.error()}`.slice(0, 500)));
    await page.goto(`${server.url}?models=local#library`);
    await page.waitForFunction(() => /** @type {any} */ (window).__session?.ready, null, { timeout: 60000 });
    await page.evaluate(() => /** @type {any} */ (window).__session.ready);
    await page.evaluate(() => {
      const w = /** @type {any} */ (window);
      w.__realsong = { ann: [], ev: [], t0: performance.now() };
      const a = /** @type {HTMLElement} */ (document.getElementById('announcer'));
      new MutationObserver(() => {
        const t = a.textContent?.trim();
        if (t) w.__realsong.ann.push([Math.round(performance.now() - w.__realsong.t0), t]);
      }).observe(a, { childList: true, characterData: true, subtree: true });
      for (const ev of ['import-progress', 'import-done', 'import-failed']) {
        w.__session.bus.addEventListener(ev, (/** @type {any} */ e) => {
          const d = e.detail ?? {};
          w.__realsong.ev.push({ t: Math.round(performance.now() - w.__realsong.t0), ev, stage: d.stage, state: d.state, separation: ev === 'import-done' ? d.separation : undefined, error: d.error ? String(d.error.message ?? d.error) : undefined });
        });
      }
    });
    log(`importing ${song.name} through #song-file`);
    const t0 = Date.now();
    await page.setInputFiles('#song-file', mixPath);
    await page.waitForFunction(() => {
      const r = /** @type {any} */ (window).__realsong;
      return r.ann.some((/** @type {[number, string]} */ [, t]) => /^Ready to play|could not|failed/i.test(t)) || r.ev.some((/** @type {any} */ e) => e.ev === 'import-failed');
    }, null, { timeout: timeoutS * 1000, polling: 1000 });
    ui.importS = (Date.now() - t0) / 1000;
    const rs = await page.evaluate(() => /** @type {any} */ (window).__realsong);
    ui.announcements = rs.ann.map((/** @type {[number, string]} */ [, t]) => t);
    ui.readyText = rs.ann.map((/** @type {[number, string]} */ [, t]) => t).find((/** @type {string} */ t) => /^Ready to play/.test(t)) ?? null;
    ui.ready = Boolean(ui.readyText);
    const done = rs.ev.find((/** @type {any} */ e) => e.ev === 'import-done');
    ui.separation = done?.separation ?? null;
    /** @type {Record<string, {first: number, last: number}>} */
    const stages = {};
    for (const e of rs.ev) {
      if (!e.stage) continue;
      const s = (stages[e.stage] ??= { first: e.t, last: e.t });
      s.last = e.t;
    }
    ui.stagesMs = stages;
    log(`import: ${ui.ready ? 'ready' : 'NOT ready'} after ${ui.importS.toFixed(1)} s`);
    if (!ui.ready) {
      ui.failure = rs.ev.find((/** @type {any} */ e) => e.ev === 'import-failed') ?? rs.ann.at(-1) ?? null;
      return ui;
    }

    // ---- copy what the app stored
    const songSegs = ['session', 'v1', 'songs', songId];
    const manifest = JSON.parse(await opfsText(page, [...songSegs, 'manifest.json']));
    fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 1)}\n`);
    const adir = String(manifest.analysis?.dir ?? 'analysis/a1').split('/');
    const analysisText = await opfsText(page, [...songSegs, ...adir, 'analysis.json']);
    fs.writeFileSync(path.join(outDir, 'analysis.json'), analysisText);
    const tc = Date.now();
    // The Beat This! logits the analysis came from (for the gated grid-tempo unit test; integration round 4).
    await opfsCopy(page, [...songSegs, ...adir, 'beat-logits.f32'], path.join(outDir, 'beat-logits.f32')).catch((/** @type {any} */ e) => log(`no beat-logits.f32 (${e?.message ?? e})`));
    for (const st of manifest.separation?.stems ?? []) await opfsCopy(page, [...songSegs, ...String(st.file).split('/')], path.join(outDir, 'stems', `${st.name}.s16`));
    const ref = legacyRefEntry(manifest, manifest.separation?.modelId);
    if (ref) await opfsCopy(page, [...songSegs, ...String(ref.file).split('/')], path.join(outDir, path.basename(ref.file)));
    ui.followerRef = ref ? path.basename(ref.file) : null;
    ui.copyS = (Date.now() - tc) / 1000;
    const analysis = JSON.parse(analysisText);
    ui.linkseg = await dumpLinkSeg(page, songSegs, manifest.frames, analysis.beats, path.join(outDir, 'linkseg'));
    log(`copied stems and reference in ${ui.copyS.toFixed(1)} s; LinkSeg evidence ${ui.linkseg.N} beats in ${(ui.linkseg.ms / 1000).toFixed(1)} s`);

    // ---- the Play view
    const inst = instrumentStem(manifest.separation.modelId);
    await page.click(`#library-rows tr[data-song-id="${songId}"] button[data-action="open"]`);
    await page.waitForFunction(() => /** @type {any} */ (window).__session.store.get('song') && location.hash === '#play', null, { timeout: 60000 });
    await page.waitForFunction(() => /** @type {any} */ (window).__session.services.session.loaded, null, { timeout: 120000 });
    await page.waitForSelector('#mixer-rows tr', { timeout: 20000 });
    await sleep(500);
    ui.yourPart = await page.evaluate((/** @type {string} */ stem) => {
      const w = /** @type {any} */ (window);
      const box = /** @type {HTMLInputElement|null} */ (document.getElementById(`mix-mute-${stem}`));
      const tr = box?.closest('tr');
      return {
        stem,
        exists: Boolean(box),
        muted: box?.checked ?? null,
        mark: tr?.querySelector('mark')?.textContent ?? null,
        firstRow: document.querySelector('#mixer-rows tr') === tr,
        store: w.__session.store.get('mix')?.[stem] ?? null,
        engine: w.__session.services.session.engine?.mixer?.getStem?.(stem) ?? null,
      };
    }, inst);
    ui.header = await page.evaluate(() => document.getElementById('play-song-title')?.textContent?.trim() ?? null);
    const readout = () => page.evaluate(() => document.getElementById('tempo-readout')?.textContent?.trim() ?? null);
    const setTempo = async (/** @type {number} */ pct) => {
      await page.locator('#tempo').fill(String(pct));
      await page.waitForFunction((/** @type {number} */ p) => /** @type {any} */ (window).__session.store.get('transport').tempoPct === p, pct, { timeout: 5000 });
      await sleep(300);
    };
    ui.readoutOnOpen = await readout();
    await setTempo(tempoPct);
    ui.readoutReduced = await readout();
    ui.tempoPct = tempoPct;
    await setTempo(100);
    ui.readout100 = await readout();
    log(`play view: ${ui.header} | ${ui.readoutReduced} | ${ui.readout100}`);
  } catch (e) {
    // a timeout or a broken page: recorded, judged as a failure of the step it interrupted
    ui.error = String(/** @type {Error} */ (e)?.message ?? e).split('\n')[0].slice(0, 500);
    log(`UI run stopped: ${ui.error}`);
  } finally {
    fs.writeFileSync(path.join(outDir, 'ui.json'), `${JSON.stringify(ui, null, 1)}\n`);
    if (ctx) await ctx.close().catch(() => {});
    await server.stop().catch(() => {});
  }
  return ui;
}
