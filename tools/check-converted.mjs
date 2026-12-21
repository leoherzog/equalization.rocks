#!/usr/bin/env node
// Static checks for the script files of Session Musician once they are converted to Web Awesome.
//
//   node tools/check-converted.mjs <files…>        exit 1 with file:line on any hit
//
// It catches the mistakes that are easy to make and hard to see in a browser run: building markup from
// strings, selectors and helpers that only match the old native controls, and lookups of ids that the page no
// longer has. test/unit/dom-rules.test.mjs runs it over js/, workers/ and worklets/.
//
// Comments are not checked. Every rule reads a "code view" of the file in which comments are replaced by
// spaces (newlines stay, so line numbers hold): a comment may name an old id or an old framework to explain
// something, and files that were not rewritten keep theirs byte for byte.

import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

/** Characters before a '/' that make it start a regular expression rather than divide. */
const REGEX_AFTER = new Set([...'(,=:[!&|?{};+-*%<>~^']);
/** Words before a '/' that make it start a regular expression. */
const REGEX_AFTER_WORD = /(?:^|[^\w$.])(?:return|typeof|case|in|of|do|else|void|delete|throw|new|yield|await)$/;

/**
 * The code view of a script: `//` and block comments replaced by spaces, everything else unchanged. Strings,
 * template literals (with nested `${ }`) and regular expression literals are stepped over, so a `//` inside
 * 'https://…' or a quote inside a comment does not confuse it.
 * @param {string} src
 * @returns {string} same length and same line breaks as `src`
 */
export function blankComments(src) {
  const out = src.split('');
  const n = src.length;
  /** Depth of `{` inside each open template substitution; the top entry is the innermost. */
  const braces = [];
  let i = 0;
  /** Last character of code that is not white space, and the code before the current position, for the '/' rule. */
  let prev = '';
  let prevEnd = 0;

  const skipString = (/** @type {string} */ quote) => {
    i++;
    while (i < n && src[i] !== quote && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
    i++;
  };
  /** Step over template text from just after a backtick or a closing `}`; stops after the closing backtick or `${`. */
  const skipTemplate = () => {
    while (i < n) {
      if (src[i] === '\\') {
        i += 2;
      } else if (src[i] === '`') {
        i++;
        return;
      } else if (src[i] === '$' && src[i + 1] === '{') {
        i += 2;
        braces.push(0);
        return;
      } else {
        i++;
      }
    }
  };
  const skipRegex = () => {
    i++;
    let inClass = false;
    while (i < n && src[i] !== '\n') {
      if (src[i] === '\\') {
        i += 2;
        continue;
      }
      if (src[i] === '[') inClass = true;
      else if (src[i] === ']') inClass = false;
      else if (src[i] === '/' && !inClass) break;
      i++;
    }
    i++;
    while (i < n && /[a-z]/.test(src[i])) i++;
  };
  const regexAllowed = () => prev === '' || REGEX_AFTER.has(prev) || REGEX_AFTER_WORD.test(src.slice(Math.max(0, prevEnd - 12), prevEnd));

  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') out[i++] = ' ';
      continue;
    }
    if (c === '/' && d === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      for (; i < stop; i++) if (src[i] !== '\n') out[i] = ' ';
      continue;
    }
    if (c === "'" || c === '"') {
      skipString(c);
    } else if (c === '`') {
      i++;
      skipTemplate();
    } else if (c === '/' && regexAllowed()) {
      skipRegex();
    } else if (c === '{' && braces.length) {
      braces[braces.length - 1]++;
      i++;
    } else if (c === '}' && braces.length) {
      if (braces[braces.length - 1] === 0) {
        braces.pop();
        i++;
        skipTemplate();
      } else {
        braces[braces.length - 1]--;
        i++;
      }
    } else {
      i++;
      if (/\s/.test(c)) continue;
    }
    prev = src[i - 1] ?? '';
    prevEnd = i;
  }
  return out.join('');
}

