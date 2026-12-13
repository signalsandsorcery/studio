'use strict';
/* eslint-disable @typescript-eslint/no-var-requires -- CommonJS script */
// node --test: scripts/ensure-electron.js. Electron >= 42 downloads its binary lazily; a fresh tree without network
// must fail fast with a message that says what to run, never hang or half-succeed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const e = require('../ensure-electron');

function fakeElectron({ version = '45.5.0', dist = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ensure-electron-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'electron', version }));
  fs.writeFileSync(path.join(dir, 'install.js'), '');
  if (dist) {
    const exe = path.join(dir, 'dist', e.platformPath());
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, '');
    fs.writeFileSync(path.join(dir, 'dist', 'version'), version);
    fs.writeFileSync(path.join(dir, 'path.txt'), e.platformPath());
  }
  return dir;
}
const quiet = () => {};

test('present: no download is attempted', () => {
  const dir = fakeElectron({ dist: true });
  try {
    let spawned = 0;
    const r = e.ensureElectron({ electronDir: dir, spawn: () => { spawned++; return { status: 0 }; }, log: quiet });
    assert.strictEqual(r.installed, true);
    assert.strictEqual(spawned, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a stale dist (another version) counts as missing, like electron\'s own isInstalled()', () => {
  const dir = fakeElectron({ dist: true });
  try {
    fs.writeFileSync(path.join(dir, 'dist', 'version'), '30.5.1');
    assert.strictEqual(e.electronStatus(dir).installed, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('missing and the installer fails (offline): a clear error naming the fix, bounded by the timeout', () => {
  const dir = fakeElectron();
  try {
    let opts;
    assert.throws(
      () => e.ensureElectron({ electronDir: dir, timeoutMs: 1234, spawn: (_c, _a, o) => { opts = o; return { status: 1 }; }, log: quiet }),
      (err) => /the installer exited 1/.test(err.message) && /Electron 45\.5\.0's binary is missing from .*dist/.test(err.message) && /node scripts\/ensure-electron\.js/.test(err.message),
    );
    assert.strictEqual(opts.timeout, 1234);
    assert.strictEqual(opts.killSignal, 'SIGKILL');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('missing and the download hangs: the timeout kills it and says so', () => {
  const dir = fakeElectron();
  try {
    assert.throws(
      () => e.ensureElectron({ electronDir: dir, timeoutMs: 50, spawn: () => ({ status: null, signal: 'SIGKILL', error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }) }), log: quiet }),
      /did not finish in 50 ms\. Electron 45\.5\.0's binary is missing/,
    );
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an installer that exits 0 without leaving the binary is still a failure', () => {
  const dir = fakeElectron();
  try {
    assert.throws(() => e.ensureElectron({ electronDir: dir, spawn: () => ({ status: 0 }), log: quiet }), /binary is missing/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the platform executable matches electron\'s install.js', () => {
  assert.strictEqual(e.platformPath('darwin'), 'Electron.app/Contents/MacOS/Electron');
  assert.strictEqual(e.platformPath('win32'), 'electron.exe');
  assert.strictEqual(e.platformPath('linux'), 'electron');
});
