// Text checks of index.html, the one document of the site: the host shell, and Session Musician's markup in two
// templates (DESIGN B.1, C.1, F.0). No browser: the file is scanned as text.
//   node --test test/unit/index-contract.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/** False while Session's markup is still the transplanted native markup; the conversion's last package sets it. */
const FINAL = false;

const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

/**
 * A small element tree of the file. Enough for this document: no `>` inside attribute values, comments and
 * script bodies are skipped, and a template's content is kept as its children.
 * @returns {{ tag: string, attrs: Record<string, string>, parent: any, children: any[], line: number }[]} every element, in order
 */
function scan(text) {
  const all = [];
  const root = { tag: '#root', attrs: {}, parent: null, children: [], line: 0 };
  let cur = root;
  const re = /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<(\/?)([a-zA-Z][\w-]*)((?:\s+[^\s=>\/]+(?:="[^"]*")?)*)\s*\/?>/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (!m[2]) {
      if (m[0].startsWith('<script')) {
        const attrs = Object.fromEntries([.../\s([^\s=>]+)(?:="([^"]*)")?/g[Symbol.matchAll](m[0].slice(0, m[0].indexOf('>')))].map((a) => [a[1], a[2] ?? '']));
        const el = { tag: 'script', attrs, parent: cur, children: [], line: text.slice(0, m.index).split('\n').length };
        cur.children.push(el);
        all.push(el);
      }
      continue;
    }
    const tag = m[2].toLowerCase();
    if (m[1]) {
      assert.equal(cur.tag, tag, `unbalanced </${tag}> at line ${text.slice(0, m.index).split('\n').length} (open: <${cur.tag}> from line ${cur.line})`);
      cur = cur.parent;
      continue;
    }
    const attrs = Object.fromEntries([...m[3].matchAll(/([^\s=>\/]+)(?:="([^"]*)")?/g)].map((a) => [a[1], a[2] ?? '']));
    const el = { tag, attrs, parent: cur, children: [], line: text.slice(0, m.index).split('\n').length };
    cur.children.push(el);
    all.push(el);
    if (!VOID.has(tag)) cur = el;
  }
  assert.equal(cur, root, `unclosed <${cur.tag}> from line ${cur.line}`);
  return all;
}

const els = scan(html);
const byId = (id) => els.filter((e) => e.attrs.id === id);
const one = (id) => {
  const found = byId(id);
  assert.equal(found.length, 1, `exactly one id="${id}"`);
  return found[0];
};
const inside = (el, ancestor) => {
  for (let p = el.parent; p; p = p.parent) if (p === ancestor) return true;
  return false;
};
const where = (el) => `<${el.tag}${el.attrs.id ? ` id="${el.attrs.id}"` : ''}> at line ${el.line}`;
const SESSION_TEMPLATES = ['tpl-session', 'tpl-session-gate'];
const inSession = (el) => SESSION_TEMPLATES.some((id) => inside(el, one(id)));

/** DESIGN F.0 rule 1: where the kit lets the `hidden` attribute hide an element. */
function hiddenAllowed(el) {
  if (el.tag.startsWith('wa-')) return true;
  if (/(^|\s)wa-(stack|cluster|grid|flank|split|frame)\b/.test(el.attrs.class ?? '')) return false;
  if (['button', 'label', 'summary'].includes(el.tag)) return false;
  if (el.tag === 'input' && ['file', 'range'].includes(el.attrs.type)) return false;
  return true;
}

describe('index.html: host shell', () => {
  test('the page-level pieces exist exactly once', () => {
    for (const id of ['tpl-session', 'tpl-session-gate', 'session-root', 'session-overlays', 'announcer', 'main-content', 'tabs']) one(id);
  });

  test('no id occurs twice across the document and both templates', () => {
    const ids = els.map((e) => e.attrs.id).filter((id) => id !== undefined);
    const twice = ids.filter((id, i) => ids.indexOf(id) !== i);
    assert.deepEqual(twice, []);
    assert.ok(ids.every((id) => id !== ''), 'no empty id');
  });

  test('tabs: Session Musician first, manual activation, no active attribute', () => {
    const tabs = one('tabs');
    assert.equal(tabs.tag, 'wa-tab-group');
    assert.equal(tabs.attrs.activation, 'manual');
    assert.ok(!('active' in tabs.attrs));
    const nav = tabs.children.filter((e) => e.tag === 'wa-tab');
    assert.deepEqual(nav.map((e) => e.attrs.panel), ['session', 'signal-chain', 'mixer']);
    assert.ok(nav.every((e) => e.attrs.slot === 'nav' && !('active' in e.attrs)));
    const panels = tabs.children.filter((e) => e.tag === 'wa-tab-panel');
    assert.deepEqual(panels.map((e) => e.attrs.name), ['session', 'signal-chain', 'mixer']);
    assert.ok(panels.every((e) => !('active' in e.attrs)));
    assert.equal(tabs.children.length, 6);
  });

  test('landmarks and the page heading', () => {
    const main = one('main-content');
    assert.equal(main.tag, 'main');
    assert.equal(main.attrs.tabindex, '-1');
    assert.equal(main.parent.tag, 'wa-page');
    assert.equal(one('tabs').parent, main);
    assert.equal(els.filter((e) => e.tag === 'main').length, 1);
    assert.equal(els.filter((e) => e.tag === 'footer' && !inSession(e)).length, 0, 'no contentinfo');
    const header = els.filter((e) => e.tag === 'header' && e.parent.tag === 'wa-page');
    assert.equal(header.length, 1);
    const h1 = els.filter((e) => e.tag === 'h1' && !inSession(e));
    assert.equal(h1.length, 1);
    assert.equal(h1[0].parent, header[0]);
    assert.equal(h1[0].attrs.class, 'wa-heading-xl');
  });

  test('the Session Musician panel holds only the starting line', () => {
    const root = one('session-root');
    assert.equal(root.parent.tag, 'wa-tab-panel');
    assert.equal(root.parent.attrs.name, 'session');
    assert.deepEqual(root.children.map((e) => [e.tag, e.attrs.id, e.attrs.class]), [['p', 'session-loading', 'wa-caption-m']]);
    assert.match(html, /<p id="session-loading" class="wa-caption-m">Starting Session Musician…<\/p>/);
    // No component tag of Session may be in the initial document: the kit would load it for every visitor.
    const hostTags = new Set(els.filter((e) => e.tag.startsWith('wa-') && !inSession(e)).map((e) => e.tag));
    assert.deepEqual([...hostTags].sort(), ['wa-button', 'wa-dropdown', 'wa-dropdown-item', 'wa-icon', 'wa-page', 'wa-tab', 'wa-tab-group', 'wa-tab-panel']);
  });

  test('the overlays sit at body level, outside wa-page, with the announcer', () => {
    const overlays = one('session-overlays');
    assert.equal(overlays.parent.tag, 'body');
    const announcer = one('announcer');
    assert.equal(announcer.tag, 'output');
    assert.equal(announcer.attrs.class, 'wa-visually-hidden');
    assert.deepEqual(overlays.children, [announcer]);
    for (const id of SESSION_TEMPLATES) {
      assert.equal(one(id).tag, 'template');
      assert.equal(one(id).parent.tag, 'body');
    }
  });

  test('the Add button starts hidden: the default tab is not Signal Chain', () => {
    const fab = els.filter((e) => e.attrs.class === 'fab');
    assert.equal(fab.length, 1);
    assert.ok('hidden' in fab[0].attrs);
    assert.equal(fab[0].parent.tag, 'body');
  });

  test('one script in the body, the entry module; no inline script of Session', () => {
    const scripts = els.filter((e) => e.tag === 'script' && inside(e, els.find((x) => x.tag === 'body')));
    assert.deepEqual(scripts.map((e) => [e.attrs.type, e.attrs.src]), [['module', 'app.js']]);
    assert.ok(!/src="js\/boot\.js"|session\.colorScheme|location\.protocol/.test(html), 'no script of the old Session page');
  });

  test('outside the Session templates every hidden attribute is on an element the kit hides', () => {
    for (const el of els.filter((e) => 'hidden' in e.attrs && !inSession(e))) assert.ok(hiddenAllowed(el), where(el));
  });
});

describe('index.html: Session Musician templates', () => {
  test('#tpl-session has exactly two children: the hidden app and the dialogs', () => {
    const tpl = one('tpl-session');
    assert.deepEqual(tpl.children.map((e) => [e.tag, e.attrs.id]), [['div', 'app'], ['div', 'session-dialogs']]);
    assert.ok('hidden' in one('app').attrs);
    assert.equal(one('app').attrs['data-wa-preload'],
      'wa-button-group wa-progress-bar wa-badge wa-tooltip wa-option wa-checkbox wa-slider wa-spinner wa-callout wa-icon wa-details');
    for (const id of ['settings', 'confirm-dialog', 'error-dialog']) assert.equal(one(id).parent, one('session-dialogs'), id);
    assert.equal(one('session-dialogs').children.length, 3);
  });

  test('the app skeleton: alerts, Settings, the four views in a nested tab group, credits, debug overlay', () => {
    const app = one('app');
    assert.deepEqual(app.children.map((e) => [e.tag, e.attrs.id ?? e.attrs.class]), [['div', 'wa-stack wa-gap-m'], ['pre', 'debug-overlay']]);
    const stack = app.children[0];
    assert.equal(stack.children[0], one('alerts'));
    assert.ok(inside(one('open-settings'), stack.children[1]));
    const views = one('session-views');
    assert.equal(views.parent, stack);
    assert.equal(views.tag, 'wa-tab-group');
    assert.equal(views.attrs.activation, 'manual');
    assert.ok(!('active' in views.attrs));
    const names = ['library', 'play', 'footswitch', 'bench'];
    assert.deepEqual(views.children.filter((e) => e.tag === 'wa-tab').map((e) => e.attrs.panel), names);
    const panels = views.children.filter((e) => e.tag === 'wa-tab-panel');
    assert.deepEqual(panels.map((e) => e.attrs.name), names);
    for (const [i, name] of names.entries()) {
      // One class-less section per panel; the router sets `hidden` on it.
      assert.deepEqual(panels[i].children.map((e) => [e.tag, e.attrs.id]), [['section', name]]);
      const section = one(name);
      assert.ok(!('class' in section.attrs) && !('aria-labelledby' in section.attrs), name);
      assert.equal('hidden' in section.attrs, name !== 'library', `${name} hidden`);
      const title = one(`${name}-title`);
      assert.ok(inside(title, section));
      assert.equal(title.attrs.tabindex, '-1');
      assert.equal(els.filter((e) => 'data-placeholder' in e.attrs && inside(e, section)).length, 1, `${name} placeholder`);
    }
    assert.equal(stack.children.at(-1), one('about'));
    assert.ok('hidden' in one('debug-overlay').attrs);
  });

  test('the gate template has the ids boot.js fills', () => {
    const tpl = one('tpl-session-gate');
    assert.equal(tpl.children.length, 1);
    assert.equal(tpl.children[0], one('gate'));
    for (const id of ['gate-title', 'gate-reason', 'gate-missing', 'gate-get-browser-row', 'gate-get-browser']) assert.ok(inside(one(id), one('gate')), id);
    const row = one('gate-get-browser-row');
    assert.ok(!('class' in row.attrs), 'the row that takes `hidden` is class-less');
    assert.equal(one('gate-get-browser').parent, row);
  });

  test('ids: the Stems form is renamed, the old page chrome is gone', () => {
    assert.equal(one('mixer').tag, 'div', 'id "mixer" is the host Mixer panel only');
    assert.equal(one('stems').tag, 'form');
    assert.ok(inside(one('stems'), one('mixer-card')));
    assert.match(html, /<h[23] id="mixer-title"[^>]*>Stems<\/h[23]>/);
    for (const id of ['nav-menu', 'nav-menu-toggle']) assert.equal(byId(id).length, 0, id);
    assert.equal(els.filter((e) => e.tag === 'nav' && e.attrs['aria-label'] === 'Main').length, 0);
  });

  test('in-content links name the Session routes', () => {
    assert.match(html, /<a href="#session\/library">Songs<\/a>/);
    assert.match(html, /<a href="#session\/bench">Open the test bench<\/a>/);
    const fragments = els.filter((e) => e.tag === 'a' && (e.attrs.href ?? '').startsWith('#')).map((e) => e.attrs.href);
    assert.deepEqual(fragments.sort(), ['#session/bench', '#session/library']);
  });

  test('row templates carry no id', () => {
    const rowTemplates = els.filter((e) => e.tag === 'template' && !SESSION_TEMPLATES.includes(e.attrs.id));
    assert.ok(rowTemplates.length >= 7);
    for (const tpl of rowTemplates) {
      assert.ok(inside(tpl, one('tpl-session')), where(tpl));
      for (const el of els.filter((e) => inside(e, tpl))) assert.ok(!('id' in el.attrs), where(el));
    }
  });

  test('credits: the LinkSeg attribution and the vendor list are in the app', () => {
    const about = html.slice(html.indexOf('id="about"'), html.indexOf('id="debug-overlay"'));
    assert.match(about, /About and credits/);
    assert.match(about, /Session Musician separates a song into stems on this computer/);
    assert.match(about, /LinkSeg 7-class music structure model by M\. Buisson, B\. McFee and S\. Essid/);
    assert.match(about, /b15f9d9f5f68409cbd2cc0e78beb208df497c6f5/);
    assert.match(about, /creativecommons\.org\/licenses\/by\/4\.0\//);
    assert.match(about, /The interface uses Web Awesome\./);
    assert.equal((about.match(/<p class="wa-caption-s">/g) ?? []).length, 3);
  });

  test('no femto and no explicit submit button', () => {
    assert.doesNotMatch(html, /femto/i);
    assert.doesNotMatch(html, /type="submit"/);
  });

  // The state after the conversion to Web Awesome components (DESIGN F). Enabled by the package that finishes it.
  describe('final state', { skip: !FINAL && 'Session markup is still the transplanted native markup' }, () => {
    test('every hidden attribute is on an element the kit hides', () => {
      for (const el of els.filter((e) => 'hidden' in e.attrs)) assert.ok(hiddenAllowed(el), where(el));
    });

    test('no native dialog, select, progress or details in the Session templates', () => {
      for (const el of els.filter(inSession)) assert.ok(!['dialog', 'select', 'progress', 'details'].includes(el.tag), where(el));
    });

    test('headings: view titles are h2, card titles h3', () => {
      for (const el of els.filter(inSession)) assert.notEqual(el.tag, 'h1', where(el));
      for (const name of ['library', 'play', 'footswitch', 'bench']) assert.equal(one(`${name}-title`).tag, 'h2');
    });
  });
});
