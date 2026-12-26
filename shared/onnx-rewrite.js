// Rewrites a pinned separation model in memory, so that it runs on the processor in a small WebAssembly heap
// (ARCHITECTURE.md §5.4).
//
// ONNX Runtime gives the buffer of a dead tensor to a later tensor of the same static shape. In these U-Nets that later
// tensor is the mirrored decoder stage, so the encoder's buffers stay alive through the whole run. The steps, in order:
// 1. externalize(): large weights become external data that points into the original bytes. ONNX Runtime then copies
//    only the weights into its heap, and the next steps copy a graph of less than 1 MB, not the whole file.
// 2. hideShapes(): without static shapes no buffer waits for a later tensor.
// 3. splitAttention(), HTDemucs only: the self-attention runs its eight heads in two groups, which halves the largest
//    tensors of the graph.
//
// The weights and the arithmetic stay the same. Callers check the file's SHA-256 first, and nothing is written to disk.
// The file is protobuf (onnx.proto); the numbers below are its field numbers. Pure module.

/** Changes with the graph that rewriteLight() makes, so a stored verdict about an older one is not taken over. */
export const REWRITE_VERSION = 'r1';

const DATA_PATH = 'w.bin';
/** Smaller initializers stay in the graph: ONNX Runtime needs the values of the Reshape targets when it loads it. */
const MIN_EXTERNAL_BYTES = 4096;
const ATTENTION_PARTS = 2;

/** What the steps find in the two pinned models. Another count means another file, for which nothing here is tested. */
const HTDEMUCS = Object.freeze({ reshapes: 286, edited: 189, blocks: 3 });
const SCNET = Object.freeze({ reshapes: 54, edited: 17, blocks: 0 });

const MODEL = { graph: 7 };
const GRAPH = { node: 1, initializer: 5, input: 11, valueInfo: 13 };
const NODE = { input: 1, output: 2, name: 3, op: 4, attribute: 5 };
const ATTRIBUTE = { name: 1, int: 3, type: 20 };
const ATTRIBUTE_TYPE_INT = 2;
const TENSOR = { type: 2, name: 8, raw: 9, external: 13, location: 14 };
const TENSOR_TYPE_INT64 = 7;
const LOCATION_EXTERNAL = 1;
const ENTRY = { key: 1, value: 2 };
const VALUE_INFO = { type: 2 };
const TYPE = { tensor: 1 };
const TENSOR_TYPE = { shape: 2 };
const SHAPE = { dim: 1 };

/**
 * @typedef {{ id: number, value: number, start: number, from: number, to: number }} Field
 *   bytes [start, to) are the whole field, [from, to) the content of a length-delimited one; `value` is a varint's value
 */

const unexpected = (/** @type {string} */ why) => new Error(`unexpected graph: ${why}`);

// --- Reading ---

/**
 * @param {Uint8Array} b
 * @param {number} p
 * @returns {[number, number]} the varint at p and the position after it
 */
function readVarint(b, p) {
  let value = 0;
  for (let scale = 1; p < b.length; scale *= 128) {
    const byte = b[p++];
    value += (byte & 127) * scale;
    if (byte < 128) return [value, p];
  }
  throw unexpected('the file is cut off');
}

/**
 * The fields of the message in bytes [from, to).
 * @param {Uint8Array} b
 * @param {{ from: number, to: number }} range
 * @returns {Generator<Field>}
 */
function* fields(b, { from, to }) {
  for (let p = from; p < to;) {
    const start = p;
    let key;
    let value = 0;
    [key, p] = readVarint(b, p);
    let content = p;
    const wire = key % 8;
    if (wire === 0) [value, p] = readVarint(b, p);
    else if (wire === 1) p += 8;
    else if (wire === 2) {
      [value, content] = readVarint(b, p);
      p = content + value;
    } else if (wire === 5) p += 4;
    else throw unexpected(`wire type ${wire}`);
    if (p > to) throw unexpected('the file is cut off');
    yield { id: Math.floor(key / 8), value, start, from: content, to: p };
  }
}

const string = (/** @type {Uint8Array} */ b, /** @type {Field} */ f) => new TextDecoder().decode(b.subarray(f.from, f.to));

// --- Writing: a message is a list of chunks, most of them views of the bytes that were read ---

/** @param {number} n */
function varint(n) {
  const out = [];
  for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128);
  return [...out, n];
}

const size = (/** @type {Uint8Array[]} */ chunks) => chunks.reduce((n, c) => n + c.length, 0);

/** @param {number} id @param {Uint8Array[]} chunks */
const message = (id, chunks) => [Uint8Array.from([...varint(id * 8 + 2), ...varint(size(chunks))]), ...chunks];

/** @param {number} id @param {string|number} s */
const text = (id, s) => message(id, [new TextEncoder().encode(String(s))]);

/** @param {number} id @param {number} n */
const int = (id, n) => [Uint8Array.from([...varint(id * 8), ...varint(n)])];

