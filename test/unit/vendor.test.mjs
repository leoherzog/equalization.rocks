// Unit tests for the vendored files (ARCHITECTURE.md §1, §7.9).
// Offline: checks the files under vendor/ against vendor/VENDOR.md and the architecture's pins,
// imports the vendored ES modules in Node, and exercises tools/patch-stretch.py.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { StretchBank } from '../../js/engine/stretch-bank.js';
import { MODEL } from '../../separation-model.js';
import { ORT_BUILDS as MIXER_ORT } from '../../separation-runtime.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const VENDOR = join(ROOT, 'vendor');
const VENDOR_MD = join(VENDOR, 'VENDOR.md');
const PATCH_SCRIPT = join(ROOT, 'tools', 'patch-stretch.py');
const MAX_TOTAL_BYTES = 30_000_000;
/** Cloudflare's limit for one static asset: the site cannot serve a larger file. */
const MAX_FILE_BYTES = 25 * 2 ** 20;
const ORT_WASM = JSON.parse(readFileSync(join(ROOT, 'js/contracts/ort-wasm.json'), 'utf8'));
const MODELS = JSON.parse(readFileSync(join(ROOT, 'js/contracts/models.json'), 'utf8'));

const STRETCH = 'signalsmith-stretch/1.3.2/SignalsmithStretch.mjs';
const FFT = 'fft.js/4.0.4/fft.mjs';
const STRETCH_UPSTREAM_SHA256 = '97530b11d5bc01015af4cde40d6aa55ff10c40aa1294ca4c8c5762027d517a46';

/** Shipped SHA-256 pins: ARCHITECTURE.md §7.9 [RT], and the plain build of ONNX Runtime. */
const PINS = {
  [STRETCH]: 'db2a2576ab611569ac1edb9285b40dd28ccbe27185d3ac70bbfa01b95432da8f',
  [FFT]: '8d2fd1f37385f571fbc8ea7cf43f967fc9f4349ef466f7ab5ca88b3b6a32536d',
  'onnxruntime-web/1.31.1/ort.wasm.min.mjs': 'c21d9c326d453a4a61398270c804d5979e118540597cb0c07f7b3d64e6098234',
  'onnxruntime-web/1.31.1/ort-wasm-simd-threaded.mjs': '30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3',
};

/** The vendored set of ARCHITECTURE.md §1 (paths relative to vendor/). */
const LAYOUT = [
  'onnxruntime-web/1.31.1/ort.webgpu.min.mjs',
  'onnxruntime-web/1.31.1/ort-wasm-simd-threaded.asyncify.mjs',
  'onnxruntime-web/1.31.1/ort.wasm.min.mjs',
  'onnxruntime-web/1.31.1/ort-wasm-simd-threaded.mjs',
  'onnxruntime-web/1.31.1/LICENSE',
  STRETCH,
  'signalsmith-stretch/1.3.2/LICENSE',
  FFT,
  'fft.js/4.0.4/LICENSE',
];

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const vendorMd = () => readFileSync(VENDOR_MD, 'utf8');

/** Rows of VENDOR.md's vendored-files table: [{path, upstream, shipped}]. */
function listedFiles(md) {
  const lines = md.split('\n');
  const hi = lines.findIndex((l) => l.startsWith('|') && l.includes('Shipped SHA-256') && l.includes('File'));
  assert.ok(hi >= 0, 'vendored-files table header not found in VENDOR.md');
  const cols = lines[hi].split('|').map((c) => c.trim());
  const fileCol = cols.findIndex((c) => c.startsWith('File'));
  const upCol = cols.indexOf('Upstream SHA-256');
  const shipCol = cols.indexOf('Shipped SHA-256');
  const unquote = (c) => c.replace(/^`|`$/g, '');
  const rows = [];
  for (let i = hi + 2; i < lines.length && lines[i].startsWith('|'); i++) {
    const cells = lines[i].split('|').map((c) => c.trim());
    rows.push({ path: unquote(cells[fileCol]), upstream: unquote(cells[upCol]), shipped: unquote(cells[shipCol]) });
  }
  return rows;
}