/** Text rules: [pattern, what is wrong]. Each runs on the code view, line by line. */
const TEXT_RULES = [
  [/\b(?:innerHTML|outerHTML|insertAdjacentHTML|DOMParser|setHTML)\b|\bdocument\.write\b/,
    'builds markup from a string; use createElement, textContent and component properties'],
  [/\bnew\s+Option\s*\(/, 'new Option(): a wa-select ignores <option>; use createOption or setOptions from js/ui/wa.js'],
  [/['"`]button\[/, "a selector that starts with button[: the buttons are wa-button hosts; name the tag, e.g. 'wa-button[data-action]'"],
  [/femto/i, 'names the old CSS framework'],
  [/addEventListener\(\s*['"`]hashchange['"`]/, 'listens for hashchange; tabs.js owns the hash (use onRoute or onViewChange)'],
  [/querySelector(?:All)?\(\s*['"`]dialog\b/, "looks up a native dialog; the dialogs are wa-dialog elements"],
  [/\b(?:b|btn|button|\w+(?:Btn|Button))\s*\??\.\s*(?:setAttribute|toggleAttribute)\(\s*['"`]aria-busy['"`]|\b(?:b|btn|button|\w+(?:Btn|Button))\s*\??\.\s*ariaBusy\s*=/,
    'sets aria-busy on a button; a wa-button shows work with its `loading` property or a wa-spinner'],
];

/**
 * The exact shapes of the ids made at run time (one per row, song or job), which index.html never has. Only these
 * are skipped: a static id that shares a prefix (import-jobs, song-file, section-list) is still checked, so a
 * typo or a rename of it is caught.
 */
const RUNTIME_ID = /^(?:section-\d+|selftest-row-\d+|import-job-\d+|song-[0-9a-f]{16}|fs-(?:action|bind|cue|dev)-[\w-]+|mix-(?:level|mute|name|solo|vol)-[\w-]+)$/;

/** Every id of index.html: the document, both Session templates and the row templates inside them. */
export function pageIds(html = readFileSync(resolve(ROOT, 'index.html'), 'utf8')) {
  return new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
}

const STRING = String.raw`(?:'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|` + '`((?:[^`\\\\]|\\\\.)*)`)';
/** getElementById('x') and the local shorthand $('x'): the whole string is the id. */
const ID_CALL = new RegExp(String.raw`(?:\bgetElementById|(?<![\w$.])\$)\(\s*${STRING}\s*[,)]`, 'g');
/** querySelector('…'), querySelectorAll, closest and matches: each #id token in the string is an id. */
const SELECTOR_CALL = new RegExp(String.raw`\b(?:querySelector(?:All)?|closest|matches)\(\s*${STRING}`, 'g');
const ID_TOKEN = /#((?:[\w-]|\\.)+)/g;

/**
 * Check one script.
 * @param {string} src the file's text
 * @param {Set<string>} ids the ids of index.html
 * @returns {{ line: number, message: string }[]}
 */
export function checkSource(src, ids) {
  const code = blankComments(src);
  const hits = [];
  const lineOf = (/** @type {number} */ index) => code.slice(0, index).split('\n').length;
  code.split('\n').forEach((text, i) => {
    for (const [pattern, message] of TEXT_RULES) if (pattern.test(text)) hits.push({ line: i + 1, message });
  });
  const claim = (/** @type {string} */ id, /** @type {number} */ index, /** @type {string} */ how) => {
    // An id built with a template substitution cannot be read here, and run-time ids are not in the page.
    if (id.includes('${') || ids.has(id) || RUNTIME_ID.test(id)) return;
    hits.push({ line: lineOf(index), message: `${how} names #${id}, which index.html does not have` });
  };
  for (const m of code.matchAll(ID_CALL)) {
    const id = m[1] ?? m[2] ?? m[3] ?? '';
    if (id && !id.includes('${')) claim(id, m.index, 'an id lookup');
  }
  for (const m of code.matchAll(SELECTOR_CALL)) {
    const selector = m[1] ?? m[2] ?? m[3] ?? '';
    // Text inside a substitution is script, not selector text.
    // Nor is an attribute value an id claim: a[href="#session/bench"] names a route.
    const plain = selector.replace(/\$\{[^}]*\}/g, '${}').replace(/\[[^\]]*\]/g, '[]');
    for (const t of plain.matchAll(ID_TOKEN)) {
      const rest = plain.slice(t.index + t[0].length);
      if (rest.startsWith('${')) continue; // '#prefix-${n}': built at run time
      claim(t[1].replace(/\\(.)/g, '$1'), m.index, 'a selector');
    }
  }
  return hits.sort((a, b) => a.line - b.line);
}

/**
 * Check files.
 * @param {string[]} files paths, absolute or relative to the working directory
 * @returns {string[]} one "file:line: message" per hit
 */
export function checkFiles(files) {
  const ids = pageIds();
  const out = [];
  for (const file of files) {
    const abs = resolve(file);
    const name = relative(ROOT, abs) || file;
    for (const hit of checkSource(readFileSync(abs, 'utf8'), ids)) out.push(`${name}:${hit.line}: ${hit.message}`);
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error('usage: node tools/check-converted.mjs <files…>');
    process.exit(2);
  }
  const hits = checkFiles(files);
  for (const hit of hits) console.error(hit);
  if (hits.length) {
    console.error(`${hits.length} problem${hits.length === 1 ? '' : 's'} in ${files.length} file${files.length === 1 ? '' : 's'}`);
    process.exit(1);
  }
  console.log(`check-converted: ${files.length} file${files.length === 1 ? '' : 's'} clean`);
}