/**
 * The message in `range` with some fields replaced: `edits[id](field)` returns the chunks to write for a field with that
 * number. The other fields stay as they are.
 * @param {Uint8Array} b
 * @param {{ from: number, to: number }} range
 * @param {Record<number, (f: Field) => Uint8Array[]>} edits
 * @returns {Uint8Array[]}
 */
const replace = (b, range, edits) => [...fields(b, range)].flatMap((f) => edits[f.id]?.(f) ?? [b.subarray(f.start, f.to)]);

/**
 * A copy of the model with some fields of its graph replaced.
 * @param {Uint8Array} model
 * @param {Record<number, (f: Field) => Uint8Array[]>} edits
 * @returns {Uint8Array}
 */
function editGraph(model, edits) {
  const chunks = replace(model, whole(model), { [MODEL.graph]: (g) => message(MODEL.graph, replace(model, g, edits)) });
  const out = new Uint8Array(size(chunks));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

const whole = (/** @type {Uint8Array} */ model) => ({ from: 0, to: model.length });

// --- Nodes ---

/**
 * @typedef {{ start: number, op: string, name: string, inputs: string[], outputs: string[], attributes: Uint8Array[] }} Node
 */

/** @param {Uint8Array} model @returns {Node[]} */
function readNodes(model) {
  const nodes = [];
  for (const g of fields(model, whole(model))) {
    if (g.id !== MODEL.graph) continue;
    for (const f of fields(model, g)) {
      if (f.id !== GRAPH.node) continue;
      /** @type {Node} */
      const node = { start: f.start, op: '', name: '', inputs: [], outputs: [], attributes: [] };
      for (const x of fields(model, f)) {
        if (x.id === NODE.input) node.inputs.push(string(model, x));
        else if (x.id === NODE.output) node.outputs.push(string(model, x));
        else if (x.id === NODE.name) node.name = string(model, x);
        else if (x.id === NODE.op) node.op = string(model, x);
        else if (x.id === NODE.attribute) node.attributes.push(model.subarray(x.start, x.to));
      }
      nodes.push(node);
    }
  }
  return nodes;
}

/** @param {{ op: string, name: string, inputs: string[], outputs: string[], attributes?: Uint8Array[] }} node */
const writeNode = ({ op, name, inputs, outputs, attributes = [] }) => message(GRAPH.node, [
  ...inputs.flatMap((s) => text(NODE.input, s)),
  ...outputs.flatMap((s) => text(NODE.output, s)),
  ...text(NODE.name, name),
  ...text(NODE.op, op),
  ...attributes,
]);

// --- The three steps ---

/**
 * Step 1: every initializer of 4 KB or more becomes external data in the file `w.bin`, which is `bytes` itself.
 * @param {Uint8Array} bytes the model file
 * @returns {Uint8Array} the model without those weights
 */
export function externalize(bytes) {
  return editGraph(bytes, {
    [GRAPH.initializer]: (tensor) => message(GRAPH.initializer, replace(bytes, tensor, {
      [TENSOR.raw]: (raw) => {
        const length = raw.to - raw.from;
        if (length < MIN_EXTERNAL_BYTES) return [bytes.subarray(raw.start, raw.to)];
        const place = { location: DATA_PATH, offset: raw.from, length };
        return [
          ...Object.entries(place).flatMap(([k, v]) => message(TENSOR.external, [...text(ENTRY.key, k), ...text(ENTRY.value, v)])),
          ...int(TENSOR.location, LOCATION_EXTERNAL),
        ];
      },
    })),
  });
}

/**
 * Step 2: remove what tells ONNX Runtime the shapes in advance. The sizes of the graph's inputs become unknown, the
 * recorded shapes of the inner tensors go, and the first size of each constant Reshape target becomes −1 ("whatever is
 * left"), unless the target has a −1 already.
 * @param {Uint8Array} model
 * @returns {{ model: Uint8Array, reshapes: number, edited: number }} the number of Reshape nodes and of changed targets
 */
export function hideShapes(model) {
  const reshapes = readNodes(model).filter((n) => n.op === 'Reshape');
  const targets = new Set(reshapes.map((n) => n.inputs[1]));
  let edited = 0;

  /** @param {Field} tensor */
  const hideTarget = (tensor) => {
    let name = '';
    let type = 0;
    for (const f of fields(model, tensor)) {
      if (f.id === TENSOR.name) name = string(model, f);
      else if (f.id === TENSOR.type) type = f.value;
    }
    if (!targets.has(name) || type !== TENSOR_TYPE_INT64) return [model.subarray(tensor.start, tensor.to)];
    return message(GRAPH.initializer, replace(model, tensor, {
      [TENSOR.raw]: (raw) => {
        const dims = new BigInt64Array(model.slice(raw.from, raw.to).buffer);
        if (dims.length && dims.every((d) => d >= 0n)) {
          dims[0] = -1n;
          edited++;
        }
        return message(TENSOR.raw, [new Uint8Array(dims.buffer)]);
      },
    }));
  };

  /** Keeps the number of dimensions. @param {Field} input */
  const hideSizes = (input) => message(GRAPH.input, replace(model, input, {
    [VALUE_INFO.type]: (type) => message(VALUE_INFO.type, replace(model, type, {
      [TYPE.tensor]: (tensor) => message(TYPE.tensor, replace(model, tensor, {
        [TENSOR_TYPE.shape]: (shape) => message(TENSOR_TYPE.shape, replace(model, shape, {
          [SHAPE.dim]: () => message(SHAPE.dim, []),
        })),
      })),
    })),
  }));

  const out = editGraph(model, {
    [GRAPH.initializer]: hideTarget,
    [GRAPH.input]: hideSizes,
    [GRAPH.valueInfo]: () => [],
  });
  return { model: out, reshapes: reshapes.length, edited };
}

/**
 * Step 3: in each self-attention block of HTDemucs' frequency branch, softmax(q·k)·v runs over the heads (axis 0) in
 * two groups, one after the other, and a Concat joins the results.
 * @param {Uint8Array} model
 * @returns {{ model: Uint8Array, blocks: number }}
 */
export function splitAttention(model) {
  const nodes = new Map(readNodes(model).map((n) => [n.name, n]));
  const axis0 = message(NODE.attribute, [
    ...text(ATTRIBUTE.name, 'axis'), ...int(ATTRIBUTE.int, 0), ...int(ATTRIBUTE.type, ATTRIBUTE_TYPE_INT),
  ]);
  /** @type {Map<number, Uint8Array[]>} by the position of the node that they replace */
  const edits = new Map();
  let blocks = 0;
  for (const [name, scores] of nodes) {
    const prefix = /^(\/crosstransformer\/layers\.\d+\/self_attn\/)MatMul_1$/.exec(name)?.[1];
    if (!prefix) continue;
    const softmax = nodes.get(`${prefix}Softmax`);
    const product = nodes.get(`${prefix}MatMul_2`);
    if (softmax?.inputs[0] !== scores.outputs[0] || product?.inputs[0] !== softmax.outputs[0]) {
      throw unexpected(`${prefix} is not softmax(q·k)·v`);
    }
    const [q, k] = scores.inputs;
    const v = product.inputs[1];
    const parts = Array.from({ length: ATTENTION_PARTS }, (_, i) => (/** @type {string} */ s) => `${prefix}${s}_part${i}`);
    edits.set(scores.start, []);
    edits.set(softmax.start, []);
    edits.set(product.start, [
      ...Object.entries({ q, k, v }).flatMap(([s, input]) => writeNode({
        op: 'Split', name: `${prefix}split_${s}`, inputs: [input], outputs: parts.map((part) => part(s)), attributes: axis0,
      })),
      ...parts.flatMap((part) => [
        ...writeNode({ op: 'MatMul', name: part('MatMul_1'), inputs: [part('q'), part('k')], outputs: [part('scores')] }),
        ...writeNode({ op: 'Softmax', name: part('Softmax'), inputs: [part('scores')], outputs: [part('weights')], attributes: softmax.attributes }),
        ...writeNode({ op: 'MatMul', name: part('MatMul_2'), inputs: [part('weights'), part('v')], outputs: [part('out')] }),
      ]),
      ...writeNode({
        op: 'Concat', name: `${prefix}concat`, inputs: parts.map((part) => part('out')), outputs: product.outputs, attributes: axis0,
      }),
    ]);
    blocks++;
  }
  return { model: editGraph(model, { [GRAPH.node]: (n) => edits.get(n.start) ?? [model.subarray(n.start, n.to)] }), blocks };
}

/**
 * The light graph of a pinned separation model. `proto` goes to `InferenceSession.create()` and `externalData` into its
 * options, with `executionMode: 'parallel'`: the sequential planner would reuse buffers across the graph again.
 * @param {Uint8Array} bytes the checked model file; it must stay unchanged until the session exists
 * @param {{ attention?: boolean }} [opts] true for HTDemucs-6s (also splits the self-attention), false for SCNet
 * @returns {{ proto: Uint8Array, externalData: { path: string, data: Uint8Array }[] }} `data` is `bytes`, not a copy
 * @throws {Error} 'unexpected graph: …' for any other file
 */
export function rewriteLight(bytes, { attention = false } = {}) {
  const { model, reshapes, edited } = hideShapes(externalize(bytes));
  const { model: proto, blocks } = attention ? splitAttention(model) : { model, blocks: 0 };
  const want = attention ? HTDEMUCS : SCNET;
  if (reshapes !== want.reshapes || edited !== want.edited || blocks !== want.blocks) {
    throw unexpected(`${reshapes} Reshape nodes, ${edited} edited targets, ${blocks} attention blocks`);
  }
  return { proto, externalData: [{ path: DATA_PATH, data: bytes }] };
}
