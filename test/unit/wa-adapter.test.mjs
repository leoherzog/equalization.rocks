// The Web Awesome adapter (js/ui/wa.js) with stand-in elements: node --test test/unit/wa-adapter.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import * as wa from '../../js/ui/wa.js';
import { createOption, readControl, readoutRow, setOptions, setProgress, setText, writeControl } from '../../js/ui/wa.js';

/** A stand-in element: attributes, children, text and the properties a test gives it. */
function fakeEl(localName, props = {}) {
  const attrs = new Map();
  return {
    localName,
    children: [],
    dataset: {},
    className: '',
    textContent: '',
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    hasAttribute(name) { return attrs.has(name); },
    removeAttribute(name) { attrs.delete(name); },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; this.replaced = (this.replaced ?? 0) + 1; },
    ...props,
  };
}
const fakeDoc = { createElement: (name) => fakeEl(name) };

describe('the module', () => {
  test('exports exactly the adapter functions', () => {
    assert.deepEqual(Object.keys(wa).sort(), ['applyInnerAria', 'createOption', 'innerControl', 'lazyTooltip', 'quietBadge',
      'readControl', 'readoutRow', 'setInnerAria', 'setOptions', 'setPressed', 'setProgress', 'setText', 'whenDefinedUnder', 'writeControl']);
  });
});

describe('readControl and writeControl', () => {
  test('wa-switch and wa-checkbox: checked, never value', () => {
    for (const tag of ['wa-switch', 'wa-checkbox']) {
      const el = fakeEl(tag, { checked: true, value: 'on' });
      assert.equal(readControl(el), true);
      writeControl(el, false);
      assert.equal(el.checked, false);
      assert.equal(el.value, 'on', 'the value is left alone');
      assert.equal(readControl(el), false);
      writeControl(el, 1);
      assert.equal(el.checked, true, 'a truthy value checks it');
    }
  });

  test('a native checkbox or radio: checked', () => {
    const box = fakeEl('input', { type: 'checkbox', checked: false, value: 'on' });
    assert.equal(readControl(box), false);
    writeControl(box, true);
    assert.equal(box.checked, true);
    assert.equal(readControl(fakeEl('input', { type: 'radio', checked: true, value: 'a' })), true);
  });

  test('wa-slider: a number both ways', () => {
    const el = fakeEl('wa-slider', { value: 0.6 });
    assert.equal(readControl(el), 0.6);
    writeControl(el, '0.25');
    assert.equal(el.value, 0.25);
    assert.equal(typeof el.value, 'number');
  });

  test('wa-select and wa-radio-group: a string, or null when nothing is selected', () => {
    for (const tag of ['wa-select', 'wa-radio-group']) {
      const el = fakeEl(tag, { value: null });
      assert.equal(readControl(el), null);
      writeControl(el, 64);
      assert.equal(el.value, '64', 'numbers are written as strings');
      assert.equal(readControl(el), '64');
      writeControl(el, '');
      assert.equal(readControl(el), '', "'' is a value of its own");
      writeControl(el, null);
      assert.equal(el.value, null);
    }
  });

  test('wa-number-input and wa-input: a string; a number is read back as a string', () => {
    const num = fakeEl('wa-number-input', { value: '30' });
    assert.equal(readControl(num), '30');
    writeControl(num, 120);
    assert.equal(num.value, '120');
    num.value = 45; // the component can hold a number after its steppers were used
    assert.equal(readControl(num), '45');
    const text = fakeEl('wa-input', { value: null });
    assert.equal(readControl(text), '', 'an empty text control reads as the empty string');
    writeControl(text, null);
    assert.equal(text.value, '');
  });

  test('a native text control: its value as a string', () => {
    const el = fakeEl('input', { type: 'text', value: 'abc' });
    assert.equal(readControl(el), 'abc');
    writeControl(el, 7);
    assert.equal(el.value, '7');
  });
});

