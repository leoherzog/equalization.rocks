// kit-style spec: node tools/run-browser-tests.mjs kit-style
// The page is isolated, and the kit's stylesheets still work: index.html links every sheet that they import, because the
// browser blocks the imports themselves (AGENTS.md "Isolation"). Inter comes from styles.css, and the kit does not fetch
// its own.

export const timeout = 60;

export default async ({ page, baseURL, log }) => {
  const failures = [];
  const check = (cond, msg) => { if (!cond) failures.push(msg); };

  /** @type {string[]} */
  const fontHost = [];
  page.on('request', (req) => { if (new URL(req.url()).hostname === 'fonts.bunny.net') fontHost.push(req.url()); });
  await page.goto(new URL('#signal-chain', baseURL).href, { waitUntil: 'load' });
  await page.waitForFunction(() => customElements.get('wa-button') && !document.documentElement.classList.contains('wa-cloak'), null, { timeout: 30000 });
  // index.html links the sheets that its list lacks only after `load`.
  await page.waitForFunction(() => [...document.querySelectorAll('link[rel="stylesheet"]')].every((l) => {
    try { return l.sheet?.cssRules.length > 0; } catch { return false; }
  }), null, { timeout: 10000 }).catch(() => {});
  await page.evaluate(() => document.fonts.ready);
  const r = await page.evaluate(() => {
    const links = [...document.querySelectorAll('link[rel="stylesheet"]')];
    const readable = (/** @type {CSSStyleSheet|null} */ sheet) => {
      try { return sheet?.cssRules.length ?? 0; } catch { return 0; }
    };
    const kit = links.filter((l) => new URL(l.href).hostname === 'ka-p.webawesome.com');
    const imports = kit.flatMap((l) => [...l.sheet?.cssRules ?? []].filter((rule) => rule instanceof CSSImportRule)
      .map((rule) => ({ from: l.href, href: new URL(rule.href, l.href).href })));
    const style = getComputedStyle(document.documentElement);
    return {
      isolated: crossOriginIsolated && typeof SharedArrayBuffer === 'function',
      kit: kit.length,
      unreadable: links.filter((l) => !readable(l.sheet)).map((l) => l.href),
      noCors: links.filter((l) => new URL(l.href).origin !== location.origin && l.crossOrigin !== 'anonymous').map((l) => l.href),
      imports,
      linked: links.filter((l) => readable(l.sheet)).map((l) => l.href),
      tokens: Object.fromEntries(['--wa-space-m', '--wa-color-brand-fill-loud', '--wa-font-family-body', '--wa-form-control-height']
        .map((t) => [t, style.getPropertyValue(t).trim()])),
      gap: getComputedStyle(document.querySelector('.wa-cluster')).gap,
      fonts: [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family.replaceAll('"', '')),
      body: getComputedStyle(document.body).fontFamily,
      hook: Object.hasOwn(document, 'createElement'),
      empty: document.querySelectorAll('link:not([href])').length,
    };
  });
  log(JSON.stringify({ kit: r.kit, fontHost, imports: r.imports.length, tokens: r.tokens, fonts: [...new Set(r.fonts)], body: r.body }));

  check(r.isolated, 'the page is not isolated');
  // The import in the kit's theme cannot be stopped from the page. Nothing else may ask that host.
  const own = fontHost.filter((url) => !r.imports.some(({ href }) => href === url));
  check(own.length === 0, `requests to the kit's font host: ${JSON.stringify(own)}`);
  check(r.empty === 0, `${r.empty} links without an address are left`);
  check(r.kit > 20 && r.imports.length > 0, `kit sheets: ${r.kit}, imports in them: ${r.imports.length}`);
  check(r.unreadable.length === 0, `stylesheets that did not load: ${JSON.stringify(r.unreadable)}`);
  check(r.noCors.length === 0, `stylesheets linked without crossorigin: ${JSON.stringify(r.noCors)}`);
  // The theme also imports its font from fonts.bunny.net, which sends no headers for an isolated page.
  const missing = r.imports.filter(({ href }) => new URL(href).hostname !== 'fonts.bunny.net' && !r.linked.includes(href));
  check(missing.length === 0, `imported sheets without a link in index.html: ${JSON.stringify(missing)}`);
  for (const [token, value] of Object.entries(r.tokens)) check(value !== '', `${token} is empty`);
  check(r.gap !== 'normal', 'the layout utilities do not apply');
  check(r.body.includes('Inter') && r.fonts.includes('Inter'), `body font ${r.body}, loaded ${JSON.stringify(r.fonts)}`);
  check(!r.hook, 'document.createElement still has the hook');
  return { ok: failures.length === 0, failures };
};
