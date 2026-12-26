// Separation worker (ARCHITECTURE.md §2.7, §3.3): serves the `sep/*` ops of separation-ops.js. One instance per job (an
// import, a resume, a self-test or one benchmark thread count); the job owner terminates it afterwards (§2.2), because
// ORT fixes its WASM thread count once per worker and WASM memory never shrinks.

import { serveRpc } from '../js/util/rpc.js';
import { SEP_OPS } from './separation-ops.js';

serveRpc(self, SEP_OPS);