describe('createOption and setOptions', () => {
  test('createOption makes a wa-option with a value attribute and text', () => {
    const o = createOption(fakeDoc, 2, '2 bars');
    assert.equal(o.localName, 'wa-option');
    assert.equal(o.getAttribute('value'), '2');
    assert.equal(o.textContent, '2 bars');
    assert.equal(o.hasAttribute('disabled'), false);
    assert.equal(createOption(fakeDoc, '', 'System default').getAttribute('value'), '', "'' is a valid value");
    assert.equal(createOption(fakeDoc, 'x', 'X', { disabled: true }).hasAttribute('disabled'), true);
  });

  /** A stand-in wa-select that records every value assignment. */
  function fakeSelect(value = null) {
    const writes = [];
    const el = fakeEl('wa-select', { ownerDocument: fakeDoc, updateComplete: Promise.resolve() });
    let v = value;
    Object.defineProperty(el, 'value', { get: () => v, set: (x) => { v = x; writes.push(x); } });
    el.writes = writes;
    return el;
  }
  const items = [{ value: '', label: 'System default' }, { value: 'a', label: 'Speakers' }, { value: 'b', label: 'Headphones', disabled: true }];

  test('it replaces the options, selects the value, and assigns it again after the select has rendered', async () => {
    const sel = fakeSelect();
    const got = await setOptions(sel, items, 'a');
    assert.equal(got, 'a');
    assert.deepEqual(sel.children.map((o) => [o.getAttribute('value'), o.textContent, o.hasAttribute('disabled')]),
      [['', 'System default', false], ['a', 'Speakers', false], ['b', 'Headphones', true]]);
    assert.deepEqual(sel.writes, ['a', 'a'], 'at once, and after updateComplete');
  });

  test('unchanged items are not written to the DOM again', async () => {
    const sel = fakeSelect();
    await setOptions(sel, items, 'a');
    await setOptions(sel, items.map((i) => ({ ...i })), '');
    assert.equal(sel.replaced, 1);
    assert.equal(sel.value, '');
    await setOptions(sel, [...items, { value: 'c', label: 'New' }], 'c');
    assert.equal(sel.replaced, 2);
    assert.equal(sel.value, 'c');
  });

  test('without a value the current one is kept while it still exists; else the first item', async () => {
    const sel = fakeSelect('a');
    assert.equal(await setOptions(sel, items), 'a');
    assert.equal(await setOptions(sel, [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }]), 'x');
    assert.equal(await setOptions(sel, items, 'not-there'), '', 'an unknown value falls back to the first item');
    assert.equal(await setOptions(fakeSelect(), []), null, 'no items: nothing selected');
  });

  test('values are compared as strings', async () => {
    const sel = fakeSelect();
    assert.equal(await setOptions(sel, [{ value: 1, label: '1 bar' }, { value: 2, label: '2 bars' }], 2), '2');
  });
});

describe('setProgress', () => {
  test('a fraction becomes 0 to 100 and the bar is exposed', () => {
    const bar = fakeEl('wa-progress-bar');
    bar.setAttribute('aria-hidden', 'true');
    setProgress(bar, 0.25);
    assert.equal(bar.value, 25);
    assert.equal(bar.indeterminate, false);
    assert.equal(bar.hasAttribute('aria-hidden'), false);
    setProgress(bar, 3);
    assert.equal(bar.value, 100, 'clamped');
    setProgress(bar, -1);
    assert.equal(bar.value, 0);
  });

  test('null is indeterminate and hidden from assistive technology', () => {
    const bar = fakeEl('wa-progress-bar', { value: 40 });
    setProgress(bar, null);
    assert.equal(bar.indeterminate, true);
    assert.equal(bar.getAttribute('aria-hidden'), 'true');
    assert.equal(bar.value, 40, 'the last value is left alone');
    setProgress(bar, 0);
    assert.equal(bar.indeterminate, false);
    assert.equal(bar.hasAttribute('aria-hidden'), false);
  });
});

describe('setText and readoutRow', () => {
  test('setText writes only when the text differs', () => {
    let writes = 0;
    let text = 'a';
    const el = { get textContent() { return text; }, set textContent(v) { text = v; writes++; } };
    setText(el, 'a');
    assert.equal(writes, 0);
    setText(el, 'b');
    setText(el, 'b');
    assert.equal(writes, 1);
    assert.equal(text, 'b');
  });

  test('readoutRow builds a term and a value in a split row', () => {
    const row = readoutRow(fakeDoc, 'Tempo', '120 BPM');
    assert.equal(row.localName, 'div');
    assert.equal(row.className, 'wa-split');
    assert.deepEqual(row.children.map((c) => [c.localName, c.className, c.textContent]), [['dt', 'wa-caption-m', 'Tempo'], ['dd', '', '120 BPM']]);
  });
});
