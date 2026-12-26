// Machine-wide browser lock in tools/pw.mjs: one Session test browser at a time across processes.
// Runs real child processes against a private lock path; launches no browser.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOLS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tools');
const PW = path.join(TOOLS, 'pw.mjs');

function tmpLock() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-lock-test-'));
  return { dir: d, lock: path.join(d, 'browser.lock') };
}

/**
 * Run a child that takes the lock, logs timestamps, holds it for `holdMs`, then releases.
 * @returns {Promise<{start: number, got: number, rel: number, code: number, stderr: string}>}
 */
function child(lock, holdMs, extraEnv = {}) {
  const src = `
    const m = await import(${JSON.stringify(PW)});
    const start = Date.now();
    const release = await m.acquireBrowserLock('test child');
    const got = Date.now();
    await new Promise((r) => setTimeout(r, ${holdMs}));
    const rel = Date.now();
    release();
    process.stdout.write(JSON.stringify({ start, got, rel }));`;
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', src], {
      env: { ...process.env, SESSION_BROWSER_LOCK: lock, ...extraEnv },
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (b) => { out += b; });
    p.stderr.on('data', (b) => { err += b; });
    p.on('close', (code) => resolve({ ...(out ? JSON.parse(out) : {}), code, stderr: err }));
  });
}

test('two processes never hold the browser lock at the same time', async () => {
  const { dir, lock } = tmpLock();
  try {
    const [a, b] = await Promise.all([child(lock, 1500), child(lock, 1500)]);
    assert.equal(a.code, 0);
    assert.equal(b.code, 0);
    const [first, second] = a.got <= b.got ? [a, b] : [b, a];
    assert.ok(second.got >= first.rel, `second took the lock at ${second.got} before the first released it at ${first.rel}`);
    assert.ok(!fs.existsSync(lock), 'lock is released after both exit');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock left by a dead process is taken over', async () => {
  const { dir, lock } = tmpLock();
  try {
    // A pid that is not running: spawn a process, wait for it to exit, reuse its pid.
    const dead = await new Promise((resolve) => {
      const p = spawn(process.execPath, ['-e', '0']);
      p.on('close', () => resolve(p.pid));
    });
    fs.mkdirSync(lock);
    const boot = Math.round((Date.now() - os.uptime() * 1000) / 60_000);
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: dead, label: 'dead', since: Date.now(), boot }));
    const r = await child(lock, 50);
    assert.equal(r.code, 0);
    assert.ok(r.got - r.start < 3000, `took ${r.got - r.start} ms`);
    assert.match(r.stderr, /stale lock/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock from before a restart is stale even if its pid is alive now', async () => {
  const { dir, lock } = tmpLock();
  try {
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'owner.json'),
      JSON.stringify({ pid: process.pid, label: 'old boot', since: 0, boot: 1 }));
    const r = await child(lock, 50);
    assert.equal(r.code, 0);
    assert.ok(r.got - r.start < 3000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the lock is re-entrant within a process and released at the last release', async () => {
  const { dir, lock } = tmpLock();
  const prev = process.env.SESSION_BROWSER_LOCK;
  process.env.SESSION_BROWSER_LOCK = lock;
  try {
    const m = await import(PW);
    const [r1, r2] = await Promise.all([m.acquireBrowserLock('a'), m.acquireBrowserLock('b')]);
    assert.ok(fs.existsSync(lock));
    assert.equal(m.browserLockStatus().pid, process.pid);
    r1();
    r1();
    assert.ok(fs.existsSync(lock), 'still held while the second user holds it');
    r2();
    assert.ok(!fs.existsSync(lock));
  } finally {
    if (prev === undefined) delete process.env.SESSION_BROWSER_LOCK;
    else process.env.SESSION_BROWSER_LOCK = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a waiting process gives up after SESSION_BROWSER_LOCK_TIMEOUT_S with a clear error', async () => {
  const { dir, lock } = tmpLock();
  try {
    const holder = child(lock, 4000);
    await new Promise((r) => setTimeout(r, 500));
    const r = await child(lock, 0, { SESSION_BROWSER_LOCK_TIMEOUT_S: '1' });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /only one Session test browser may run at a time/);
    await holder;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('both runners take the lock before they start anything, and a stopped one leaves no lock', async () => {
  const { dir, lock } = tmpLock();
  try {
    const holder = child(lock, 6000);
    while (!fs.existsSync(path.join(lock, 'owner.json'))) await new Promise((r) => setTimeout(r, 20));
    // A stand-in for Playwright: the browser runner only looks at it before it asks for the lock.
    const pw = path.join(dir, 'pw', 'node_modules', 'playwright');
    fs.mkdirSync(pw, { recursive: true });
    fs.writeFileSync(path.join(pw, 'package.json'), '{"version": "0"}');
    fs.writeFileSync(path.join(pw, 'index.js'), 'module.exports = { chromium: {} };');
    await Promise.all([['run-browser-tests.mjs', 'smoke'], ['run-engine-tests.mjs', '--engine', 'webkit', 'smoke']].map(async (args) => {
      const p = spawn(process.execPath, [path.join(TOOLS, args[0]), ...args.slice(1)], {
        env: { ...process.env, SESSION_BROWSER_LOCK: lock, S: dir, SESSION_PW: path.join(dir, 'pw') },
      });
      let err = '';
      let out = '';
      p.stdout.on('data', (b) => { out += b; });
      const closed = new Promise((resolve) => p.on('close', resolve));
      await new Promise((resolve) => p.stderr.on('data', (b) => {
        err += b;
        if (/waiting for the browser lock: held by pid \d+ \(test child\)/.test(err)) resolve(null);
      }));
      p.kill('SIGTERM');
      assert.equal(await closed, 130, args[0]);
      assert.doesNotMatch(err, /server http|webkit smoke/, args[0]);
      assert.equal(out, '', args[0]);
    }));
    assert.equal((await holder).code, 0);
    assert.ok(!fs.existsSync(lock));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
