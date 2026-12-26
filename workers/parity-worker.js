// The processor's side of the GPU parity check (ARCHITECTURE.md §5.2): one model session in a worker of its own.
// separation-ops.js starts it for one run and ends it, because a WebAssembly heap never shrinks: the 2.4 GB of this run are
// gone before the first segment of the song.
//
//   open  {bytes, opt, numThreads, source} → {}
//   run   [{name, data, dims}] → {name: {data, dims}}

import { serveRpc, withTransfer } from '../js/util/rpc.js';
import { createSession, loadOrt } from '../js/separation/backend.js';

/** @type {any} */ let ort;
/** @type {any} */ let session;

serveRpc(self, {
  async open({ bytes, opt, numThreads, source }) {
    ort = await loadOrt({ numThreads, source });
    session = await createSession(ort, bytes, { ep: 'wasm', opt });
    return {};
  },
  async run(feeds) {
    const out = await session.run(Object.fromEntries(feeds.map(({ name, data, dims }) => [name, new ort.Tensor('float32', data, dims)])));
    const result = Object.fromEntries(Object.entries(out).map(([name, { data, dims }]) => [name, { data, dims }]));
    return withTransfer(result, Object.values(result).map(({ data }) => data.buffer));
  },
});
