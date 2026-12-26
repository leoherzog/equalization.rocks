// Import worker (ARCHITECTURE.md §3.1, §15.3): the `sep/*` and the `an/*` ops in one worker, so that analysis and separation
// use one runtime and one heap, one after the other. Each family has its own queue, so `sep/fetch` can download a model
// beside `an/stage-a`; the job owner starts no two runs at once.

import { serveRpc } from '../js/util/rpc.js';
import { SEP_OPS } from './separation-ops.js';
import { AN_OPS, watchRuntime } from './analysis-ops.js';

watchRuntime();
serveRpc(self, { ...SEP_OPS, ...AN_OPS });
