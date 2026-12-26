// Unit tests for shared/onnx-rewrite.js (ARCHITECTURE.md §5.4): each step on a small hand-made graph, the refusal of any
// other file, and, with the model mirror (SESSION_MODELS), the two pinned models and a run on the plain runtime.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';

import { MODELS, localModelPath } from '../../js/contracts/models.js';
import { ORT_BUILDS, importOrt } from '../../js/util/ort.js';
import { REWRITE_VERSION, externalize, hideShapes, rewriteLight, splitAttention } from '../../shared/onnx-rewrite.js';

// --- A protobuf writer and reader of their own; the field numbers are those of onnx.proto ---

const varint = (n) => (n > 127 ? [(n % 128) | 128, ...varint(Math.floor(n / 128))] : [n]);
const num = (id, n) => [...varint(id * 8), ...varint(n)];
const bytes = (id, content) => [...varint(id * 8 + 2), ...varint(content.length), ...content];
const msg = (id, ...parts) => bytes(id, parts.flat());
const str = (id, s) => bytes(id, Buffer.from(s));

/** The fields of a message in order: [id, number | bytes]. */
function read(b) {
  const out = [];
  let p = 0;
  const next = () => {
    let n = 0;
    for (let k = 1; ; k *= 128) {
      const byte = b[p++];
      n += (byte & 127) * k;
      if (byte < 128) return n;
    }
  };
  while (p < b.length) {
    const key = next();
    const n = next();
    if (key % 8 === 0) out.push([key >> 3, n]);
    else out.push([key >> 3, b.subarray(p, (p += n))]);
  }
  return out;
}
const all = (b, id) => read(b).filter(([k]) => k === id).map(([, v]) => v);
const text = (b, id) => all(b, id).map((v) => Buffer.from(v).toString());
const graphOf = (model) => all(model, 7)[0];
const nodesOf = (model) => all(graphOf(model), 1).map((n) => ({ op: text(n, 4)[0], name: text(n, 3)[0], in: text(n, 1), out: text(n, 2) }));
/** Initializers by name. */
const tensorsOf = (model) => Object.fromEntries(all(graphOf(model), 5).map((t) => [text(t, 8)[0], t]));
const int64s = (tensor) => [...new BigInt64Array(Uint8Array.from(all(tensor, 9)[0]).buffer)].map(Number);

const FLOAT = 1;
const INT64 = 7;
const raw = (typed) => new Uint8Array(typed.buffer);
const tensor = (name, dims, type, data) => msg(5, dims.flatMap((d) => num(1, d)), num(2, type), str(8, name), bytes(9, raw(data)));
const target = (name, dims) => tensor(name, [dims.length], INT64, BigInt64Array.from(dims, BigInt));
const valueInfo = (id, name, dims) => msg(id, str(1, name), msg(2, msg(1, num(1, FLOAT), msg(2, ...dims.map((d) => msg(1, num(1, d)))))));
const node = (op, name, inputs, output, ...attributes) => msg(1, inputs.flatMap((s) => str(1, s)), str(2, output), str(3, name), str(4, op), ...attributes);
const modelFile = (...graph) => Uint8Array.from([...num(1, 8), ...msg(7, str(2, 'g'), ...graph), ...msg(8, num(2, 17))]);

const BLOCK = '/crosstransformer/layers.0/self_attn/';
const lastAxis = msg(5, str(1, 'axis'), num(3, 2), num(20, 2));
const WEIGHTS = Float32Array.from({ length: 16 * 64 }, (_, i) => Math.sin(i)); // 4,096 bytes: just large enough to move
const BIAS = Float32Array.from({ length: 64 }, (_, i) => i / 64);

/** x [4, 8, 16] → softmax(x · reshape(x)) · (x · w), flattened to rows of 64, plus a bias. `q` is what Softmax reads. */
const attentionModel = ({ softmaxIn = 'scores' } = {}) => modelFile(
  node('Reshape', 'r1', ['x', 'k_shape'], 'k'),
  node('MatMul', 'values', ['x', 'w'], 'v'),
  node('MatMul', `${BLOCK}MatMul_1`, ['x', 'k'], 'scores'),
  node('Softmax', `${BLOCK}Softmax`, [softmaxIn], 'weights', lastAxis),
  node('MatMul', `${BLOCK}MatMul_2`, ['weights', 'v'], 'attended'),
  node('Reshape', 'r2', ['attended', 'flat_shape'], 'flat'),
  node('Add', 'add', ['flat', 'bias'], 'y'),
  target('k_shape', [4, 16, 8]),
  tensor('w', [16, 64], FLOAT, WEIGHTS),
  target('flat_shape', [-1, 64]),
  target('not_a_target', [3, 5]),
  tensor('bias', [64], FLOAT, BIAS),
  valueInfo(11, 'x', [4, 8, 16]),
  valueInfo(12, 'y', [32, 64]),
  valueInfo(13, 'scores', [4, 8, 8]),
);

