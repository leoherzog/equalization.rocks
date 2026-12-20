// Engine tick timer (ARCHITECTURE.md §2.10, §3.1): a module worker that posts every `intervalMs`, so
// hidden-tab timer throttling on the main thread cannot starve the planner.
//
//   {cmd: 'start', intervalMs}  → posts `{seq}` every intervalMs
//   {cmd: 'stop'}               → stops posting

/** @type {ReturnType<typeof setInterval> | null} */
let timer = null;
let seq = 0;

self.onmessage = (/** @type {MessageEvent} */ ev) => {
  const { cmd, intervalMs } = ev.data ?? {};
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
  if (cmd === 'start') {
    const ms = Number(intervalMs) > 0 ? Number(intervalMs) : 25;
    timer = setInterval(() => self.postMessage({ seq: ++seq }), ms);
  }
};
