// The processor's side of the GPU parity check (ARCHITECTURE.md §5.2): one model session in a worker of its own.
// separation-ops.js starts it for one run and ends it, because a WebAssembly heap never shrinks. HTDemucs-6s runs here with
// the rewritten graph of §5.4, which gives the same dB values: two heaps are open at once, and the graph as it is needs 2.2 GB.
//
//   open  {bytes, modelId, numThreads, source} → {}
//   run   [{name, data, dims}] → {name: {data, dims}}

import { serveRpc, withTransfer } from '../js/util/rpc.js';
import { createLightSession, createSession, loadOrt } from '../js/separation/backend.js';
import { WASM_OPT } from '../js/separation/policy.js';

/** @type {any} */ let ort;
/** @type {any} */ let session;

serveRpc(self, {
  async open({ bytes, modelId, numThreads, source }) {
    ort = await loadOrt({ numThreads, source });
    // The mirror has another graph, which the rewrite refuses.
    session = await (modelId === 'htdemucs6s_full'
      ? createSession(ort, bytes, { ep: 'wasm', opt: WASM_OPT })
      : createLightSession(ort, bytes, modelId));
    return {};
  },
  async run(feeds) {
    const out = await session.run(Object.fromEntries(feeds.map(({ name, data, dims }) => [name, new ort.Tensor('float32', data, dims)])));
    const result = Object.fromEntries(Object.entries(out).map(([name, { data, dims }]) => [name, { data, dims }]));
    return withTransfer(result, Object.values(result).map(({ data }) => data.buffer));
  },
});
