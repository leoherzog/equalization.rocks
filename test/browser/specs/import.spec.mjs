// S7 import spec (ARCHITECTURE.md §2.9, §5.1, §12 S7): the whole import flow through the real UI.
//
//   node tools/run-browser-tests.mjs import --profile s7-import
//
// 1. `short/mix.wav` through `#song-file` (setInputFiles): the job card's stages advance in §5.1 order and
//    "Ready to play" is announced; while it runs the row's Play button is disabled with a reason, and a
//    second file dropped with a synthetic DataTransfer queues behind it (and later imports too).
// 2. OPFS: a valid manifest, `mix.s16` present at the first `separate` stage event, six stem files, a valid
//    analysis.json whose stageB is 'done' iff `/js/analysis/stage-b.js` answers 200 (HEAD) else 'skipped';
//    the library row shows the title, 0:30 and ≈ 120 BPM; no separation or analysis worker is alive.
// 3. Re-importing the same file finishes in < 3 s without creating a separation worker.
// 4. Extras: repair after stageB is set to 'skipped'; the 'skipped' path with stage B hidden from the worker
//    (the runner's module list without stage-b.js); regrid ×2 and back.
// 5. `basic/mix.wav`: `store.transport.state = 'playing'` → a `paused` event and no segment progress for
//    3 s; back to 'stopped' → it continues; Cancel → 'cancelled'; Resume (no file chooser) completes from
//    the saved mix and progress.json.
// 6. `waltz/mix.wav`: Delete during the import cancels the job first, then removes the song folder.
// 7. A dropped (and a picked) `.txt` sets aria-invalid and the helper text; a valid file clears them.
// 8. The filter (#library-filter, a wa-input) narrows the rows by title or file name; its clear button shows them all.
// The view is Web Awesome (DESIGN F.3): job cards are wa-cards whose stages pair a wa-progress-bar with a state text,
// row actions are wa-buttons in a wa-button-group named after the song, and #song-file stays a native file input.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { choose, dialogShown, innerAttr, openSession, toggleDetails, typeInto, wantStep } from '../wa.mjs';

export const timeout = 1200;

const scratch = process.env.S || (process.env.SESSION_PW ? path.dirname(process.env.SESSION_PW) : '');
const SONGS = process.env.SESSION_TESTSONGS || path.join(scratch, 'testsongs');
const songFile = (name) => path.join(SONGS, name, 'mix.wav');
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const STAGES = ['hash', 'decode', 'model', 'separate', 'analyze-a', 'analyze-b', 'save'];

