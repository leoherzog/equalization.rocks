// Text checks of index.html, the one document of the site: the host shell, and Session Musician's markup in two
// templates (DESIGN B.1, C.1, F.0). No browser: the file is scanned as text.
//   node --test test/unit/index-contract.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/** True since Session's markup is the converted one (DESIGN F); false skipped the final-state group during the transplant. */
const FINAL = true;

// DESIGN F.0 rule 3. KEPT: every id of the old Session page that survives (the form `mixer` became `stems`).
const KEPT_IDS = `
  alerts allow-input announcer app band-intensity bench bench-title ble-why calibration-status click-volume
  confirm-body confirm-dialog connect connect-title count-in count-in-bars cue-status cues
  cues-title debug-overlay default-count-in-bars default-xfade devices-card devices-rows devices-title engine-offset
  error-body error-dialog error-plot follow follow-confidence follow-confidence-label follow-form follow-lead
  follow-position follow-state follow-tempo follow-title follow-toggle follow-warning follow-warning-text footswitch
  footswitch-title gate gate-get-browser gate-missing gate-reason gate-title grid-tools grid-uncertain headphones
  hid-why hold-ms import import-form import-jobs import-title improvise input-channel input-device input-level
  instrument intensity-follow latency-allow-input latency-card latency-channel latency-input latency-method
  latency-offset latency-title library library-card library-empty library-filter library-list-title library-rows
  library-table library-title loop loop-from loop-to mapping mapping-card mapping-rows mapping-title measure-bleed
  measure-latency meter-select midi-why mixer-card mixer-rows mixer-title open-settings output-device play play-empty
  play-left play-main play-pause play-right play-song-title play-status play-title position position-readout
  raw-monitor reconnect-ble result-detail results-card results-rows results-title
  rtt rtt-reported rtt-spread section-list selftest-rows selftests selftests-title settings settings-form
  settings-storage settings-storage-text song-file song-file-help song-sections stems stop storage-use
  storage-use-text take-card take-form take-progress take-rate take-readout take-record take-song take-title tempo
  tempo-readout tempo-warning timeline to-start tpl-device-row tpl-import-job tpl-library-row tpl-mapping-row
  tpl-mixer-row tpl-result-row tpl-section-item tpl-selftest-row transport transport-settings transport-title usb-why
  use-estimate`.trim().split(/\s+/);
// NEW: the ids rule 3 adds, then the ids that only the markup of F.3, F.6, F.7, F.9 and F.10 names: the labels of
// the native meters, and the radio group that replaces the two `mode` radios.
const NEW_IDS = `
  main-content session-root session-loading session-overlays session-dialogs tpl-session tpl-session-gate
  gate-get-browser-row session-views about cue-buttons mixer-footer band-intensity-row bench-top raw-monitor-scroller
  storage-use-label band-intensity-label input-level-label settings-storage-label take-mode
  practice practice-title bleed-why developer-tools gate-other-tabs import-instrument follow-bench-link`.trim().split(/\s+/);