test('externalize moves weights of 4 KB and more out of the graph; the offsets point into the original file', () => {
  const model = attentionModel();
  const out = externalize(model);
  const before = tensorsOf(model);
  const { w, ...rest } = tensorsOf(out);
  assert.deepEqual(all(w, 9), [], 'no data left in the graph');
  assert.deepEqual([all(w, 1), all(w, 2), all(w, 14)], [[16, 64], [FLOAT], [1]], 'same shape and type, data_location EXTERNAL');
  const place = Object.fromEntries(all(w, 13).map((e) => [text(e, 1)[0], text(e, 2)[0]]));
  assert.deepEqual({ location: place.location, length: place.length }, { location: 'w.bin', length: '4096' });
  assert.deepEqual(model.slice(Number(place.offset), Number(place.offset) + 4096), raw(WEIGHTS));
  for (const [name, t] of Object.entries(rest)) assert.deepEqual(t, before[name], `${name} stays as it is`);
  assert.deepEqual(nodesOf(out), nodesOf(model));
});

test('hideShapes empties input sizes, drops inner shapes and frees the first size of constant Reshape targets', () => {
  const model = attentionModel();
  const { model: out, reshapes, edited } = hideShapes(model);
  assert.deepEqual([reshapes, edited], [2, 1]);
  const t = tensorsOf(out);
  assert.deepEqual(int64s(t.k_shape), [-1, 16, 8]);
  assert.deepEqual(int64s(t.flat_shape), [-1, 64], 'a target with a −1 keeps it');
  assert.deepEqual(int64s(t.not_a_target), [3, 5]);
  assert.deepEqual(t.w, tensorsOf(model).w);
  const shapeOf = (info) => all(all(all(info, 2)[0], 1)[0], 2)[0];
  assert.deepEqual(all(shapeOf(all(graphOf(out), 11)[0]), 1).map((d) => d.length), [0, 0, 0], 'three unknown sizes');
  assert.deepEqual(all(graphOf(out), 12), all(graphOf(model), 12), 'the outputs stay');
  assert.deepEqual(all(graphOf(out), 13), []);
  assert.deepEqual(nodesOf(out), nodesOf(model));
  assert.deepEqual(int64s(tensorsOf(model).k_shape), [4, 16, 8], 'the input is not written to');
});

test('splitAttention runs the heads in two groups and leaves the other nodes alone', () => {
  const { model, blocks } = splitAttention(attentionModel());
  assert.equal(blocks, 1);
  const nodes = nodesOf(model);
  assert.deepEqual(nodes.map((n) => n.op), ['Reshape', 'MatMul', 'Split', 'Split', 'Split', 'MatMul', 'Softmax', 'MatMul', 'MatMul', 'Softmax', 'MatMul', 'Concat', 'Reshape', 'Add']);
  assert.deepEqual(nodes.filter((n) => n.op === 'Split').map((n) => n.in), [['x'], ['k'], ['v']]);
  assert.deepEqual(nodes.at(-3).out, ['attended'], 'the Concat has the name of the output that it replaces');
  assert.throws(() => splitAttention(attentionModel({ softmaxIn: 'k' })), /^Error: unexpected graph: .* is not softmax/);
});

/** A graph with as many Reshape nodes, plain targets and attention blocks as a pinned model has. */
function standIn(reshapes, edited, blocks) {
  const parts = [];
  for (let i = 0; i < reshapes; i++) parts.push(node('Reshape', `r${i}`, ['x', `s${i}`], `o${i}`), target(`s${i}`, i < edited ? [2, 3] : [-1, 3]));
  for (let i = 0; i < blocks; i++) {
    const p = `/crosstransformer/layers.${2 * i}/self_attn/`;
    parts.push(node('MatMul', `${p}MatMul_1`, ['x', 'x'], `${p}s`), node('Softmax', `${p}Softmax`, [`${p}s`], `${p}w`, lastAxis),
      node('MatMul', `${p}MatMul_2`, [`${p}w`, 'x'], `${p}o`));
  }
  return modelFile(...parts, tensor('w', [16, 64], FLOAT, WEIGHTS));
}

test('rewriteLight hands out the input array itself as the external data', () => {
  assert.equal(REWRITE_VERSION, 'r1');
  for (const [model, attention] of /** @type {const} */ ([[standIn(286, 189, 3), true], [standIn(54, 17, 0), false]])) {
    const copy = model.slice();
    const { externalData } = rewriteLight(model, { attention });
    assert.equal(externalData.length, 1);
    assert.equal(externalData[0].path, 'w.bin');
    assert.equal(externalData[0].data, model);
    assert.deepEqual(model, copy, 'and does not change it');
  }
});

