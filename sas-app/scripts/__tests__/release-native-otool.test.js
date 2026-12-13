'use strict';
/* eslint-disable @typescript-eslint/no-var-requires -- CommonJS script */
// node --test: release-native-signing's otool step on Electron's helper names. otool reads a path that ends in "(...)"
// as archive(member), so "Signals & Sorcery Helper (GPU)" could not be inspected and verifyPackaged failed the release.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const signing = require('../release-native-signing');

const LISTING = (name) => `${name}:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1.0.0)\n`;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sas-otool-test-'));
}

test('a helper name ending in "(GPU)" reaches otool as a plain-named link to the same file, removed afterwards', () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'Signals & Sorcery Helper (GPU)');
    fs.writeFileSync(file, 'binary');
    let seen = null;
    const run = (cmd, args) => {
      assert.equal(cmd, 'otool');
      assert.equal(args[0], '-L');
      seen = args[1];
      assert.ok(!/\)$/.test(seen), `otool got a name ending in ")": ${seen}`);
      assert.equal(fs.realpathSync(seen), fs.realpathSync(file));
      return LISTING(seen);
    };
    assert.deepEqual(signing.otoolDependencies(file, run), ['/usr/lib/libSystem.B.dylib']);
    assert.ok(seen && !fs.existsSync(path.dirname(seen)), 'the temp link dir is removed');
    assert.ok(fs.existsSync(file), 'the inspected file is untouched');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a plain name (and a parenthesis earlier in the path) goes to otool unchanged', () => {
  for (const file of ['/Applications/X.app/Contents/MacOS/Signals & Sorcery', '/tmp/a (b)/Contents/MacOS/App']) {
    const calls = [];
    const run = (cmd, args) => {
      calls.push(args[1]);
      return LISTING(args[1]);
    };
    assert.deepEqual(signing.otoolDependencies(file, run), ['/usr/lib/libSystem.B.dylib']);
    assert.deepEqual(calls, [file]);
  }
});

test('the temp link dir is removed when otool fails', () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'Signals & Sorcery Helper (Renderer)');
    fs.writeFileSync(file, 'binary');
    let seen = null;
    const run = (cmd, args) => {
      seen = args[1];
      throw new Error('otool failed');
    };
    assert.throws(() => signing.otoolDependencies(file, run), /otool failed/);
    assert.ok(seen && !fs.existsSync(path.dirname(seen)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('real otool: the raw call fails on "Helper (GPU)", otoolDependencies reads it', { skip: process.platform !== 'darwin' }, () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'Signals & Sorcery Helper (GPU)');
    fs.copyFileSync('/bin/ls', file);
    assert.throws(() => signing.command('otool', ['-L', file]), /otool/);
    const deps = signing.otoolDependencies(file);
    assert.ok(deps.some((d) => d.startsWith('/usr/lib/')), `deps: ${deps.join(', ')}`);
    assert.ok(!deps.some((d) => d.includes(dir)), 'the header line is not a dependency');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
