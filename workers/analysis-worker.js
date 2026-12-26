// Analysis worker (ARCHITECTURE.md §2.8, §3.3, §6): serves the `an/*` ops of analysis-ops.js. One instance per job (an
// import, a repair, a regrid), created with getWorker('analysis') and terminated by the job owner, because ORT fixes its
// WASM thread count once per worker and WebAssembly memory never shrinks (§2.2, D18).

import { serveRpc } from '../js/util/rpc.js';
import { AN_OPS } from './analysis-ops.js';

serveRpc(self, AN_OPS);
