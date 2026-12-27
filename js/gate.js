// Whether Session Musician can run in this browser, and what the gate says when it cannot (ARCHITECTURE.md §11.3).
// The checks test features, isolation and storage, never the browser's name: a browser that has what Session needs
// gets in. Pure: everything is read from `env`, so Node can test it.

/**
 * @typedef {'insecure'|'missing'|'isolation'|'private'|'locked'|'old'|'moved'|'failed'} GateReason
 * @typedef {{ ok: false, reason: GateReason, missing: string[], title: string, text: string, links: boolean }} Refusal
 *   `missing`: names of the missing features; `links`: offer other browsers
 */

const isFn = (/** @type {unknown} */ v) => typeof v === 'function';

/** What Session cannot do without: [name in the gate's list, test]. */
const NEEDS = /** @type {[string, (env: any) => boolean][]} */ ([
  ['WebAssembly', (env) => typeof env.WebAssembly === 'object'],
  ['AudioWorklet', (env) => isFn(env.AudioWorkletNode)],
  ['Origin private file system', (env) => isFn(env.navigator?.storage?.getDirectory)
    && isFn(env.FileSystemFileHandle?.prototype?.createWritable)],
  ['Web Locks', (env) => isFn(env.navigator?.locks?.request)],
  // Invoker commands came with Chrome 135, Firefox 144 and Safari 26.2. The test stands for features that no
  // property shows, such as JSON modules.
  ['A browser version from 2025 or later', (env) => 'commandForElement' in (env.HTMLButtonElement?.prototype ?? {})],
]);

// The platform tests below only choose a sentence. They block nobody.

/** iPhone and iPad: only the WebKit there is compiled with this property. Every browser on them is that WebKit. */
const isIos = (/** @type {any} */ env) => env.CSS?.supports?.('-webkit-touch-callout', 'none') === true;

/**
 * Whether another app (a chat or mail app) shows the page in its own web view, which may lack what the device's
 * browser has. On iOS each browser names itself and a web view names none, like a Home Screen app (`standalone`);
 * Android adds "; wv".
 */
function inAnotherApp(/** @type {any} */ env) {
  const { userAgent = '', standalone = false } = env.navigator ?? {};
  if (isIos(env)) return !standalone && !/Version\/|CriOS|FxiOS|EdgiOS/.test(userAgent);
  return /Android.*; wv\)/.test(userAgent);
}

/**
 * Whether the page comes from the dev server (this computer, or a LAN address with the server's explicit port)
 * rather than from the published site on the default port.
 */
function isDevServer(/** @type {any} */ env) {
  const { hostname = '', port = '' } = env.location ?? {};
  return ['localhost', '127.0.0.1'].includes(hostname) || port !== '';
}

/** @type {Record<GateReason, (env: any, missing: string[]) => [title: string, text: string]>} */
const TEXTS = {
  insecure: (env) => (isDevServer(env)
    ? ['Open Session Musician from its dev server',
      'Session Musician needs a secure origin. Open http://localhost:8642/ on this device.']
    : ['Session Musician needs a secure connection', 'Open this page over https:// to continue.']),
  missing: (env, missing) => {
    if (inAnotherApp(env)) return IN_ANOTHER_APP;
    if (isIos(env) && missing.includes('WebAssembly')) {
      return ['Lockdown Mode is on', 'Lockdown Mode blocks what this tool needs. You can switch it off for this site only: '
        + 'Page Menu, Website Settings, Lockdown Mode. That lowers the protection on this site.'];
    }
    return ['Please update your browser',
      'Session Musician needs a browser from 2025 or later: Chrome, Edge, Firefox, or Safari 26.2.'];
  },
  isolation: (env) => {
    if (inAnotherApp(env)) return IN_ANOTHER_APP;
    // iOS 27 opens some links (from an unknown sender, or over http) in Enhanced Security, which has no shared memory,
    // and treats the address that way for two minutes.
    return ['This page is not isolated', isIos(env)
      ? 'Safari opened this page in a slow protected mode. Wait two minutes, then open the address in a new tab.'
      : 'This browser or server does not allow shared memory here.'];
  },
  private: () => ['Private window', 'Session Musician stores songs on this device, and a private window does not allow that. '
    + 'Open the page in a normal window.'],
  locked: () => ['Session Musician is already open', 'Session Musician is already open in another tab.'],
  old: () => ['Session Musician is already open', 'Session Musician is already open in another tab. Close it there, then reload.'],
  moved: () => ['Session Musician moved to another tab', 'Your place is saved.'],
  failed: () => ['Session Musician failed to start',
    'Session Musician could not load. Reload the page; if this keeps happening, check the console.'],
};

/** @type {[string, string]} */
const IN_ANOTHER_APP = ['Open this page in your browser', 'If this page opened inside another app, open it in Chrome or Safari.'];

/**
 * What the gate shows for `reason`.
 * @param {GateReason} reason @param {any} [env] @param {string[]} [missing]
 * @returns {Refusal}
 */
export function refusal(reason, env = globalThis, missing = []) {
  const [title, text] = TEXTS[reason](env, missing);
  // Another browser is no way out on iPhone and iPad.
  return { ok: false, reason, missing, title, text, links: reason === 'missing' && !isIos(env) };
}

/**
 * Check what Session needs, except the one-tab lock (js/lock.js). The first failing check decides: an old browser
 * reads "update", not a sentence about isolation.
 * @param {any} [env]
 * @returns {Promise<{ ok: true } | Refusal>}
 */
export async function checkBrowser(env = globalThis) {
  if (!env.isSecureContext) return refusal('insecure', env);
  const missing = NEEDS.filter(([, has]) => !has(env)).map(([name]) => name);
  if (missing.length) return refusal('missing', env, missing);
  if (!env.crossOriginIsolated || !isFn(env.SharedArrayBuffer)) return refusal('isolation', env);
  try {
    await env.navigator.storage.getDirectory();
  } catch {
    return refusal('private', env);
  }
  return { ok: true };
}

/**
 * Wait until the browser knows every tag: until all are defined, or `quietMs` after the last new one (a tag that
 * never comes, because a content blocker removed its file), or `maxMs` in any case. The quiet time runs from the
 * start when some of the tags are defined already, else from the first one that comes.
 * @param {string[]} tags custom element names
 * @param {{ registry?: Pick<CustomElementRegistry, 'get'|'whenDefined'>, quietMs?: number, maxMs?: number }} [opts]
 * @returns {Promise<void>}
 */
export function componentsReady(tags, { registry = customElements, quietMs = 2000, maxMs = 15000 } = {}) {
  const waiting = new Set(tags.filter((tag) => !registry.get(tag)));
  if (!waiting.size) return Promise.resolve();
  return new Promise((resolve) => {
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let quiet;
    const end = () => {
      clearTimeout(quiet);
      clearTimeout(limit);
      resolve();
    };
    const limit = setTimeout(end, maxMs);
    const listen = () => {
      clearTimeout(quiet);
      quiet = setTimeout(end, quietMs);
    };
    if (waiting.size < tags.length) listen();
    for (const tag of waiting) {
      registry.whenDefined(tag).then(() => {
        waiting.delete(tag);
        if (waiting.size) listen();
        else end();
      });
    }
  });
}
