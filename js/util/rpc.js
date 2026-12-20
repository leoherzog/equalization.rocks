// Worker RPC client and server (ARCHITECTURE.md §3.2).
//
//   main → worker  { kind: 'req', id, op, args }            (+ transfer list when given)
//                  { kind: 'cancel', id }                    aborts the handler's AbortSignal
//   worker → main  { kind: 'res', id, ok: true, result }
//                  { kind: 'res', id, ok: false, error: { name, message, stack, props } }
//                  { kind: 'evt', op, reqId, data }          reqId null for unsolicited events
//
// Works with any target that has postMessage + addEventListener: a Worker, a worker's global scope,
// a MessagePort (browser or Node). SharedArrayBuffers travel inside `args`/`result` (shared, not
// transferred); plain ArrayBuffers listed in `transfer` are moved.
// Pure module: no browser globals at import time.

import { KIND } from '../contracts/messages.js';

/** @typedef {import('../contracts/types.js').RpcClient} RpcClient */
/** @typedef {import('../contracts/types.js').RpcEvent} RpcEvent */
/** @typedef {import('../contracts/types.js').RpcError} RpcError */
/** @typedef {import('../contracts/types.js').RpcHandler} RpcHandler */

const WITH_TRANSFER = Symbol('rpc.withTransfer');

/**
 * Wrap a handler result so that `transfer` is moved instead of copied, e.g.
 * `return withTransfer({ samples }, [samples.buffer])`.
 * @template T
 * @param {T} value
 * @param {Transferable[]} transfer
 */
export function withTransfer(value, transfer) {
  return { [WITH_TRANSFER]: true, value, transfer };
}

/**
 * @param {unknown} err
 * @returns {RpcError}
 */
function serializeError(err) {
  if (err && typeof err === 'object') {
    const e = /** @type {any} */ (err);
    /** @type {Record<string, string|number|boolean|null>} */
    const props = {};
    for (const [k, v] of Object.entries(e)) {
      if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') props[k] = v;
    }
    return {
      name: String(e.name ?? 'Error'),
      message: String(e.message ?? ''),
      stack: typeof e.stack === 'string' ? e.stack : undefined,
      props,
    };
  }
  return { name: 'Error', message: String(err) };
}

/**
 * Rebuild an Error from its wire form; name, message and stack are preserved, and simple own
 * properties (e.g. `reason`, `code`) are copied back.
 * @param {RpcError|undefined} e
 */
function reviveError(e) {
  const err = new Error(e?.message ?? 'worker error');
  err.name = e?.name ?? 'Error';
  if (e?.stack) err.stack = e.stack;
  if (e?.props) {
    for (const [k, v] of Object.entries(e.props)) if (!(k in err)) /** @type {any} */ (err)[k] = v;
  }
  return err;
}

/**
 * SharedArrayBuffers are shared by structured clone and cannot be transferred (listing one throws a
 * DataCloneError), so they are dropped from transfer lists.
 * @param {Transferable[]|undefined} transfer
 * @returns {Transferable[]}
 */
function cleanTransfer(transfer) {
  if (!transfer || !transfer.length) return [];
  if (typeof SharedArrayBuffer !== 'function') return transfer;
  return transfer.filter((b) => !(b instanceof SharedArrayBuffer));
}