export default async ({ page, baseURL, log }) => {
  const failures = [];
  const metrics = {};
  const metric = (name, value, unit) => { metrics[name] = unit ? { value, unit } : { value }; };
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
    return Boolean(cond);
  };
  const step = async (name, fn) => {
    if (!wantStep(name)) return;
    const t0 = Date.now();
    try {
      await fn();
    } catch (e) {
      failures.push(`${name}: ${e?.stack ?? e}`);
    }
    log(`${name}: ${Date.now() - t0} ms`);
  };

  for (const s of ['short', 'basic', 'waltz']) {
    if (!fs.existsSync(songFile(s))) {
      return { ok: false, failures: [`test song missing: ${songFile(s)} (run tools/make-test-song.py)`], metrics };
    }
  }
  const ids = { short: sha256(songFile('short')), basic: sha256(songFile('basic')), waltz: sha256(songFile('waltz')) };
  let fileChoosers = 0;
  page.on('filechooser', () => { fileChoosers += 1; });

  // ---- page helpers -------------------------------------------------------------------------------
  const ready = async () => {
    await page.waitForFunction(() => window.__session?.ready, null, { timeout: 30000 });
    await page.evaluate(() => window.__session.ready);
  };
  /** Install the recorders: worker creations, bus events, announcements, mix.s16 at the first separate event. */
  const hook = () => page.evaluate(async () => {
    const wp = await import('/js/util/worker-pool.js');
    const opfs = await import('/js/storage/opfs.js');
    window.__made = { separation: 0, analysis: 0, io: 0, follower: 0 };
    wp.setWorkerFactory((name, url) => {
      window.__made[name] += 1;
      return new Worker(url, { type: 'module', name });
    });
    window.__ev = [];
    window.__mixAtSep = {};
    const bus = window.__session.bus;
    for (const type of ['import-progress', 'import-done', 'import-failed', 'error']) {
      bus.addEventListener(type, (e) => {
        let d;
        try {
          d = structuredClone(e.detail ?? {});
        } catch {
          d = { message: String(e.detail?.message ?? '') };
        }
        if (d.detail instanceof Error) d.detail = d.detail.message;
        const rec = { t: performance.now(), type, ...d };
        window.__ev.push(rec);
        if (type === 'import-progress' && d.stage === 'separate' && d.state === 'running' && d.songId && !(d.songId in window.__mixAtSep)) {
          window.__mixAtSep[d.songId] = null;
          opfs.fileSize(['songs', d.songId, 'mix.s16']).then((n) => { window.__mixAtSep[d.songId] = n; });
        }
      });
    }
    window.__said = [];
    const out = document.getElementById('announcer');
    new MutationObserver(() => window.__said.push({ t: performance.now(), text: out.textContent })).observe(out, { childList: true, characterData: true, subtree: true });
  });
  const now = () => page.evaluate(() => performance.now());
  const events = (filter = {}) => page.evaluate((f) => window.__ev.filter((e) => Object.entries(f).every(([k, v]) => e[k] === v)), filter);
  /** The first job (of `kind`) that published progress at or after page time `t0`. */
  const jobAfter = (t0, kind = 'import') => page.waitForFunction(([t, k]) => window.__ev
    .find((e) => e.type === 'import-progress' && e.kind === k && e.t >= t)?.jobId ?? null, [t0, kind], { timeout: 20000 }).then((h) => h.jsonValue());
  const waitEvent = (pred, args, timeoutMs) => page.waitForFunction(([p, a]) => {
    const fn = new Function('e', 'a', `return (${p})(e, a);`);
    return window.__ev.find((e) => fn(e, a)) ?? null;
  }, [pred.toString(), args], { timeout: timeoutMs, polling: 50 }).then((h) => h.jsonValue());
  const ended = (jobId, timeoutMs) => waitEvent((e, a) => (e.type === 'import-done' || e.type === 'import-failed') && e.jobId === a, jobId, timeoutMs);
  const alive = () => page.evaluate(async () => {
    const { isAlive } = await import('/js/util/worker-pool.js');
    return { separation: isAlive('separation'), analysis: isAlive('analysis') };
  });
  const rowInfo = (songId) => page.evaluate((id) => {
    const tr = document.querySelector(`#library-rows tr[data-song-id="${id}"]`);
    if (!tr) return null;
    const btn = (a) => tr.querySelector(`wa-button[data-action="${a}"]`);
    const inner = (b) => b.shadowRoot?.querySelector('button');
    const th = tr.querySelector('[data-field="title"]');
    return {
      title: th.firstElementChild?.textContent ?? '',
      note: th.querySelector('small')?.textContent ?? '',
      length: tr.querySelector('[data-field="length"]').textContent.trim(),
      lengthIso: tr.querySelector('[data-field="length"] time')?.dateTime ?? null,
      tempo: tr.querySelector('[data-field="tempo"]').textContent.trim(),
      bpm: Number(tr.querySelector('[data-field="tempo"] data')?.value ?? NaN),
      stems: tr.querySelector('[data-field="stems"]').textContent.trim(),
      playDisabled: btn('open').disabled,
      playDescription: inner(btn('open'))?.getAttribute('aria-description') ?? null,
      group: tr.querySelector('wa-button-group')?.label ?? null,
      resumeHidden: btn('resume').hidden,
      status: tr.dataset.status,
    };
  }, songId);
  const song = (songId) => page.evaluate(async (id) => {
    const { readJson, fileSize, exists } = await import('/js/storage/opfs.js');
    const { validateManifest, validateAnalysis } = await import('/js/contracts/schema.js');
    const m = await readJson(['songs', id, 'manifest.json']);
    const a = await readJson(['songs', id, 'analysis', 'a1', 'analysis.json']);
    const stems = {};
    for (const st of m?.separation?.stems ?? []) stems[st.name] = await fileSize(['songs', id, ...st.file.split('/')]);
    return {
      manifest: m, manifestProblems: m ? validateManifest(m) : ['missing'],
      analysisProblems: a ? validateAnalysis(a) : ['missing'],
      stageB: a?.stageB ?? null, beats: a?.beats?.length ?? 0, songBpm: a?.tempo?.songBpm ?? null, stemsModelId: a?.inputs?.stemsModelId ?? null,
      mixBytes: await fileSize(['songs', id, 'mix.s16']), stems, dir: await exists(['songs', id]),
    };
  }, songId);
  const setTransport = (state) => page.evaluate((s) => {
    const st = window.__session.store;
    st.set('transport', { ...st.get('transport'), state: s });
  }, state);
  const dropFiles = (specs) => page.evaluate(async (list) => {
    const dt = new DataTransfer();
    for (const f of list) {
      let bytes;
      if (f.wav) {
        // A 12 s groove at 120 BPM: kick on the beats, hats on the 8ths, a C major chord.
        const { encodeWav } = await import('/js/dsp/wav.js');
        const sr = 44100;
        const n = sr * 12;
        const L = new Float32Array(n);
        const R = new Float32Array(n);
        let seed = 7;
        const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
        for (let b = 0; b < 24; b++) {
          const k0 = Math.round(b * 0.5 * sr);
          for (let i = 0; i < 0.25 * sr && k0 + i < n; i++) {
            const t = i / sr;
            const v = 0.6 * Math.exp(-t * 18) * Math.sin(2 * Math.PI * (55 + 90 * Math.exp(-t * 40)) * t);
            L[k0 + i] += v;
            R[k0 + i] += v;
          }
          for (const h of [0, 0.25]) {
            const h0 = Math.round((b * 0.5 + h) * sr);
            for (let i = 0; i < 0.04 * sr && h0 + i < n; i++) {
              const v = 0.12 * Math.exp(-i / sr * 120) * rnd();
              L[h0 + i] += v;
              R[h0 + i] += 0.8 * v;
            }
          }
        }
        for (let i = 0; i < n; i++) {
          const t = i / sr;
          const c = 0.05 * (Math.sin(2 * Math.PI * 261.63 * t) + Math.sin(2 * Math.PI * 329.63 * t) + Math.sin(2 * Math.PI * 392 * t));
          L[i] += c;
          R[i] += c;
        }
        bytes = encodeWav([L, R], sr, { format: 'pcm16' });
      } else bytes = new TextEncoder().encode(f.text ?? 'hello');
      if (f.wav) window.__dropBytes = bytes;
      dt.items.add(new File([bytes], f.name, { type: f.type }));
    }
    const card = document.getElementById('import');
    const fire = (type) => card.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    fire('dragenter');
    fire('dragover');
    const highlighted = 'dropping' in card.dataset;
    const dropNotCancelled = fire('drop');
    return { highlighted, cleared: !('dropping' in card.dataset), defaultPrevented: !dropNotCancelled, types: [...dt.types] };
  }, specs);
  const inputState = () => page.evaluate(() => ({
    invalid: document.getElementById('song-file').getAttribute('aria-invalid'),
    help: document.getElementById('song-file-help').textContent,
    jobs: Object.keys(window.__session.store.get('imports')).length,
  }));

  // ---- start from an empty library -----------------------------------------------------------------
  await openSession(page, baseURL, 'library');
  await hook();
  await page.evaluate(async () => {
    const s = window.__session.services;
    await s.importer.cancelAll();
    for (const j of s.importer.jobs()) await s.importer.cancel(j.jobId);
    const r = await s.songs.clearAll();
    if (r.ok === false) throw new Error(`clearAll: ${JSON.stringify(r)}`);
    await s.importer.refreshLibrary();
  });
  const helpText = (await inputState()).help;

  await step('view mounted', async () => {
    const v = await page.evaluate(() => ({
      importHidden: document.getElementById('import').hidden,
      cardHidden: document.getElementById('library-card').hidden,
      placeholder: Boolean(document.querySelector('#library [data-placeholder]')),
      empty: !document.getElementById('library-empty').hidden,
      importer: Boolean(window.__session.services.importer),
      feature: window.__session.features['./import/pipeline.js'],
      view: window.__session.features['./ui/library-view.js'],
      invalid: document.getElementById('song-file').getAttribute('aria-invalid'),
    }));
    check(!v.importHidden && !v.cardHidden && !v.placeholder, `cards not shown: ${JSON.stringify(v)}`);
    check(v.empty, 'the empty-library message is hidden');
    check(v.importer && v.feature === 'loaded' && v.view === 'loaded', `features: ${JSON.stringify(v)}`);
    check(v.invalid === null, `aria-invalid at start: ${v.invalid}`);
  });

  // ---- 1. short/mix.wav through #song-file ----------------------------------------------------------
  let shortJob = null;
  let dropJob = null;
  let shortStart = 0;
  await step('import short (setInputFiles), Play disabled, second file dropped and queued', async () => {
    shortStart = await now();
    await page.setInputFiles('#song-file', songFile('short'));
    shortJob = await jobAfter(shortStart);
    // The row appears after decode (manifest created) and is not playable yet.
    await page.waitForFunction((id) => document.querySelector(`#library-rows tr[data-song-id="${id}"]`), ids.short, { timeout: 60000 });
    // The reason reaches the button inside the host once it has rendered.
    const playSel = `#library-rows tr[data-song-id="${ids.short}"] wa-button[data-action="open"]`;
    for (let i = 0; i < 50 && !(await innerAttr(page, playSel, 'aria-description')); i++) await page.waitForTimeout(100);
    const row = await rowInfo(ids.short);
    check(row.playDisabled, 'Play is enabled during the import');
    check(/Still importing/.test(row.note), `row reason during the import: "${row.note}"`);
    check(row.playDescription === row.note, `Play is not described by the reason: ${row.playDescription}`);
    check(row.group === 'Actions for mix', `row actions group label: ${row.group}`);
    metric('short.rowDuringImport', `${row.note} / play disabled ${row.playDisabled}`);
    // A second file, dropped with a synthetic DataTransfer, queues behind the running import.
    const d = await dropFiles([{ name: 'drop-test.wav', type: 'audio/wav', wav: true }]);
    check(d.highlighted && d.cleared && d.defaultPrevented, `drop target: ${JSON.stringify(d)}`);
    const q = await page.evaluate(() => Object.values(window.__session.store.get('imports')).map((j) => ({ id: j.jobId, f: j.fileName, s: j.status })));
    const dropped = q.find((j) => j.f === 'drop-test.wav');
    const first = q.find((j) => j.id === shortJob);
    check(dropped?.s === 'queued', `dropped file not queued: ${JSON.stringify(q)}`);
    dropJob = dropped?.id ?? null;
    check(first && first.s === 'running', `first import not running: ${JSON.stringify(q)}`);
    const cards = await page.evaluate(() => [...document.querySelectorAll('#import-jobs > wa-card')].map((a) => ({
      heading: a.querySelector('[data-field="title"]').closest('h3').textContent.replace(/\s+/g, ' ').trim(),
      headerSlot: a.querySelector('h3').slot,
      stages: [...a.querySelectorAll('li[data-stage]')].map((li) => li.dataset.stage),
      // Each stage: a wa-progress-bar named like the visible stage label, and a state text beside it.
      labelled: [...a.querySelectorAll('li[data-stage]')].every((li) => li.querySelector('wa-progress-bar')?.label === li.querySelector('[data-field="label"]').textContent
        && li.querySelector('[data-field="state"]')),
      busy: [...a.querySelectorAll('li[aria-busy="true"]')].map((li) => li.dataset.stage),
      waiting: a.dataset.status === 'queued' ? [...a.querySelectorAll('[data-field="state"]')].every((x) => x.textContent === 'Waiting') : null,
    })));
    check(cards.length === 2, `job cards: ${JSON.stringify(cards)}`);
    check(cards.some((c) => /^Waiting to import drop-test/.test(c.heading)), `queued card heading: ${JSON.stringify(cards.map((c) => c.heading))}`);
    check(cards.every((c) => JSON.stringify(c.stages) === JSON.stringify(STAGES) && c.labelled && c.headerSlot === 'header'), `job card stages or labels: ${JSON.stringify(cards)}`);
    check(cards.some((c) => c.busy.length > 0), `no running stage is aria-busy: ${JSON.stringify(cards.map((c) => c.busy))}`);
    check(cards.filter((c) => c.waiting !== null).every((c) => c.waiting), `queued card stage texts: ${JSON.stringify(cards)}`);
    metric('queue.second', `${dropped?.f} ${dropped?.s}`);
  });

  await step('short: stages in §5.1 order, Ready to play within 10 min', async () => {
    const end = await ended(shortJob, 600000);
    check(end.type === 'import-done', `short ended with ${JSON.stringify(end)}`);
    const ms = end.t - shortStart;
    metric('short.importS', Math.round(ms) / 1000, 's');
    check(ms < 600000, `short took ${ms} ms`);
    const ev = await events({ jobId: shortJob, type: 'import-progress' });
    const first = {};
    const done = {};
    for (const e of ev) {
      if (['running', 'paused', 'done', 'skipped'].includes(e.state) && !(e.stage in first)) first[e.stage] = e.t;
      if (['done', 'skipped'].includes(e.state) && !(e.stage in done)) done[e.stage] = e.t;
    }
    const order = STAGES.filter((s) => s in first).sort((a, b) => first[a] - first[b]);
    metric('short.stageStartOrder', order.join(' → '));
    check(STAGES.every((s) => s in done), `stages never finished: ${STAGES.filter((s) => !(s in done)).join(', ')}`);
    const before = (a, b) => check(first[a] <= first[b], `stage ${b} started before ${a}`);
    before('hash', 'decode');
    before('decode', 'model');
    check(first.separate >= done.model && first['analyze-a'] >= done.model, 'separate/analyze-a started before the model stage finished');
    check(first['analyze-b'] >= done.separate && first['analyze-b'] >= done['analyze-a'], 'analyze-b started before separate and analyze-a finished');
    check(first.save >= done['analyze-b'], 'save started before analyze-b finished');
    const overlap = Math.min(done.separate, done['analyze-a']) - Math.max(first.separate, first['analyze-a']);
    metric('short.separateAnalyzeAOverlapS', Math.round(overlap) / 1000, 's');
    check(overlap > 0, 'separate and analyze-a did not run in parallel');
    for (const s of STAGES) metric(`short.stage.${s}.s`, Math.round((done[s] - first[s])) / 1000, 's');
    const said = await page.evaluate(() => window.__said.map((x) => ({ t: x.t, text: x.text })));
    const readyMsg = said.find((x) => /Ready to play: “mix”/.test(x.text));
    check(readyMsg, `no "Ready to play" announcement: ${JSON.stringify(said.map((x) => x.text))}`);
    metric('short.announcements', said.filter((x) => x.t >= shortStart && x.t <= end.t + 50).map((x) => x.text).join(' | '));
    const phases = [...new Set(ev.filter((e) => e.stage === 'separate' && e.phase).map((e) => e.phase))];
    metric('short.separatePhases', phases.join(','));
    const det = end.separation;
    metric('short.separation', det ? `${det.modelId} ${det.backend} ${det.segments} segments rtf ${det.rtf?.toFixed?.(3)}` : 'none');
  });

  await step('the dropped file finished too', async () => {
    check(dropJob, 'no job for the dropped file');
    const dropEnd = await ended(dropJob, 300000);
    metric('drop.importS', Math.round(dropEnd.t - shortStart) / 1000, 's');
    check(dropEnd?.type === 'import-done', `dropped file: ${JSON.stringify(dropEnd)}`);
    if (dropEnd?.songId) {
      const s = await song(dropEnd.songId);
      check(s.manifestProblems.length === 0 && s.manifest.separation.status === 'done', `dropped song manifest: ${s.manifestProblems.join('; ')}`);
      metric('drop.song', `${s.manifest.title} ${s.manifest.durationS} s, ${s.beats} beats, ${s.manifest.source.sampleRate} Hz source`);
    }
  });

  await step('short: OPFS files, library row, workers gone', async () => {
    const s = await song(ids.short);
    check(s.manifestProblems.length === 0, `manifest problems: ${s.manifestProblems.join('; ')}`);
    const m = s.manifest;
    check(m.separation.status === 'done' && m.analysis.status === 'done', `statuses: ${m.separation.status} / ${m.analysis.status}`);
    check(m.frames === 1323000 && m.durationS === 30 && m.source.sampleRate === 44100 && m.source.channels === 2, `manifest audio: ${m.frames} ${m.durationS} ${JSON.stringify(m.source)}`);
    check(m.title === 'mix' && m.fileName === 'mix.wav', `title ${m.title} / ${m.fileName}`);
    const want = m.frames * 4;
    check(s.mixBytes === want, `mix.s16 ${s.mixBytes} bytes, want ${want}`);
    const mixAtSep = await page.evaluate((id) => window.__mixAtSep[id], ids.short);
    check(mixAtSep === want, `mix.s16 at the first separate event: ${mixAtSep}`);
    metric('short.mixBytesAtFirstSeparateEvent', mixAtSep);
    const names = Object.keys(s.stems);
    check(names.length === 6, `stems: ${names.join(',')}`);
    check(Object.values(s.stems).every((n) => n === want), `stem sizes: ${JSON.stringify(s.stems)}`);
    metric('short.stemFiles', `${names.join(',')} × ${want} B`);
    check(s.analysisProblems.length === 0, `analysis problems: ${s.analysisProblems.slice(0, 5).join('; ')}`);
    const head = await page.evaluate(async () => (await fetch('/js/analysis/stage-b.js', { method: 'HEAD', cache: 'no-store' })).status);
    const expected = head === 200 ? 'done' : 'skipped';
    check(s.stageB === expected && m.analysis.stageB === expected, `stageB analysis.json ${s.stageB}, manifest ${m.analysis.stageB}, expected ${expected} (HEAD ${head})`);
    metric('short.stageB', `${s.stageB} (HEAD stage-b.js ${head})`);
    check(s.stemsModelId === m.separation.modelId, `stemsModelId ${s.stemsModelId}`);
    metric('short.followerRefs', m.followerRefs.map((r) => r.file).join(',') || 'none');
    const row = await rowInfo(ids.short);
    check(row?.title === 'mix', `row title ${row?.title}`);
    check(row?.length === '0:30' && row?.lengthIso === 'PT30S', `row length ${row?.length} ${row?.lengthIso}`);
    check(Math.abs(row?.bpm - 120) <= 2, `row tempo ${row?.tempo}`);
    check(/^6 · /.test(row?.stems ?? ''), `row stems ${row?.stems}`);
    check(row && !row.playDisabled && row.resumeHidden, `row buttons after the import: ${JSON.stringify(row)}`);
    metric('short.row', `${row?.title} | ${row?.length} | ${row?.tempo} | ${row?.stems}`);
    const a = await alive();
    check(!a.separation && !a.analysis, `workers alive after the import: ${JSON.stringify(a)}`);
    metric('short.aliveAfter', JSON.stringify(a));
    const jobs = await page.evaluate(() => Object.keys(window.__session.store.get('imports')).length);
    check(jobs === 0, `${jobs} job cards left`);
  });

  // ---- 8. filter, storage meter ------------------------------------------------------------------------
  await step('filter by title and file name, clear button, storage meter', async () => {
    const shown = () => page.evaluate(() => ({
      rows: [...document.querySelectorAll('#library-rows tr')].map((tr) => tr.querySelector('[data-field="title"]').firstElementChild.textContent),
      empty: document.getElementById('library-empty').hidden ? null : document.getElementById('library-empty').textContent,
    }));
    const all = await shown();
    check(all.rows.length === 2 && all.empty === null, `rows before filtering: ${JSON.stringify(all)}`);
    await typeInto(page, '#library-filter', 'DROP');
    const byTitle = await shown();
    check(JSON.stringify(byTitle.rows) === '["drop-test"]', `filter by title: ${JSON.stringify(byTitle)}`);
    await typeInto(page, '#library-filter', 'mix.wav');
    const byFile = await shown();
    check(JSON.stringify(byFile.rows) === '["mix"]', `filter by file name: ${JSON.stringify(byFile)}`);
    await typeInto(page, '#library-filter', 'zzz');
    const none = await shown();
    check(none.rows.length === 0 && none.empty === 'No songs match “zzz”.', `filter with no match: ${JSON.stringify(none)}`);
    await page.click('#library-filter [part~="clear-button"]');
    await page.waitForFunction(() => document.querySelectorAll('#library-rows tr').length === 2, null, { timeout: 5000 });
    const cleared = await shown();
    check(cleared.rows.length === 2 && cleared.empty === null, `after the clear button: ${JSON.stringify(cleared)}`);
    await page.waitForFunction(() => document.getElementById('storage-use-text').textContent !== '', null, { timeout: 5000 });
    const m = await page.evaluate(() => {
      const meter = document.getElementById('storage-use');
      return {
        label: document.getElementById(meter.getAttribute('aria-labelledby'))?.textContent,
        writing: getComputedStyle(meter).writingMode,
        wide: meter.getBoundingClientRect().width > meter.getBoundingClientRect().height,
        text: document.getElementById('storage-use-text').textContent,
      };
    });
    check(m.label === 'Storage used by this site' && m.writing === 'horizontal-tb' && m.wide, `storage meter: ${JSON.stringify(m)}`);
    metric('storage.text', m.text);
  });

  // ---- 3. re-import ----------------------------------------------------------------------------------
  await step('re-import short < 3 s without separation', async () => {
    const made0 = await page.evaluate(() => ({ ...window.__made }));
    const t0 = await now();
    await page.setInputFiles('#song-file', songFile('short'));
    const job = await jobAfter(t0);
    const end = await ended(job, 30000);
    const ms = end.t - t0;
    metric('reimport.ms', Math.round(ms), 'ms');
    check(end.type === 'import-done' && end.already === true, `re-import: ${JSON.stringify(end)}`);
    check(ms < 3000, `re-import took ${ms} ms`);
    const made = await page.evaluate(() => ({ ...window.__made }));
    check(made.separation === made0.separation && made.analysis === made0.analysis, `workers created during the re-import: ${JSON.stringify(made0)} → ${JSON.stringify(made)}`);
    const ev = await events({ jobId: job, type: 'import-progress' });
    check(!ev.some((e) => e.stage === 'separate' && e.state === 'running'), 'the re-import ran a separation');
    check(ev.filter((e) => e.stage === 'separate').every((e) => e.state === 'skipped' || e.state === 'waiting'), 'separate stage not skipped');
    const said = await page.evaluate((t) => window.__said.filter((x) => x.t >= t).map((x) => x.text), t0);
    check(said.some((x) => /Ready to play/.test(x)), `re-import announcements: ${said.join(' | ')}`);
  });

  // ---- 4. repair, the 'skipped' path, regrid (extras for S8) ------------------------------------------
  await step('repair after stageB = skipped; skipped path without stage B; regrid', async () => {
    const r = await page.evaluate(async (id) => {
      const { songs, importer } = window.__session.services;
      const { readJson } = await import('/js/storage/opfs.js');
      const aj = () => readJson(['songs', id, 'analysis', 'a1', 'analysis.json']);
      const out = {};
      await songs.patch(id, { analysis: { stageB: 'skipped' } });
      let t = performance.now();
      const r1 = await importer.repair(id);
      out.repair = { ms: performance.now() - t, stageB: r1.stageB, ran: r1.ran, manifest: (await songs.get(id)).analysis.stageB, file: (await aj()).stageB };
      // Stage B present but not available to this job's worker (the runner's module list without
      // stage-b.js): analysis.json already holds stage B for these stems, so the manifest keeps 'done'.
      const env = window.__SESSION_TEST_ENV__;
      const hide = () => Object.defineProperty(window, '__SESSION_TEST_ENV__', { value: Object.freeze({ ...env, modules: env.modules.filter((m) => m !== 'js/analysis/stage-b.js') }), configurable: true });
      const restore = () => Object.defineProperty(window, '__SESSION_TEST_ENV__', { value: env, configurable: true });
      hide();
      try {
        await songs.patch(id, { analysis: { stageB: 'pending' } });
        const r2 = await importer.repair(id);
        out.kept = { stageB: r2.stageB, manifest: (await songs.get(id)).analysis.stageB, file: (await aj()).stageB };
      } finally {
        restore();
      }
      // A whole import without stage B: the dropped song again, with stage-b.js hidden from the worker.
      const drop = window.__session.store.get('library').find((r) => r.title === 'drop-test');
      await songs.delete(drop.songId);
      await importer.refreshLibrary();
      hide();
      try {
        const t0 = performance.now();
        const card = document.getElementById('import');
        const wav = window.__dropBytes;
        const dt = new DataTransfer();
        dt.items.add(new File([wav], 'drop-test.wav', { type: 'audio/wav' }));
        card.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        await importer.whenIdle();
        const end = window.__ev.find((e) => (e.type === 'import-done' || e.type === 'import-failed') && e.t >= t0);
        const dj = (p) => readJson(['songs', drop.songId, ...p]);
        out.skipped = {
          end: end?.type, stageB: end?.stageB, songId: end?.songId === drop.songId,
          manifest: (await dj(['manifest.json'])).analysis.stageB, file: (await dj(['analysis', 'a1', 'analysis.json'])).stageB,
          status: (await dj(['manifest.json'])).analysis.status,
        };
      } finally {
        restore();
      }
      const r3 = await importer.repair(drop.songId);
      out.again = { stageB: r3.stageB, file: (await readJson(['songs', drop.songId, 'analysis', 'a1', 'analysis.json'])).stageB };
      const n1 = (await aj()).beats.length;
      await songs.patch(id, { user: { tempoScale: 2 } });
      t = performance.now();
      const g2 = await importer.regrid(id);
      out.regrid2 = { ms: performance.now() - t, beats: g2.beats, n1, stageB: g2.stageB, file: (await aj()).beats.length };
      await songs.patch(id, { user: { tempoScale: 1 } });
      const g1 = await importer.regrid(id);
      out.regrid1 = { beats: g1.beats, stageB: g1.stageB, manifest: (await songs.get(id)).analysis };
      const { isAlive } = await import('/js/util/worker-pool.js');
      out.alive = { separation: isAlive('separation'), analysis: isAlive('analysis') };
      out.valid = (await import('/js/contracts/schema.js')).validateAnalysis(await aj());
      return out;
    }, ids.short);
    check(r.repair.stageB === 'done' && r.repair.manifest === 'done' && r.repair.file === 'done' && r.repair.ran.includes('stage-b'), `repair: ${JSON.stringify(r.repair)}`);
    check(r.kept.stageB === 'done' && r.kept.manifest === 'done' && r.kept.file === 'done', `stage B unavailable but already done: ${JSON.stringify(r.kept)}`);
    check(r.skipped.end === 'import-done' && r.skipped.songId && r.skipped.stageB === 'skipped' && r.skipped.manifest === 'skipped' && r.skipped.file === 'skipped',
      `import without stage B: ${JSON.stringify(r.skipped)}`);
    check(r.again.stageB === 'done' && r.again.file === 'done', `repair after skipped: ${JSON.stringify(r.again)}`);
    check(Math.abs(r.regrid2.beats - 2 * r.regrid2.n1) <= 1 && r.regrid2.file === r.regrid2.beats, `regrid ×2: ${JSON.stringify(r.regrid2)}`);
    check(r.regrid1.beats === r.regrid2.n1 && r.regrid1.stageB === 'done' && r.regrid1.manifest.status === 'done', `regrid back: ${JSON.stringify(r.regrid1)}`);
    check(r.valid.length === 0, `analysis after regrid: ${r.valid.slice(0, 3).join('; ')}`);
    check(!r.alive.separation && !r.alive.analysis, `workers alive after repair/regrid: ${JSON.stringify(r.alive)}`);
    metric('repair.ms', Math.round(r.repair.ms), 'ms');
    metric('regrid.ms', Math.round(r.regrid2.ms), 'ms');
    metric('regrid.beats', `${r.regrid2.n1} → ${r.regrid2.beats} → ${r.regrid1.beats}`);
    metric('skipped.importWithoutStageB', `manifest ${r.skipped.manifest} / analysis.json ${r.skipped.file} (status ${r.skipped.status})`);
    metric('skipped.repairAfter', `${r.again.stageB} / ${r.again.file}`);
  });

  // ---- 5. throttle, cancel, resume without the file ---------------------------------------------------
  let basicJob = null;
  await step('basic: transport playing pauses the separation', async () => {
    const tb = await now();
    await page.setInputFiles('#song-file', songFile('basic'));
    basicJob = await jobAfter(tb);
    const seg = await waitEvent((e, a) => e.jobId === a && e.stage === 'separate' && e.phase === 'separate' && e.value >= 1, basicJob, 300000);
    metric('throttle.firstSegment', `${seg.value} of ${seg.max}`);
    const row = await rowInfo(ids.basic);
    check(row?.playDisabled && /Still importing/.test(row.note), `basic row during import: ${JSON.stringify(row)}`);
    const tPlay = await now();
    await setTransport('playing');
    const paused = await waitEvent((e, a) => e.jobId === a.job && e.phase === 'paused' && e.t >= a.t, { job: basicJob, t: tPlay }, 20000);
    metric('throttle.pauseLatencyMs', Math.round(paused.t - tPlay), 'ms');
    const card = await page.evaluate((id) => document.querySelector(`#import-${id} li[data-stage="separate"] [data-field="state"]`)?.textContent, basicJob);
    check(/Paused/.test(card ?? ''), `card while paused: ${card}`);
    await page.waitForTimeout(3000);
    const during = await page.evaluate(([job, t]) => window.__ev.filter((e) => e.jobId === job && e.stage === 'separate' && e.phase === 'separate' && e.t > t).map((e) => e.value), [basicJob, paused.t]);
    check(during.length === 0, `segment progress while playing: ${JSON.stringify(during)}`);
    metric('throttle.segmentEventsIn3sPaused', during.length);
    const lastValue = (await events({ jobId: basicJob, stage: 'separate', phase: 'separate' })).at(-1)?.value ?? 0;
    const tStop = await now();
    await setTransport('stopped');
    const next = await waitEvent((e, a) => e.jobId === a.job && e.phase === 'separate' && e.t > a.t && e.value > a.v, { job: basicJob, t: tStop, v: lastValue }, 30000);
    metric('throttle.resumeLatencyMs', Math.round(next.t - tStop), 'ms');
  });

  await step('basic: cancel during separation, then Resume without the file', async () => {
    const ev = await events({ jobId: basicJob, stage: 'separate', phase: 'separate' });
    const v0 = ev.at(-1)?.value ?? 0;
    await waitEvent((e, a) => e.jobId === a.job && e.phase === 'separate' && e.value > a.v, { job: basicJob, v: v0 }, 30000);
    await page.click(`#import-${basicJob} wa-button[data-action="cancel-import"]`);
    const end = await ended(basicJob, 60000);
    check(end.type === 'import-failed' && end.cancelled === true, `cancel ended with ${JSON.stringify(end)}`);
    const s = await song(ids.basic);
    check(s.manifest?.separation.status === 'cancelled', `separation status after cancel: ${s.manifest?.separation.status}`);
    metric('cancel.segmentsDone', `${s.manifest?.separation.segmentsDone} of ${s.manifest?.separation.segments}`);
    check(s.manifest?.separation.segmentsDone >= 2, `segmentsDone ${s.manifest?.separation.segmentsDone}`);
    const a = await alive();
    check(!a.separation && !a.analysis, `workers alive after cancel: ${JSON.stringify(a)}`);
    await page.waitForFunction((id) => !document.querySelector(`#import-${id}`), basicJob, { timeout: 5000 });
    await page.waitForFunction((id) => {
      const b = document.querySelector(`#library-rows tr[data-song-id="${id}"] wa-button[data-action="resume"]`);
      return b && !b.hidden;
    }, ids.basic, { timeout: 10000 });
    const row = await rowInfo(ids.basic);
    check(row.playDisabled && /cancelled/i.test(row.note), `row after cancel: ${JSON.stringify(row)}`);
    const choosers = fileChoosers;
    const made0 = await page.evaluate(() => ({ ...window.__made }));
    const t0 = await now();
    await page.click(`#library-rows tr[data-song-id="${ids.basic}"] wa-button[data-action="resume"]`);
    const job = await jobAfter(t0, 'resume');
    const done = await ended(job, 600000);
    check(done.type === 'import-done', `resume ended with ${JSON.stringify(done)}`);
    check(fileChoosers === choosers, 'Resume opened a file chooser');
    const sep = done.separation;
    check(sep?.resumed === true && sep.firstSegment > 0 && sep.segmentsRun < sep.segments, `resume did not continue: ${JSON.stringify(sep)}`);
    metric('resume.separation', sep ? `first segment ${sep.firstSegment}, ran ${sep.segmentsRun} of ${sep.segments}` : 'none');
    metric('resume.s', Math.round(done.t - t0) / 1000, 's');
    const ev2 = await events({ jobId: job, type: 'import-progress' });
    check(ev2.some((e) => e.stage === 'hash' && e.state === 'skipped'), 'resume read the file');
    check(ev2.some((e) => e.stage === 'decode' && e.state === 'done' && /From this computer/.test(e.label)), 'resume did not use the saved mix');
    const s2 = await song(ids.basic);
    const want = s2.manifest.frames * 4;
    check(s2.manifestProblems.length === 0 && s2.manifest.separation.status === 'done', `basic manifest after resume: ${s2.manifestProblems.join('; ')} ${s2.manifest.separation.status}`);
    check(Object.keys(s2.stems).length === 6 && Object.values(s2.stems).every((n) => n === want), `basic stems after resume: ${JSON.stringify(s2.stems)}`);
    check(s2.analysisProblems.length === 0 && s2.stageB === 'done', `basic analysis after resume: ${s2.stageB} ${s2.analysisProblems.slice(0, 3).join('; ')}`);
    metric('basic.songBpm', s2.songBpm);
    const made = await page.evaluate(() => ({ ...window.__made }));
    metric('resume.workersCreated', `separation ${made.separation - made0.separation}, analysis ${made.analysis - made0.analysis}`);
    const a2 = await alive();
    check(!a2.separation && !a2.analysis, `workers alive after resume: ${JSON.stringify(a2)}`);
    const row2 = await rowInfo(ids.basic);
    check(!row2.playDisabled && row2.resumeHidden, `basic row after resume: ${JSON.stringify(row2)}`);
  });

  // ---- 6. delete during an import --------------------------------------------------------------------
  await step('waltz: Delete during the import cancels, then removes the folder', async () => {
    const tw = await now();
    await page.setInputFiles('#song-file', songFile('waltz'));
    const job = await jobAfter(tw);
    await waitEvent((e, a) => e.jobId === a && e.stage === 'separate' && e.phase === 'separate' && e.value >= 1, job, 300000);
    // Watch the folder from now on.
    await page.evaluate((id) => {
      window.__gone = null;
      import('/js/storage/opfs.js').then(({ exists }) => {
        const tick = async () => {
          if (!(await exists(['songs', id]))) {
            window.__gone = performance.now();
            return;
          }
          setTimeout(tick, 15);
        };
        tick();
      });
    }, ids.waltz);
    await page.click(`#library-rows tr[data-song-id="${ids.waltz}"] wa-button[data-action="delete"]`);
    await dialogShown(page, 'confirm-dialog');
    const dlg = await page.evaluate(() => document.getElementById('confirm-dialog').label);
    check(/Delete “mix”/.test(dlg), `confirm title: ${dlg}`);
    await choose(page, 'confirm-dialog', 'ok');
    const end = await ended(job, 60000);
    check(end.type === 'import-failed' && end.cancelled === true, `delete: job ended with ${JSON.stringify(end)}`);
    await page.waitForFunction(() => window.__gone !== null, null, { timeout: 30000 });
    const gone = await page.evaluate(() => window.__gone);
    check(end.t <= gone, `folder removed ${Math.round(end.t - gone)} ms before the job was cancelled`);
    metric('delete.cancelToRemovedMs', Math.round(gone - end.t), 'ms');
    await page.waitForFunction((id) => !document.querySelector(`#library-rows tr[data-song-id="${id}"]`), ids.waltz, { timeout: 10000 });
    const lib = await page.evaluate((id) => window.__session.store.get('library').some((r) => r.songId === id), ids.waltz);
    check(!lib, 'the deleted song is still in store.library');
    const a = await alive();
    check(!a.separation && !a.analysis, `workers alive after delete: ${JSON.stringify(a)}`);
  });

  await step('waltz: Resume asks for the file when mix.s16 is gone and checks it', async () => {
    const tw = await now();
    await page.setInputFiles('#song-file', songFile('waltz'));
    const job = await jobAfter(tw);
    await waitEvent((e, a) => e.jobId === a && e.stage === 'separate' && e.phase === 'separate' && e.value >= 1, job, 300000);
    await page.click(`#import-${job} wa-button[data-action="cancel-import"]`);
    const end = await ended(job, 60000);
    check(end.type === 'import-failed' && end.cancelled, `cancel: ${JSON.stringify(end)}`);
    const removed = await page.evaluate(async (id) => (await import('/js/storage/opfs.js')).remove(['songs', id, 'mix.s16']), ids.waltz);
    check(removed === true, 'mix.s16 was not there to remove');
    const resumeBtn = `#library-rows tr[data-song-id="${ids.waltz}"] wa-button[data-action="resume"]`;
    await page.waitForFunction((sel) => document.querySelector(sel)?.hidden === false, resumeBtn, { timeout: 10000 });
    // Wrong file first: refused with aria-invalid, nothing queued.
    let [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 10000 }), page.click(resumeBtn)]);
    const asked = await inputState();
    check(/To finish importing “mix”, choose “mix\.wav” again/.test(asked.help), `helper text while asking: ${asked.help}`);
    await chooser.setFiles(songFile('short'));
    await page.waitForFunction(() => document.getElementById('song-file').getAttribute('aria-invalid') === 'true', null, { timeout: 10000 });
    const wrong = await inputState();
    check(/is a different file/.test(wrong.help) && wrong.jobs === 0, `wrong file: ${JSON.stringify(wrong)}`);
    metric('resumeFile.wrongFile', wrong.help);
    // The right file resumes the song (decoded again, then separated from the start).
    const t1 = await now();
    [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 10000 }), page.click(resumeBtn)]);
    await chooser.setFiles(songFile('waltz'));
    const job2 = await jobAfter(t1, 'resume');
    const done = await ended(job2, 600000);
    check(done.type === 'import-done', `resume with the file: ${JSON.stringify(done)}`);
    const ev = await events({ jobId: job2, type: 'import-progress' });
    check(ev.some((e) => e.stage === 'hash' && e.state === 'done') && ev.some((e) => e.stage === 'decode' && e.state === 'done' && !/From this computer/.test(e.label)), 'the file was not hashed and decoded');
    const s2 = await song(ids.waltz);
    const want = s2.manifest.frames * 4;
    check(s2.mixBytes === want && Object.values(s2.stems).length === 6 && Object.values(s2.stems).every((n) => n === want), `waltz files: mix ${s2.mixBytes}, stems ${JSON.stringify(s2.stems)}`);
    check(s2.manifestProblems.length === 0 && s2.analysisProblems.length === 0 && s2.stageB === 'done', `waltz after resume: ${s2.manifestProblems.join('; ')} ${s2.analysisProblems.slice(0, 2).join('; ')} ${s2.stageB}`);
    metric('resumeFile.s', Math.round(done.t - t1) / 1000, 's');
    metric('resumeFile.fileChoosersOpened', 2);
    const ok = await inputState();
    check(ok.invalid === null && ok.help === helpText, `helper text after the right file: ${JSON.stringify(ok)}`);
  });

  // ---- 7. not audio ------------------------------------------------------------------------------------
  await step('dropped and picked .txt set aria-invalid and the helper text', async () => {
    const jobs0 = (await inputState()).jobs;
    await dropFiles([{ name: 'notes.txt', type: 'text/plain', text: 'not a song' }]);
    const a = await inputState();
    check(a.invalid === 'true', `aria-invalid after a dropped .txt: ${a.invalid}`);
    check(/“notes\.txt” is not an audio file/.test(a.help), `helper text: ${a.help}`);
    check(a.jobs === jobs0, 'a job was created for the .txt');
    metric('txt.help', a.help);
    const t0 = await now();
    await page.setInputFiles('#song-file', songFile('short'));
    const job = await jobAfter(t0);
    await ended(job, 30000);
    const b = await inputState();
    check(b.invalid === null && b.help === helpText, `a valid file did not clear the error: ${JSON.stringify(b)}`);
    await page.setInputFiles('#song-file', { name: 'readme.txt', mimeType: 'text/plain', buffer: Buffer.from('text') });
    const c = await inputState();
    check(c.invalid === 'true' && /“readme\.txt” is not an audio file/.test(c.help), `picked .txt: ${JSON.stringify(c)}`);
    const said = await page.evaluate((t) => window.__said.filter((x) => x.t >= t).map((x) => x.text), t0);
    check(said.some((x) => /readme\.txt/.test(x)), `the error was not announced: ${said.join(' | ')}`);
  });

  await step('an undecodable file fails its job and leaves nothing behind', async () => {
    const t0 = await now();
    await dropFiles([{ name: 'broken.wav', type: 'audio/wav', text: 'RIFF this is not really a wave file' }]);
    const job = await jobAfter(t0);
    const end = await ended(job, 30000);
    check(end.type === 'import-failed' && !end.cancelled && /could not be decoded/.test(end.error ?? ''), `broken file: ${JSON.stringify(end)}`);
    metric('broken.error', end.error);
    const card = await page.evaluate((id) => {
      const a = document.getElementById(`import-${id}`);
      return a && {
        heading: a.querySelector('[data-field="title"]').closest('h3').textContent.replace(/\s+/g, ' ').trim(),
        error: a.querySelector('[data-field="error"]')?.textContent,
        button: a.querySelector('wa-button[data-action="cancel-import"]').textContent.trim(),
        decode: a.querySelector('li[data-stage="decode"]').dataset.state,
      };
    }, job);
    check(card && /^Could not import broken/.test(card.heading) && card.button === 'Dismiss' && /could not be decoded/.test(card.error ?? ''), `failed card: ${JSON.stringify(card)}`);
    const songId = end.songId ?? (await events({ jobId: job })).find((e) => e.songId)?.songId;
    const dir = songId ? await page.evaluate(async (id) => (await import('/js/storage/opfs.js')).exists(['songs', id]), songId) : false;
    check(!dir, 'a song folder was left for the broken file');
    await page.click(`#import-${job} wa-button[data-action="cancel-import"]`);
    await page.waitForFunction((id) => !document.getElementById(`import-${id}`), job, { timeout: 5000 });
    const alert = await page.evaluate(() => [...document.querySelectorAll('#alerts wa-callout[role="alert"]')].map((a) => a.textContent.replace(/\s+/g, ' ').trim()));
    check(alert.some((a) => /broken/.test(a)), `no alert for the failed import: ${JSON.stringify(alert)}`);
  });

  await step('Settings → Clear the stem cache during an import cancels it, then clears every song', async () => {
    const t0 = await now();
    await page.setInputFiles('#song-file', path.join(SONGS, 'drift', 'mix.wav'));
    const job = await jobAfter(t0);
    await waitEvent((e, a) => e.jobId === a && e.stage === 'separate' && e.phase === 'separate' && e.value >= 1, job, 300000);
    await page.click('#open-settings');
    await dialogShown(page, 'settings');
    await toggleDetails(page, '#settings-form wa-details:has(wa-button[data-action="clear-cache"])', true);
    await page.click('#settings-form wa-button[data-action="clear-cache"]');
    await dialogShown(page, 'confirm-dialog');
    await choose(page, 'confirm-dialog', 'ok');
    const end = await ended(job, 60000);
    check(end.type === 'import-failed' && end.cancelled, `clear cache: job ended with ${JSON.stringify(end)}`);
    await page.waitForFunction(() => window.__session.store.get('library').length === 0, null, { timeout: 30000 });
    const left = await page.evaluate(async () => (await import('/js/storage/opfs.js')).list(['songs']));
    check(left.length === 0, `song folders left: ${JSON.stringify(left)}`);
    await page.waitForFunction(() => window.__said.some((x) => /Stem cache cleared/.test(x.text)), null, { timeout: 10000 });
    const rows = await page.evaluate(() => ({ rows: document.querySelectorAll('#library-rows tr').length, empty: !document.getElementById('library-empty').hidden }));
    check(rows.rows === 0 && rows.empty, `library after clearing: ${JSON.stringify(rows)}`);
  });

  await step('final state', async () => {
    const f = await page.evaluate(async () => {
      const { importer } = window.__session.services;
      await importer.whenIdle();
      return { jobs: importer.jobs().length, cards: document.querySelectorAll('#import-jobs > wa-card').length, rows: document.querySelectorAll('#library-rows tr').length, meter: document.getElementById('storage-use-text').textContent };
    });
    check(f.jobs === 0 && f.cards === 0, `jobs left: ${JSON.stringify(f)}`);
    check(f.rows === 0, `rows left: ${f.rows}`);
    metric('final.storage', f.meter);
    const a = await alive();
    check(!a.separation && !a.analysis, `workers alive at the end: ${JSON.stringify(a)}`);
    const errors = await page.evaluate(() => window.__ev.filter((e) => e.type === 'error').map((e) => e.message));
    const unexpected = errors.filter((m) => !/^Could not import “broken”/.test(m));
    check(unexpected.length === 0 && errors.length === 1, `EV.ERROR raised: ${errors.join(' | ')}`);
  });

  return { ok: failures.length === 0, failures, metrics };
};