test('rewriteLight refuses any other graph', () => {
  const refuses = (model, attention) => assert.throws(() => rewriteLight(model, { attention }), /^Error: unexpected graph/);
  refuses(attentionModel(), true);
  refuses(attentionModel(), false);
  refuses(standIn(286, 189, 3), false);
  refuses(standIn(286, 189, 2), true);
  refuses(standIn(286, 188, 3), true);
  refuses(standIn(285, 189, 3), true);
  refuses(standIn(54, 17, 0), true);
  refuses(standIn(54, 18, 0), false);
  refuses(new Uint8Array(0), false);
  refuses(attentionModel().subarray(0, 500), false);
  refuses(new TextEncoder().encode('<!doctype html><title>404</title>'), true);
});

// --- With the model mirror ---

const mirror = process.env.SESSION_MODELS;
const inMirror = (rel) => (mirror ? path.join(mirror, ...rel.split('/')) : '');
const has = (rel) => fs.existsSync(inMirror(rel));

describe('the pinned models', () => {
  for (const [spec, attention, want] of /** @type {const} */ ([
    [MODELS.htdemucs6s, true, { reshapes: 286, edited: 189 }],
    [MODELS.scnet4, false, { reshapes: 54, edited: 17 }],
  ])) {
    test(spec.file, { skip: !has(localModelPath(spec)) && 'not in SESSION_MODELS' }, (t) => {
      const file = new Uint8Array(fs.readFileSync(inMirror(localModelPath(spec))));
      const lean = externalize(file);
      assert.ok(lean.length < 2e6, `the shape step gets ${lean.length} bytes`);
      const { reshapes, edited } = hideShapes(lean);
      assert.deepEqual({ reshapes, edited }, want);
      const { proto, externalData } = rewriteLight(file, { attention });
      assert.equal(externalData[0].data, file);
      const moved = Object.values(tensorsOf(proto)).filter((x) => all(x, 13).length)
        .map((x) => Object.fromEntries(all(x, 13).map((e) => [text(e, 1)[0], Number(text(e, 2)[0])])));
      assert.ok(moved.every((p) => p.length >= 4096 && p.offset > 0 && p.offset + p.length <= file.length));
      t.diagnostic(`${file.length} bytes: a graph of ${lean.length} bytes, ${moved.length} weights in ${moved.reduce((n, p) => n + p.length, 0)} bytes, light graph ${proto.length} bytes`);
      assert.throws(() => rewriteLight(file, { attention: !attention }), /unexpected graph/);
    });
  }
});

test('the plain runtime runs the light graph like the original one, and asks for no file of another build',
  { skip: !has(ORT_BUILDS.wasm.localPath) && 'ONNX Runtime\'s plain binary is not in SESSION_MODELS' }, async () => {
    /** @type {string[]} */
    const asked = [];
    const hooks = registerHooks({ load(url, context, next) { asked.push(url); return next(url, context); } });
    const { fetch } = globalThis;
    globalThis.fetch = async (url) => {
      asked.push(String(url));
      return new Response(fs.readFileSync(inMirror(ORT_BUILDS.wasm.localPath)));
    };
    try {
      const ort = await importOrt({ build: 'wasm' });
      ort.env.wasm.numThreads = 1; // on more threads Node takes another way to the glue than a page does
      ort.env.logLevel = 'error';
      const model = attentionModel();
      const { model: proto } = splitAttention(hideShapes(externalize(model)).model);
      const x = Float32Array.from({ length: 4 * 8 * 16 }, (_, i) => Math.cos(i * 0.7));
      const run = async (graph, options) => {
        const session = await ort.InferenceSession.create(graph, { executionProviders: ['wasm'], graphOptimizationLevel: 'all', logSeverityLevel: 3, ...options });
        const { y } = await session.run({ x: new ort.Tensor('float32', x, [4, 8, 16]) });
        return { dims: [...y.dims], data: Float32Array.from(y.data) };
      };
      const today = await run(model, {});
      const light = await run(proto, { externalData: [{ path: 'w.bin', data: model }], executionMode: 'parallel', interOpNumThreads: 1 });
      assert.deepEqual(today.dims, [32, 64]);
      assert.deepEqual(light.dims, today.dims);
      const worst = Math.max(...light.data.map((v, i) => Math.abs(v - today.data[i])));
      assert.ok(worst < 1e-6, `largest difference ${worst}`);
      assert.ok(today.data.some((v) => Math.abs(v) > 0.1), 'and it is no silence');
    } finally {
      globalThis.fetch = fetch;
      hooks.deregister();
    }
    const files = asked.filter((u) => /onnxruntime/.test(u)).map((u) => u.split('/').pop());
    assert.deepEqual(files.sort(), ['ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm', 'ort.wasm.min.mjs']);
    assert.ok(!asked.some((u) => /asyncify|jspi|jsep/.test(u)), asked.join('\n'));
  });