/** @param {string} message */
function abortError(message) {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * Call a listener without letting its exception break message dispatch.
 * @param {Function} fn
 * @param {...any} args
 */
function safeCall(fn, ...args) {
  try {
    fn(...args);
  } catch (err) {
    if (typeof globalThis.reportError === 'function') globalThis.reportError(err);
    else console.warn('rpc: event listener threw', err);
  }
}

/**
 * Create the main-thread side of the RPC channel.
 *
 * - `call(op, args, {transfer, signal, onEvent})` resolves with the handler's result or rejects with
 *   an Error carrying the worker's name/message/stack. Aborting `signal` sends `cancel`; the promise
 *   still settles with the worker's reply (normally an AbortError), so the caller knows when the
 *   handler has really finished. An already-aborted signal rejects at once without sending.
 * - `onEvent(data, evt)` receives the events this call's handler emits (`evt.reqId` is the call id).
 * - `on(evtOp, fn)` receives every event of that op, solicited or not (`evt.reqId` null if unsolicited).
 * - `terminate()` terminates a Worker (or closes a MessagePort) and rejects pending calls with an AbortError.
 *
 * A Worker whose module fails to load fires a plain `error` Event, and one whose top-level code
 * throws fires an ErrorEvent before it has posted anything: in both cases every pending call rejects
 * with a `WorkerError` and the client reports `closed`. Uncaught runtime errors (ErrorEvent with a
 * message) in a worker that has already answered are left to the console.
 * @param {Worker|MessagePort|any} target
 * @returns {RpcClient}
 */
export function createRpcClient(target) {
  let nextId = 1;
  /** @type {Map<number, { resolve: (v: any) => void, reject: (e: any) => void, onEvent?: Function, cleanup: () => void }>} */
  const pending = new Map();
  /** @type {Map<string, Set<Function>>} */
  const listeners = new Map();
  let terminated = false;
  /** Set once the worker has posted anything, i.e. its module loaded and evaluated. */
  let heard = false;
  /** @type {Error|null} */
  let dead = null;
  const isWorker = typeof target.terminate === 'function';

  /** @param {Error} err */
  const failAll = (err) => {
    for (const [id, p] of pending) {
      pending.delete(id);
      p.cleanup();
      p.reject(err);
    }
  };

  /** @param {MessageEvent} e */
  const onMessage = (e) => {
    heard = true;
    const msg = e.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === KIND.RES) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      p.cleanup();
      if (msg.ok) p.resolve(msg.result);
      else p.reject(reviveError(msg.error));
    } else if (msg.kind === KIND.EVT) {
      if (msg.reqId != null) {
        const p = pending.get(msg.reqId);
        if (p?.onEvent) safeCall(p.onEvent, msg.data, msg);
      }
      const set = listeners.get(msg.op);
      if (set) for (const fn of [...set]) safeCall(fn, msg.data, msg);
    }
  };

  /** @param {Event} e */
  const onError = (e) => {
    const message = /** @type {any} */ (e)?.message;
    // An uncaught runtime error in a worker that has already answered is left to the console.
    if (heard && typeof message === 'string' && message) return;
    dead = new Error(`worker failed to load or crashed${message ? `: ${message}` : ''}`);
    dead.name = 'WorkerError';
    failAll(dead);
  };

  const onMessageError = () => console.warn('rpc: a message from the worker could not be deserialized');

  target.addEventListener('message', onMessage);
  target.addEventListener('messageerror', onMessageError);
  if (isWorker) target.addEventListener('error', onError);
  target.start?.();

  return {
    call(op, args, { transfer, signal, onEvent } = {}) {
      if (terminated) return Promise.reject(abortError(`rpc: client terminated (${op})`));
      if (dead) return Promise.reject(dead);
      if (signal?.aborted) return Promise.reject(abortError(`rpc: ${op} aborted before it was sent`));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        /** @type {(() => void)|null} */
        let onAbort = null;
        const cleanup = () => {
          if (onAbort) signal?.removeEventListener('abort', onAbort);
          onAbort = null;
        };
        pending.set(id, { resolve, reject, onEvent, cleanup });
        if (signal) {
          onAbort = () => {
            if (!pending.has(id) || terminated) return;
            try {
              target.postMessage({ kind: KIND.CANCEL, id });
            } catch (err) {
              console.warn('rpc: could not send cancel', err);
            }
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }
        try {
          target.postMessage({ kind: KIND.REQ, id, op, args }, cleanTransfer(transfer));
        } catch (err) {
          pending.delete(id);
          cleanup();
          reject(err);
        }
      });
    },

    on(evtOp, fn) {
      let set = listeners.get(evtOp);
      if (!set) listeners.set(evtOp, (set = new Set()));
      set.add(fn);
      return () => {
        set.delete(fn);
        if (!set.size) listeners.delete(evtOp);
      };
    },

    terminate() {
      if (terminated) return;
      terminated = true;
      target.removeEventListener('message', onMessage);
      target.removeEventListener('messageerror', onMessageError);
      if (isWorker) {
        target.removeEventListener('error', onError);
        target.terminate();
      } else {
        target.close?.();
      }
      failAll(abortError('rpc: worker terminated'));
      listeners.clear();
    },

    get closed() { return terminated || dead !== null; },
    get pending() { return pending.size; },
  };
}

