// The scripts around the Web Awesome kit tag, and the header that makes them necessary (AGENTS.md "Isolation").
// That the sheets load is checked in a browser: test/browser/specs/kit-style.spec.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

const read = (/** @type {string} */ rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

/** The page's source from the comment above the kit tag to the end of the script after it. */
function recipe(/** @type {string} */ page) {
  const html = read(page);
  const start = html.indexOf('<!-- The page is isolated with require-corp');
  const kit = html.indexOf('<script src="https://kit.webawesome.com/');
  assert.ok(start !== -1 && start < kit, `${page}: the hook comes before the kit tag`);
  const sweep = html.indexOf("addEventListener('load'", kit);
  assert.ok(sweep !== -1, `${page}: the load sweep comes after the kit tag`);
  return html.slice(start, html.indexOf('</script>', sweep));
}

describe('the kit in an isolated page', () => {
  test('both pages that load the kit have the same scripts around it', () => {
    assert.equal(recipe('test/browser/latency-offline.html'), recipe('index.html'));
  });

  test('the kit is loaded with CORS, and only once per page', () => {
    for (const page of ['index.html', 'test/browser/latency-offline.html']) {
      const tags = read(page).match(/<script src="https:\/\/kit\.webawesome\.com\/[^>]*>/g) ?? [];
      assert.equal(tags.length, 1, page);
      assert.match(tags[0], / crossorigin="anonymous"/, page);
    }
  });

  test('_headers and tools/serve.py send the same Cross-Origin-Embedder-Policy', () => {
    const site = read('_headers').match(/Cross-Origin-Embedder-Policy: (\S+)/)?.[1];
    const dev = read('tools/serve.py').match(/coep = "([\w-]+)"/)?.[1];
    assert.equal(site, 'require-corp');
    assert.equal(dev, site);
  });
});