function walk(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else out.push(relative(VENDOR, p).split(sep).join('/'));
  }
  return out;
}

const hasPython = spawnSync('python3', ['-I', '-c', 'import sys; sys.exit(0)']).status === 0;

const TMP = mkdtempSync(join(tmpdir(), 'session-vendor-test-'));
after(() => rmSync(TMP, { recursive: true, force: true }));

/** Runs a Python snippet with tools/patch-stretch.py loaded as module `m`; returns its JSON output. */
function withPatchModule(code, ...args) {
  const prelude = [
    'import importlib.util, json, sys',
    "spec = importlib.util.spec_from_file_location('patch_stretch', sys.argv[1])",
    'm = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(m)',
  ].join('\n');
  const r = spawnSync('python3', ['-I', '-B', '-c', `${prelude}\n${code}`, PATCH_SCRIPT, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, `python failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

let upstreamPath = null;
/**
 * Undoes the seven hunks on the vendored file (with patch-stretch.py's own HUNKS) and writes the
 * result to TMP. The result must be the npm file exactly (checked by the caller).
 * @returns {{path: string, counts: number[], hunks: number, input: string, output: string}}
 */
function reconstructUpstream() {
  const path = join(TMP, 'SignalsmithStretch.upstream.mjs');
  const info = withPatchModule([
    's = open(sys.argv[2], encoding="utf-8", newline="").read()',
    'counts = []',
    'for name, old, new in reversed(m.HUNKS):',
    '    counts.append(s.count(new))',
    '    s = s.replace(new, old)',
    'open(sys.argv[3], "w", encoding="utf-8", newline="").write(s)',
    'print(json.dumps({"hunks": len(m.HUNKS), "counts": counts, "input": m.INPUT_SHA256, "output": m.OUTPUT_SHA256}))',
  ].join('\n'), join(VENDOR, STRETCH), path);
  upstreamPath = path;
  return { path, ...info };
}

/** The vendored file without one hunk (1-based) that no later hunk builds on, written to TMP. */
function withoutHunk(n) {
  const path = join(TMP, `SignalsmithStretch.without-${n}.mjs`);
  withPatchModule([
    's = open(sys.argv[2], encoding="utf-8", newline="").read()',
    '_, old, new = m.HUNKS[int(sys.argv[4]) - 1]',
    'assert s.count(new) == 1',
    'open(sys.argv[3], "w", encoding="utf-8", newline="").write(s.replace(new, old))',
    'print("null")',
  ].join('\n'), join(VENDOR, STRETCH), path, String(n));
  return path;
}

/**
 * Child-process script: a fake AudioWorkletGlobalScope (sampleRate, currentTime,
 * AudioWorkletProcessor with a real MessagePort, registerProcessor) imports a Signalsmith file,
 * instantiates its processor and drives the method handler and process() synchronously.
 */
const WORKLET_SIM = `
import { receiveMessageOnPort } from 'node:worker_threads';
const sr = 44100;
globalThis.sampleRate = sr;
globalThis.currentTime = 0;
let Proc = null;
globalThis.AudioWorkletProcessor = class {
  constructor() { const ch = new MessageChannel(); this.port = ch.port1; this.peer = ch.port2; }
};
globalThis.registerProcessor = (name, cls) => { if (name === 'signalsmith-stretch') Proc = cls; };
await import(process.argv.at(-1));
const p = new Proc({ numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
for (let i = 0; i < 5000 && !p.wasmReady; i++) await new Promise((r) => setTimeout(r, 1));
const drain = () => { const out = []; for (let m; (m = receiveMessageOnPort(p.peer));) out.push(m.message); return out; };
drain();
let seq = 0;
const call = (method, ...args) => {
  const id = 'c' + seq++;
  try { p.port.onmessage({ data: [id, method, ...args] }); } catch (e) { return { threw: e.name + ': ' + e.message }; }
  const reply = drain().find((m) => m[0] === id);
  return reply ? { value: reply[1] } : { noReply: true };
};
const res = { ready: p.wasmReady };
// Upstream quirk (no hunk): while the current segment is inactive, process() reads inputList[0].length,
// so a node made with numberOfInputs: 0 throws on its first quantum; with one (unconnected) input it runs.
const quantum = (inputs) => {
  try { p.process(inputs, [[new Float32Array(128), new Float32Array(128)]], {}); return null; } catch (e) { return e.name; }
};
res.inactive = { noInputs: quantum([]), oneEmptyInput: quantum([[]]) };
// Hunks 1-2: two future segments queued at t = 0 are both kept.
call('schedule', { active: true, output: 0.5, input: 0, rate: 1 });
call('schedule', { active: true, output: 2.0, input: 1.5, rate: 1.25 });
res.timeMap = p.timeMap.map((s) => s.output);
// Hunk 4: every read window, including those spanning two addBuffers chunks, equals the concatenated source.
call('dropBuffers');
p.timeMap.length = 1;
const n = sr;
const A = Float32Array.from({ length: n }, (_, i) => i / n);
const B = Float32Array.from({ length: n }, (_, i) => 2 + i / n);
const AB = new Float32Array(2 * n); AB.set(A); AB.set(B, n);
call('addBuffers', [A, A]);
call('addBuffers', [B, B]);
call('schedule', { active: true, output: 0, input: 0.95, rate: 1 });
const outBufs = [[new Float32Array(128), new Float32Array(128)]];
// The quanta above ran at currentTime 0; a real context never goes back in time, so restart hunk 5's clock.
delete p.sessionNextFrame;
res.window = { checked: 0, spanning: 0, worst: 0, err: null };
try {
  for (let q = 0; q < 40; q++) {
    globalThis.currentTime = (q * 128) / sr;
    p.process([], outBufs, {});
    const seg = p.timeMap[0];
    const end = Math.round((seg.input + (globalThis.currentTime + p.outputLatencySeconds - seg.output) * seg.rate + p.inputLatencySeconds) * sr);
    const mem = p.wasmModule.exports ? p.wasmModule.exports.memory.buffer : p.wasmModule.HEAP8.buffer;
    const win = new Float32Array(mem, p.buffersIn[0], p.bufferLength);
    const exp = AB.subarray(end - p.bufferLength, end);
    for (let i = 0; i < p.bufferLength; i++) res.window.worst = Math.max(res.window.worst, Math.abs(win[i] - exp[i]));
    res.window.checked++;
    if (end - p.bufferLength < n && end > n) res.window.spanning++;
  }
} catch (e) { res.window.err = e.name + ': ' + e.message; }
// Hunk 5: a stale currentTime (quantum 50 repeats quantum 49's value, as Chromium's scope does while the
// main thread holds the graph lock) must not move the read window.
res.stale = { checked: 0, worst: 0, err: null };
try {
  for (let q = 40; q < 60; q++) {
    const truth = (q * 128) / sr;
    globalThis.currentTime = q === 50 ? ((q - 1) * 128) / sr : truth;
    p.process([], outBufs, {});
    const seg = p.timeMap[0];
    const end = Math.round((seg.input + (truth + p.outputLatencySeconds - seg.output) * seg.rate + p.inputLatencySeconds) * sr);
    const mem = p.wasmModule.exports ? p.wasmModule.exports.memory.buffer : p.wasmModule.HEAP8.buffer;
    const win = new Float32Array(mem, p.buffersIn[0], p.bufferLength);
    const exp = AB.subarray(end - p.bufferLength, end);
    for (let i = 0; i < p.bufferLength; i++) res.stale.worst = Math.max(res.stale.worst, Math.abs(win[i] - exp[i]));
    res.stale.checked++;
  }
} catch (e) { res.stale.err = e.name + ': ' + e.message; }
// Hunk 7: int16 chunks read back as int16 × 2/32767, zero-padded before the song and across a chunk boundary.
call('dropBuffers');
const I = Int16Array.from({ length: 2 * n }, (_, i) => ((i * 7919) % 65536) - 32768);
const F = Float32Array.from(I, (v) => v * (2 / 32767));
call('addBuffers', [I.subarray(0, n), I.subarray(0, n)]);
call('addBuffers', [I.subarray(n), I.subarray(n)]);
res.int16 = { checked: 0, padded: 0, spanning: 0, worst: 0, err: null };
try {
  for (let q = 60; q < 120; q++) {
    globalThis.currentTime = (q * 128) / sr;
    if (q === 60 || q === 90) call('schedule', { active: true, output: globalThis.currentTime, input: q === 60 ? -0.1 : 0.95, rate: 1 });
    p.process([], outBufs, {});
    const seg = p.timeMap[0];
    const end = Math.round((seg.input + (globalThis.currentTime + p.outputLatencySeconds - seg.output) * seg.rate + p.inputLatencySeconds) * sr);
    const mem = p.wasmModule.exports ? p.wasmModule.exports.memory.buffer : p.wasmModule.HEAP8.buffer;
    const win = new Float32Array(mem, p.buffersIn[0], p.bufferLength);
    const from = end - p.bufferLength;
    for (let i = 0; i < p.bufferLength; i++) res.int16.worst = Math.max(res.int16.worst, Math.abs(win[i] - (F[from + i] ?? 0)));
    res.int16.checked++;
    if (from < 0) res.int16.padded++;
    if (from < n && end > n) res.int16.spanning++;
  }
} catch (e) { res.int16.err = e.name + ': ' + e.message; }
// Hunk 3: dropBuffers() on SharedArrayBuffer-backed chunks replies and clears the buffers.
call('dropBuffers');
call('addBuffers', [0, 1].map(() => new Float32Array(new SharedArrayBuffer(4 * 4410))));
res.sabDrop = call('dropBuffers');
res.afterDrop = { start: p.audioBuffersStart, end: p.audioBuffersEnd, chunks: p.audioBuffers.length };
// Hunk 6: a page without cross-origin isolation has no SharedArrayBuffer; dropBuffers() replies all the same.
delete globalThis.SharedArrayBuffer;
call('addBuffers', [new Float32Array(4410), new Float32Array(4410)]);
res.noSabDrop = call('dropBuffers');
process.stdout.write(JSON.stringify(res));
process.exit(0);
`;

function simulateWorklet(file) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', WORKLET_SIM, pathToFileURL(file).href],
    { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, `worklet simulation failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

test('VENDOR.md has the three tables, the LinkSeg CC-BY attribution and the ported-code sources', () => {
  const md = vendorMd();
  for (const h of ['## 1. Vendored files', '## 2. Runtime-fetched models', '## 3. Ported code']) {
    assert.ok(md.includes(h), `missing section "${h}"`);
  }
  for (const s of ['CC BY 4.0', 'Buisson', 'McFee', 'Essid', 'ISMIR 2024', 'https://creativecommons.org/licenses/by/4.0/',
    'elicwhite/linkseg-7c-onnx']) {
    assert.ok(md.includes(s), `LinkSeg attribution lacks "${s}"`);
  }
  for (const s of ['LinkSeg-web', '694d273', 'packages/cqt', 'packages/ai', 'beat-this-infer', 'd8bc726', 'torchaudio',
    'InfiniteJukeboxAlgorithm', 'ideas only, no code', 'match-vamp', 'GPL-2.0', 'parameters only, no code']) {
    assert.ok(md.includes(s), `ported-code table lacks "${s}"`);
  }
  const notices = md.slice(md.indexOf('### Licence notices of the ported code')).replace(/\n> ?/g, ' ');
  for (const s of ['Copyright (c) 2026 LinkSeg-web contributors', 'Copyright (c) 2020-2026 Vladlen Popelenkov',
    'Copyright (c) 2024 Institute of Computational Perception, JKU Linz, Austria', 'Copyright (c) 2026 Paul (openmirlab)',
    'Permission is hereby granted, free of charge', 'The above copyright notice and this permission notice shall be included',
    'Copyright (c) 2012-2014 Department of Computational Perception', 'Redistributions in binary form must reproduce',
    'Copyright (c) 2017 Facebook Inc. (Soumith Chintala)']) {
    assert.ok(notices.includes(s), `licence notices lack "${s}"`);
  }
  assert.ok(md.includes('ringbuf.js'), 'VENDOR.md should say ringbuf.js is not vendored (D5)');
});

test('VENDOR.md says what the host\'s Mixer loads from vendor/ and which model it downloads', () => {
  const md = vendorMd();
  const start = md.indexOf('## Used by the host\'s Mixer');
  assert.ok(start >= 0, 'missing section "Used by the host\'s Mixer"');
  const section = md.slice(start, md.indexOf('\n## ', start + 1));
  for (const s of ['separation-runtime.js', 'js/dsp/fft.js', 'separation-model.js',
    'vendor/onnxruntime-web/1.31.1/ort.webgpu.min.mjs', 'vendor/onnxruntime-web/1.31.1/ort.wasm.min.mjs', 'vendor/fft.js/4.0.4/fft.mjs', 'htdemucs_6s_core.onnx',
    '3f1faadee943cabdd749506f5e120278553889e0b4154df372a23b3f3f4fe592']) {
    assert.ok(section.includes(s), `"Used by the host's Mixer" lacks "${s}"`);
  }
});

test('the Mixer\'s ONNX Runtime and model pins match ort-wasm.json and models.json', () => {
  const pinned = ({ urls, sha256: hex }, entry) => ({
    entry: pathToFileURL(join(VENDOR, 'onnxruntime-web', ORT_WASM.version, entry)).href, urls, integrity: `sha256-${Buffer.from(hex, 'hex').toString('base64')}`,
  });
  assert.deepEqual({ ...MIXER_ORT }, { webgpu: pinned(ORT_WASM, 'ort.webgpu.min.mjs'), wasm: pinned(ORT_WASM.builds.wasm, 'ort.wasm.min.mjs') });
  const { repo, rev, file, bytes, sha256 } = MODELS.htdemucs6s;
  assert.deepEqual({ ...MODEL }, { repo, rev, file, bytes, sha256 });
});

test('VENDOR.md lists exactly the §1 vendored set', () => {
  const listed = listedFiles(vendorMd()).map((r) => r.path);
  assert.deepEqual([...listed].sort(), [...LAYOUT].sort());
});

test('every file listed in VENDOR.md exists with the listed SHA-256', (t) => {
  for (const { path, shipped } of listedFiles(vendorMd())) {
    assert.match(shipped, /^[0-9a-f]{64}$/, `${path}: listed shipped SHA-256 is not 64 hex chars`);
    const abs = join(VENDOR, path);
    assert.ok(existsSync(abs), `missing vendor/${path}`);
    assert.equal(sha256(readFileSync(abs)), shipped, `vendor/${path}`);
    t.diagnostic(`${path} ${shipped.slice(0, 8)}… ok`);
  }
});

test('vendor/ holds nothing unlisted and totals < 30 MB', (t) => {
  const listed = new Set(listedFiles(vendorMd()).map((r) => r.path));
  // .DS_Store is Finder metadata that macOS may drop into any folder; it is never part of the set.
  const present = walk(VENDOR).filter((p) => p !== 'VENDOR.md' && !p.endsWith('/.DS_Store') && p !== '.DS_Store');
  const unlisted = present.filter((p) => !listed.has(p));
  assert.deepEqual(unlisted, [], 'unlisted files under vendor/');
  const total = walk(VENDOR).reduce((n, p) => n + statSync(join(VENDOR, p)).size, 0);
  t.diagnostic(`vendor/ total ${total} bytes (${(total / 1e6).toFixed(2)} MB) in ${present.length + 1} files`);
  assert.ok(total < MAX_TOTAL_BYTES, `vendor/ totals ${total} bytes`);
});

test('pinned SHA-256s of the patched Signalsmith file and fft.mjs and of ORT\'s plain build; a PATCH(session) marker per hunk', () => {
  const rows = new Map(listedFiles(vendorMd()).map((r) => [r.path, r]));
  for (const [path, pin] of Object.entries(PINS)) {
    assert.equal(sha256(readFileSync(join(VENDOR, path))), pin, `vendor/${path}`);
    assert.equal(rows.get(path)?.shipped, pin, `VENDOR.md shipped hash of ${path}`);
  }
  assert.equal(rows.get(STRETCH).upstream, STRETCH_UPSTREAM_SHA256, 'VENDOR.md upstream hash of SignalsmithStretch.mjs');
  const src = readFileSync(join(VENDOR, STRETCH), 'utf8');
  assert.equal(src.split('PATCH(session)').length - 1, 7);
});

test('each ORT entry loads its vendored glue, which runs the binary pinned in ort-wasm.json; no binary is vendored', () => {
  const dir = join(VENDOR, 'onnxruntime-web/1.31.1');
  assert.ok(readFileSync(join(dir, 'ort.webgpu.min.mjs'), 'utf8').includes('ort-wasm-simd-threaded.asyncify.mjs'));
  assert.ok(readFileSync(join(dir, 'ort-wasm-simd-threaded.asyncify.mjs'), 'utf8').includes(`"${ORT_WASM.file}"`));
  assert.equal(`${ORT_WASM.package}@${ORT_WASM.version}`, 'onnxruntime-web@1.31.1');
  assert.ok(!existsSync(join(dir, ORT_WASM.file)), `vendor/onnxruntime-web/1.31.1/${ORT_WASM.file} must not ship (over 25 MiB)`);
  assert.ok(ORT_WASM.bytes > MAX_FILE_BYTES, 'the binary would fit under the limit: vendoring it again is an option');
  // The plain build names no file of another build, so no engine loads one by accident.
  const { file } = ORT_WASM.builds.wasm;
  assert.equal(file, 'ort-wasm-simd-threaded.wasm');
  assert.ok(!existsSync(join(dir, file)), `vendor/onnxruntime-web/1.31.1/${file} must not ship`);
  for (const [name, loads] of [['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs'], ['ort-wasm-simd-threaded.mjs', file]]) {
    const src = readFileSync(join(dir, name), 'utf8');
    assert.ok(src.includes(`"${loads}"`), `${name} does not load ${loads}`);
    assert.doesNotMatch(src, /ort-wasm-simd-threaded\.(asyncify|jspi|jsep)/, name);
  }
});

test('every vendored file is under the 25 MiB limit per static asset', () => {
  const big = walk(VENDOR).filter((p) => statSync(join(VENDOR, p)).size > MAX_FILE_BYTES);
  assert.deepEqual(big, []);
});

test('fft.mjs imports in Node; a 2048-point real FFT of 1 kHz at 44.1 kHz peaks at bin 46 ± 1', async (t) => {
  const { default: FFTClass } = await import(pathToFileURL(join(VENDOR, FFT)).href);
  assert.equal(typeof FFTClass, 'function');
  const n = 2048;
  const sr = 44100;
  const f = new FFTClass(n);
  const input = new Float64Array(n);
  for (let i = 0; i < n; i++) input[i] = Math.sin((2 * Math.PI * 1000 * i) / sr);
  const out = f.createComplexArray();
  f.realTransform(out, input);
  f.completeSpectrum(out);
  let peak = 0;
  let peakMag = -1;
  for (let k = 0; k <= n / 2; k++) {
    const mag = Math.hypot(out[2 * k], out[2 * k + 1]);
    if (mag > peakMag) { peakMag = mag; peak = k; }
  }
  t.diagnostic(`peak bin ${peak} (expected 1000·2048/44100 = ${(1000 * n / sr).toFixed(2)}), |X| = ${peakMag.toFixed(1)}`);
  assert.ok(Math.abs(peak - 46) <= 1, `peak bin ${peak}`);
  // The round trip through inverseTransform restores the signal.
  const back = f.createComplexArray();
  f.inverseTransform(back, out);
  let err = 0;
  for (let i = 0; i < n; i++) err = Math.max(err, Math.abs(back[2 * i] - input[i]));
  assert.ok(err < 1e-9, `inverse error ${err}`);
});

test('the URL of the stretcher changes with the file, so no browser plays int16 stems with a cached older one', async () => {
  /** @type {URL[]} */
  const asked = [];
  const context = { sampleRate: 44100, audioWorklet: { addModule: async (url) => { asked.push(new URL(url)); } } };
  await StretchBank.create(/** @type {any} */ (context));
  assert.equal(asked.length, 1);
  assert.equal(fileURLToPath(asked[0]), join(VENDOR, STRETCH));
  assert.equal(asked[0].search, `?${sha256(readFileSync(join(VENDOR, STRETCH))).slice(0, 8)}`);
});

test('the patched SignalsmithStretch.mjs imports in Node without touching globals', async () => {
  const before = new Set(Object.getOwnPropertyNames(globalThis));
  const mod = await import(pathToFileURL(join(VENDOR, STRETCH)).href);
  assert.equal(typeof mod.default, 'function', 'default export is the node factory');
  const added = Object.getOwnPropertyNames(globalThis).filter((k) => !before.has(k));
  assert.deepEqual(added, []);
});

test('VENDOR.md model table matches js/contracts/models.json', () => {
  const models = JSON.parse(readFileSync(join(ROOT, 'js/contracts/models.json'), 'utf8'));
  const md = vendorMd();
  const section = md.slice(md.indexOf('## 2. Runtime-fetched models'), md.indexOf('## 3. Ported code'));
  const ids = Object.keys(models);
  assert.equal(ids.length, 7);
  for (const id of ids) {
    const m = models[id];
    const row = section.split('\n').find((l) => l.startsWith(`| \`${id}\` |`));
    assert.ok(row, `no VENDOR.md model row for ${id}`);
    for (const v of [m.repo, m.rev, m.file, String(m.bytes), m.sha256]) assert.ok(row.includes(v), `${id}: row lacks ${v}`);
  }
  const rows = section.split('\n').filter((l) => l.startsWith(`| \`${ORT_WASM.package}\` |`));
  const pins = [ORT_WASM, ...Object.values(ORT_WASM.builds)];
  assert.equal(rows.length, pins.length, 'one VENDOR.md row per WebAssembly binary of ORT');
  for (const [i, { file, bytes, sha256: hex, urls }] of pins.entries()) {
    const integrity = `sha256-${Buffer.from(hex, 'hex').toString('base64')}`;
    for (const v of [ORT_WASM.version, `dist/${file}\``, String(bytes), hex, integrity]) assert.ok(rows[i].includes(v), `ORT binary row ${i} lacks ${v}`);
    for (const u of urls) assert.ok(section.includes(u), `VENDOR.md lacks ${u}`);
  }
});

test('patch-stretch.py: exact seven hunks, input and output SHA-256 asserted, each hunk must match once', { skip: !hasPython && 'python3 not available' }, (t) => {
  const dir = mkdtempSync(join(TMP, 'patch-'));
  const patched = join(VENDOR, STRETCH);
  // Undo the seven hunks on the vendored file: this must give back the npm file exactly.
  const rev = reconstructUpstream();
  const upstream = rev.path;
  assert.equal(rev.hunks, 7);
  assert.deepEqual(rev.counts, [1, 1, 1, 1, 1, 1, 1]);
  assert.equal(rev.input, STRETCH_UPSTREAM_SHA256);
  assert.equal(rev.output, PINS[STRETCH]);
  assert.equal(sha256(readFileSync(upstream)), STRETCH_UPSTREAM_SHA256, 'reverse-applied file = npm SignalsmithStretch.mjs 1.3.2');

  // The CLI reproduces the vendored file from the upstream one.
  const out = join(dir, 'out.mjs');
  const ok = spawnSync('python3', ['-I', PATCH_SCRIPT, upstream, out], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(readFileSync(out).equals(readFileSync(patched)), 'CLI output equals the vendored file');

  // A different input is refused before anything is written.
  const bad = join(dir, 'bad.mjs');
  writeFileSync(bad, Buffer.concat([readFileSync(upstream), Buffer.from('\n')]));
  const badOut = join(dir, 'bad-out.mjs');
  const refused = spawnSync('python3', ['-I', PATCH_SCRIPT, bad, badOut], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /input SHA-256 mismatch/);
  assert.ok(!existsSync(badOut), 'no output on failure');

  // Each hunk's old text must occur exactly once in the text that the hunks before it leave: doubled and missing
  // hunks raise PatchError.
  const errs = withPatchModule([
    's = open(sys.argv[2], encoding="utf-8", newline="").read()',
    'res, hunks = [], m.HUNKS',
    'for i, (name, old, new) in enumerate(hunks):',
    '    m.HUNKS = hunks[i:]',
    '    for variant in (s + old, s.replace(old, "")):',
    '        try:',
    '            m.apply_hunks(variant)',
    '            res.append(None)',
    '        except m.PatchError as e:',
    '            res.append(str(e))',
    '    s = s.replace(old, new)',
    'print(json.dumps(res))',
  ].join('\n'), upstream);
  assert.equal(errs.length, 14);
  errs.forEach((e, i) => {
    assert.ok(e, `hunk ${(i >> 1) + 1} ${i % 2 ? 'missing' : 'doubled'} was not refused`);
    assert.match(e, new RegExp(`^hunk ${(i >> 1) + 1} .* matched ${i % 2 ? 0 : 2} times`));
  });
  t.diagnostic('reverse-applied input = 97530b11…, CLI output = db2a2576…, wrong input refused, 14/14 bad hunk counts refused');
});

test('the seven hunks work in a simulated AudioWorkletGlobalScope, and each check fails without its hunk', (t) => {
  const patched = simulateWorklet(join(VENDOR, STRETCH));
  t.diagnostic(`patched: ${JSON.stringify(patched)}`);
  assert.equal(patched.ready, true, 'WASM module initialised');
  assert.deepEqual(patched.timeMap, [0, 0.5, 2], 'hunks 1-2: both queued segments kept');
  assert.equal(patched.window.err, null, 'hunk 4: no exception in process()');
  assert.equal(patched.window.checked, 40);
  assert.ok(patched.window.spanning >= 10, `hunk 4: ${patched.window.spanning} windows span the chunk boundary`);
  assert.equal(patched.window.worst, 0, 'hunk 4: read windows equal the concatenated chunks');
  assert.deepEqual(patched.stale, { checked: 20, worst: 0, err: null }, 'hunk 5: a stale currentTime does not move the read window');
  assert.deepEqual(patched.sabDrop, { value: { start: 0, end: 0 } }, 'hunk 3: dropBuffers() replies for SAB chunks');
  assert.deepEqual(patched.afterDrop, { start: 0, end: 0, chunks: 0 });
  assert.deepEqual(patched.noSabDrop, { value: { start: 0, end: 0 } }, 'hunk 6: dropBuffers() replies without SharedArrayBuffer');
  assert.deepEqual([patched.int16.checked, patched.int16.worst, patched.int16.err], [60, 0, null], 'hunk 7: int16 chunks read as float32');
  assert.ok(patched.int16.padded >= 10 && patched.int16.spanning >= 10, `hunk 7: ${JSON.stringify(patched.int16)}`);
  // Documented quirk for the engine: create nodes with numberOfInputs: 1 (the library default), never 0.
  assert.deepEqual(patched.inactive, { noInputs: 'TypeError', oneEmptyInput: null });

  if (!hasPython) {
    t.diagnostic('python3 not available: upstream comparison skipped');
    return;
  }
  const upstreamFile = upstreamPath ?? reconstructUpstream().path;
  assert.equal(sha256(readFileSync(upstreamFile)), STRETCH_UPSTREAM_SHA256, 'reconstructed npm file');
  const upstream = simulateWorklet(upstreamFile);
  t.diagnostic(`upstream: ${JSON.stringify(upstream)}`);
  assert.notDeepEqual(upstream.timeMap, [0, 0.5, 2], 'upstream keeps only one pending segment');
  assert.ok(upstream.window.err || upstream.window.worst > 0.5, 'upstream read loop is wrong across chunks');
  assert.ok(upstream.stale.err || upstream.stale.worst > 1e-3, `upstream reads one quantum early on a stale currentTime (${JSON.stringify(upstream.stale)})`);
  assert.ok(!('value' in upstream.sabDrop), 'upstream dropBuffers() does not reply for SAB chunks');
  // Hunks 6 and 7 mend what upstream does not have (the test of hunk 3) or does not claim (int16 chunks).
  assert.match(simulateWorklet(withoutHunk(6)).noSabDrop.threw, /^ReferenceError: SharedArrayBuffer/);
  assert.ok(simulateWorklet(withoutHunk(7)).int16.worst > 1000, 'without hunk 7 int16 chunks keep their integer values');
});