/**
 * Serve RPC requests on a worker scope (`self`) or a MessagePort.
 *
 * Each request runs `handlers[op](args, {emit, signal, id, op})`. `emit(evtOp, data, transfer)` posts
 * an event tagged with this request's id. A `cancel` aborts `signal` (reason: AbortError); handlers
 * check it between segments or chunks and throw. A thrown error is sent back with its name, message,
 * stack and simple own properties. Return `withTransfer(value, list)` to move buffers in the result.
 * Requests run concurrently; serialize them inside the worker where a resource needs it (`serialized`).
 * @param {any} scope
 * @param {Record<string, RpcHandler>} handlers
 * @returns {{ emit(evtOp: string, data?: any, transfer?: Transferable[]): void, readonly running: number, close(): void }}
 */
export function serveRpc(scope, handlers) {
  /** @type {Map<number, AbortController>} */
  const running = new Map();
  /** @param {any} msg @param {Transferable[]} [transfer] */
  const post = (msg, transfer) => scope.postMessage(msg, cleanTransfer(transfer));

  /** @param {number} id @param {unknown} err */
  const postError = (id, err) => {
    try {
      post({ kind: KIND.RES, id, ok: false, error: serializeError(err) });
    } catch (err2) {
      console.warn('rpc: could not post an error reply', err2);
    }
  };

  /** @param {MessageEvent} e */
  const onMessage = async (e) => {
    const msg = e.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === KIND.CANCEL) {
      running.get(msg.id)?.abort(abortError('Aborted'));
      return;
    }
    if (msg.kind !== KIND.REQ) return;
    const { id, op, args } = msg;
    const handler = Object.hasOwn(handlers, op) ? handlers[op] : undefined;
    if (typeof handler !== 'function') {
      postError(id, Object.assign(new Error(`unknown op: ${op}`), { name: 'RpcError' }));
      return;
    }
    const ac = new AbortController();
    running.set(id, ac);
    /** @param {string} evtOp @param {any} [data] @param {Transferable[]} [transfer] */
    const emit = (evtOp, data, transfer) => post({ kind: KIND.EVT, op: evtOp, reqId: id, data }, transfer);
    try {
      let result = await handler(args, { emit, signal: ac.signal, id, op });
      /** @type {Transferable[]|undefined} */
      let transfer;
      if (result && typeof result === 'object' && result[WITH_TRANSFER]) {
        transfer = result.transfer;
        result = result.value;
      }
      try {
        post({ kind: KIND.RES, id, ok: true, result }, transfer);
      } catch (err) {
        postError(id, err); // e.g. DataCloneError for an uncloneable result
      }
    } catch (err) {
      postError(id, err);
    } finally {
      running.delete(id);
    }
  };

  scope.addEventListener('message', onMessage);
  scope.start?.();

  return {
    emit(evtOp, data, transfer) {
      post({ kind: KIND.EVT, op: evtOp, reqId: null, data }, transfer);
    },
    get running() { return running.size; },
    close() {
      scope.removeEventListener('message', onMessage);
      for (const ac of running.values()) ac.abort(abortError('rpc server closed'));
    },
  };
}

/**
 * Wrap a handler so that its invocations run one at a time, in arrival order (for resources such as
 * an ORT session that must never have two runs in flight).
 * @param {RpcHandler} handler
 * @returns {RpcHandler}
 */
export function serialized(handler) {
  /** @type {Promise<unknown>} */
  let tail = Promise.resolve();
  return (args, ctx) => {
    const run = tail.then(() => handler(args, ctx));
    tail = run.catch(() => {});
    return run;
  };
}