const REMOVED_IDS = `
  nav-menu nav-menu-toggle settings-title confirm-title error-title confirm-form error-form mute-h solo-h vol-h lvl-h
  action-h render-size-help latency-offset-help hold-ms-help default-xfade-help
  click-volume-readout raw-monitor-card raw-monitor-title`.trim().split(/\s+/);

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

  test('the Add button sits in the chain, so it hides with the Signal Chain panel', () => {
    assert.ok(inside(one('add-dropdown'), one('chain')));
    assert.equal(one('chain').parent.attrs.name, 'signal-chain');
  });

  test('the theme script runs before the kit and sets the metas, which come before it', () => {
    const at = (text) => {
      const i = html.indexOf(text);
      assert.ok(i >= 0, text);
      return i;
    };
    const script = at('function applyColorScheme(');
    assert.ok(script < at('kit.webawesome.com/'));
    assert.ok(at('<meta name="color-scheme"') < script);
    assert.ok(at('<meta name="theme-color"') < script);
    assert.equal(html.match(/<meta name="theme-color"/g).length, 1);
  });

  test('the message for a missing kit is the hidden first element of the body', () => {
    const p = one('kit-failed');
    assert.equal(p.parent.tag, 'body');
    assert.equal(p.parent.children[0], p);
    assert.ok('hidden' in p.attrs);
  });

  test('an icon-only button names itself through its icon label (theme menu)', () => {
    const iconOnly = [...html.matchAll(/<wa-button\b[^>]*>\s*(<wa-icon\b[^>]*>)\s*<\/wa-icon>\s*<\/wa-button>/g)];
    assert.ok(iconOnly.length >= 1);
    for (const [, icon] of iconOnly) assert.match(icon, /\slabel="[^"]+"/, icon);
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
      'wa-button-group wa-progress-bar wa-badge wa-tag wa-tooltip wa-option wa-checkbox wa-slider wa-spinner wa-callout wa-icon wa-details');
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
    }
    assert.equal(stack.children.at(-1), one('about'));
    assert.ok('hidden' in one('debug-overlay').attrs);
  });

  test('the gate template has the ids boot.js fills', () => {
    const tpl = one('tpl-session-gate');
    assert.equal(tpl.children.length, 1);
    assert.equal(tpl.children[0], one('gate'));
    for (const id of ['gate-title', 'gate-reason', 'gate-other-tabs', 'gate-missing', 'gate-get-browser-row', 'gate-get-browser']) assert.ok(inside(one(id), one('gate')), id);
    const row = one('gate-get-browser-row');
    assert.ok(!('class' in row.attrs), 'the row that takes `hidden` is class-less');
    assert.equal(one('gate-get-browser').parent, row);
  });

  test('ids: the Stems form is renamed, the old page chrome is gone', () => {
    assert.equal(one('mx-root').tag, 'div', 'the host Mixer panel root');
    // No element is named like a top-level route: the browser would scroll to it on #mixer and hide the header.
    for (const id of ['session', 'signal-chain', 'mixer']) assert.equal(byId(id).length, 0, `id "${id}" names a route`);
    assert.equal(one('stems').tag, 'form');
    assert.ok(inside(one('stems'), one('mixer-card')));
    assert.match(html, /<h3 slot="header" id="mixer-title" class="wa-heading-m">Stems<\/h3>/);
    for (const id of ['nav-menu', 'nav-menu-toggle']) assert.equal(byId(id).length, 0, id);
    assert.equal(els.filter((e) => e.tag === 'nav' && e.attrs['aria-label'] === 'Main').length, 0);
  });

  test('in-content links name real routes', () => {
    assert.match(html, /<a href="#session\/library">Songs<\/a>/);
    assert.match(html, /<a href="#session\/bench">Open the Test bench<\/a>/);
    const fragments = els.filter((e) => e.tag === 'a' && (e.attrs.href ?? '').startsWith('#')).map((e) => e.attrs.href);
    assert.deepEqual(fragments.sort(), ['#mixer', '#session/bench', '#session/library', '#signal-chain']);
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

    test('no native range, number, checkbox or radio input, and no femto class, in the Session templates', () => {
      for (const el of els.filter(inSession)) {
        if (el.tag === 'input') assert.equal(el.attrs.type, 'file', where(el));
        assert.doesNotMatch(el.attrs.class ?? '', /(^|\s)(grid|secondary|outline|contrast|striped|overflow-auto|range-ends|visually-hidden)(\s|$)/, where(el));
        assert.notEqual(el.attrs.role, 'switch', where(el));
        assert.ok(!['article', 'fieldset', 'hgroup', 'button'].includes(el.tag), where(el));
      }
      assert.deepEqual(els.filter((e) => e.tag === 'input' && inSession(e)).map((e) => e.attrs.id), ['song-file']);
    });

    test('headings: view titles are h2, card titles h3', () => {
      for (const el of els.filter(inSession)) assert.notEqual(el.tag, 'h1', where(el));
      for (const name of ['library', 'play', 'footswitch', 'bench']) {
        assert.equal(one(`${name}-title`).tag, 'h2');
        assert.equal(one(`${name}-title`).attrs.class, 'wa-heading-l');
      }
      assert.equal(one('gate-title').tag, 'h2');
      const cards = els.filter((e) => e.tag === 'wa-card' && inSession(e));
      assert.ok(cards.length >= 14, `${cards.length} cards`);
      for (const card of cards) {
        const head = card.children.filter((e) => e.attrs.slot === 'header');
        assert.deepEqual(head.map((e) => [e.tag, e.attrs.class]), [['h3', 'wa-heading-m']], where(card));
        assert.ok(!('aria-labelledby' in card.attrs), `${where(card)}: a card host has no role to name`);
      }
    });

    test('ids (DESIGN F.0 rule 3): kept and new ids exactly once, removed ids gone, nothing else', () => {
      for (const id of [...KEPT_IDS, ...NEW_IDS]) one(id);
      for (const id of REMOVED_IDS) assert.equal(byId(id).length, 0, `removed id "${id}"`);
      const known = new Set([...KEPT_IDS, ...NEW_IDS]);
      const extra = els.filter((e) => inSession(e) && 'id' in e.attrs && !known.has(e.attrs.id)).map(where);
      assert.deepEqual(extra, [], 'an id in the Session templates that the design does not list');
      assert.equal(new Set([...KEPT_IDS, ...NEW_IDS]).size, KEPT_IDS.length + NEW_IDS.length);
    });

    test('the wrappers that take `hidden` are class-less, and the Stems footer has no slot', () => {
      for (const id of ['mixer-footer', 'band-intensity-row', 'gate-get-browser-row']) {
        assert.equal(one(id).tag, 'div', id);
        assert.ok(!('class' in one(id).attrs), id);
      }
      // wa-card draws its footer bar for any child with slot="footer", hidden or not; improviser.js sets the slot.
      assert.ok(!('slot' in one('mixer-footer').attrs));
      assert.ok('hidden' in one('mixer-footer').attrs && 'hidden' in one('band-intensity-row').attrs);
      assert.equal(one('mixer-footer').parent, one('mixer-card'));
      // library-view.js hides the skipped stages of a repair or regrid job with `li.hidden`.
      const stages = els.filter((e) => e.tag === 'li' && 'data-stage' in e.attrs);
      assert.equal(stages.length, 7);
      for (const li of stages) assert.ok(hiddenAllowed(li), `${where(li)} takes \`hidden\` from JS`);
    });

    test('every custom element is closed explicitly and cue buttons are wa-buttons', () => {
      assert.doesNotMatch(html, /<wa-[\w-]+[^>]*\/>/);
      const cues = els.filter((e) => 'data-cue' in e.attrs);
      assert.deepEqual(cues.map((e) => [e.tag, e.attrs['data-cue']]), [['wa-button', 'again'], ['wa-button', 'next'], ['wa-button', 'vamp'], ['wa-button', 'out']]);
      assert.ok(cues.every((e) => inside(e, one('cue-buttons'))));
    });
  });
});
