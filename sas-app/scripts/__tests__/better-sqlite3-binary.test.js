'use strict';
/* eslint-disable @typescript-eslint/no-var-requires -- CommonJS script */
// node --test: which better-sqlite3 addon each caller picks (scripts/better-sqlite3-binary.js), against better-sqlite3
// 13's own lib/binding.js order, plus the Node-API floor.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const b = require('../better-sqlite3-binary');

const DIR = '/pkg/better-sqlite3';
const DEBUG = path.join(DIR, 'build', 'Debug', 'better_sqlite3.node');
const RELEASE = path.join(DIR, 'build', 'Release', 'better_sqlite3.node');
const pre = (name) => path.join(DIR, 'prebuilds', name);
const only = (...files) => (p) => files.includes(p);

test('a compiled build/Debug wins, then build/Release, then the prebuild (better-sqlite3 13 order)', () => {
  const t = { platform: 'darwin', arch: 'arm64' };
  const all = [DEBUG, RELEASE, pre('darwin-arm64.node')];
  assert.strictEqual(b.betterSqliteBinary(DIR, { ...t, existsSync: only(...all) }), DEBUG);
  assert.strictEqual(b.betterSqliteBinary(DIR, { ...t, existsSync: only(RELEASE, pre('darwin-arm64.node')) }), RELEASE);
  assert.strictEqual(b.betterSqliteBinary(DIR, { ...t, existsSync: only(pre('darwin-arm64.node')) }), pre('darwin-arm64.node'));
  assert.deepStrictEqual(b.candidates(DIR, t), all);
});

test('the prebuild is the target\'s own: never another platform\'s or arch\'s file', () => {
  const every = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'linuxmusl-arm64', 'linuxmusl-x64', 'win32-arm64', 'win32-x64'].map((n) => pre(`${n}.node`));
  const exists = only(...every);
  assert.strictEqual(b.betterSqliteBinary(DIR, { platform: 'darwin', arch: 'arm64', existsSync: exists }), pre('darwin-arm64.node'));
  assert.strictEqual(b.betterSqliteBinary(DIR, { platform: 'darwin', arch: 'x64', existsSync: exists }), pre('darwin-x64.node'));
  assert.strictEqual(b.betterSqliteBinary(DIR, { platform: 'win32', arch: 'x64', existsSync: exists }), pre('win32-x64.node'));
  assert.strictEqual(b.betterSqliteBinary(DIR, { platform: 'linux', arch: 'x64', existsSync: exists }), pre('linux-x64.node'));
  assert.strictEqual(b.betterSqliteBinary(DIR, { platform: 'linux', arch: 'x64', musl: true, existsSync: exists }), pre('linuxmusl-x64.node'));
  assert.strictEqual(b.prebuildName({ platform: 'freebsd', arch: 'x64' }), null);
  assert.strictEqual(b.prebuildName({ platform: 'darwin', arch: 'ia32' }), null);
});

test('null when nothing exists (the caller decides: rebuild-electron throws, the jest shim falls back)', () => {
  assert.strictEqual(b.betterSqliteBinary(DIR, { platform: 'darwin', arch: 'arm64', existsSync: () => false }), null);
  assert.strictEqual(b.betterSqliteBinary(DIR, { platform: 'freebsd', arch: 'x64', existsSync: only(pre('linux-x64.node')) }), null);
});

test('this tree: the file the real better-sqlite3 loads on this machine', () => {
  const dir = path.dirname(require.resolve('better-sqlite3/package.json', { paths: [path.join(__dirname, '..', '..')] }));
  const got = b.betterSqliteBinary(dir, { musl: b.isMuslLinux() });
  assert.ok(got && fs.existsSync(got), `no binary found in ${dir}`);
  const { getPrebuildPath } = require(path.join(dir, 'lib', 'binding.js'));
  const compiled = [DEBUG, RELEASE].map((p) => p.replace(DIR, dir)).find((p) => fs.existsSync(p));
  assert.strictEqual(got, compiled || getPrebuildPath());
});

test('Node-API floor: 10 passes, 9 (Node 20, Node 22 before 22.14) is refused with the reason', () => {
  assert.doesNotThrow(() => b.assertNodeApi('10', 'v22.14.0'));
  assert.doesNotThrow(() => b.assertNodeApi('11', 'v24.0.0'));
  assert.throws(() => b.assertNodeApi('9', 'v22.13.1'), /Node-API 10 \(Node >= 22\.14\.0\); this is Node v22\.13\.1 \(Node-API 9\)/);
  assert.throws(() => b.assertNodeApi('', 'v12.0.0'), /Node-API 10/);
});
