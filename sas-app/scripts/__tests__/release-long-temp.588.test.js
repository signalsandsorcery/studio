'use strict';
// #588: every temporary path handed to gcloud is a long path. On Windows TEMP can be an 8.3 short form
// (C:\Users\STEVEH~1\...), which gcloud's local-path matching cannot resolve ("matched no objects or files").
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { longTempDir } = require('../release-manifest-coordination');

// The native realpath, so the fixtures' own base is long even where TEMP itself is an 8.3 short form.
const scratch = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'long-temp-588-')));

test('on Windows a short-form tmpdir is resolved to its long form (a link standing in for the 8.3 name)', () => {
  const root = scratch();
  try {
    const long = path.join(root, 'Long User Name', 'Temp');
    fs.mkdirSync(long, { recursive: true });
    // Not an 8.3-shaped name: with 8.3 generation on, NTFS already made the real LONGUS~1 alias.
    const short = path.join(root, 'SHORTALIAS');
    fs.symlinkSync(path.join(root, 'Long User Name'), short, 'junction');
    const dir = longTempDir('studio-windows-publish-', { tmpdir: path.join(short, 'Temp'), platform: 'win32' });
    assert.equal(path.dirname(dir), long);
    assert.ok(!dir.includes('SHORTALIAS'), dir);
    assert.ok(path.basename(dir).startsWith('studio-windows-publish-'));
    assert.ok(fs.statSync(dir).isDirectory());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('elsewhere the directory is used as created (no resolution asked of the OS)', () => {
  const root = scratch();
  try {
    let asked = false;
    const dir = longTempDir('x-', { tmpdir: root, platform: 'linux', realpath: () => { asked = true; return 'no'; } });
    assert.equal(path.dirname(dir), root);
    assert.equal(asked, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the Windows publish and the manifest/docs writes take their temporary dirs from longTempDir', () => {
  for (const [file, prefixes] of [
    ['release-platform-windows.js', ['studio-windows-publish-']],
    ['release-manifest-coordination.js', ['release-manifest-', 'release-docs-']],
  ]) {
    const script = path.join(__dirname, '..', file);
    // The public repository leaves the Windows publish out (README, "Installer builds"): nothing to read there.
    if (file === 'release-platform-windows.js' && !fs.existsSync(script)) continue;
    const source = fs.readFileSync(script, 'utf8');
    for (const prefix of prefixes) assert.match(source, new RegExp(`longTempDir\\('${prefix}'\\)`), `${file}: ${prefix}`);
    assert.doesNotMatch(source, /mkdtemp(Sync)?\(path\.join\(os\.tmpdir\(\)/, `${file} creates a temp dir under the raw tmpdir`);
  }
});

// The real thing, on a Windows runner: ask Windows for the 8.3 name of a fresh directory and hand that in as TEMP.
test('Windows: a real 8.3 short TEMP resolves to the long path', { skip: process.platform !== 'win32' && 'Windows only' }, t => {
  const root = scratch();
  try {
    const long = path.join(root, 'Long Directory Name For 588');
    fs.mkdirSync(long);
    // Verbatim, so Node does not re-quote the command for cmd; /s strips only the outer pair of quotes.
    const out = execFileSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${long}") do @echo %~sI"`],
      { encoding: 'utf8', windowsVerbatimArguments: true });
    const short = out.trim().replace(/^"|"$/g, '').replace(/\\+$/, '');
    if (!short.includes('~')) {
      // 8.3 names are disabled on this volume (fsutil 8dot3name): nothing to resolve, and nothing to prove here.
      t.skip(`no 8.3 name on this volume (cmd gave ${short})`);
      return;
    }
    const dir = longTempDir('studio-windows-publish-', { tmpdir: short });
    assert.equal(path.dirname(dir).toLowerCase(), long.toLowerCase());
    assert.ok(!dir.includes('~'), dir);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
