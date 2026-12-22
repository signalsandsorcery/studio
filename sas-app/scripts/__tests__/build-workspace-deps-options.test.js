'use strict';
/**
 * The options of scripts/build-workspace-deps.js, answered before anything is installed. The script runs from a folder
 * that holds no packages, so a version that ignores an option fails on a missing package and installs nothing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.resolve(__dirname, '../../../scripts/build-workspace-deps.js');

function run(options, node = '>=1.0.0') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-deps-'));
  try {
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.mkdirSync(path.join(root, 'sas-app'));
    fs.copyFileSync(SCRIPT, path.join(root, 'scripts/build-workspace-deps.js'));
    fs.writeFileSync(path.join(root, 'sas-app/package.json'), JSON.stringify({ engines: { node } }));
    return spawnSync(process.execPath, [path.join(root, 'scripts/build-workspace-deps.js'), ...options], {
      encoding: 'utf8',
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

for (const option of ['--help', '-h']) {
  test(`${option} prints the usage and does nothing else`, () => {
    const r = run([option, '--in-tree']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^Usage: node scripts\/build-workspace-deps\.js/);
    assert.equal(r.stderr, '');
  });
}

test('an unknown option is refused', () => {
  const r = run(['--intree']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown option --intree/);
});

test('a Node older than the app needs is refused, naming both versions', () => {
  const r = run(['--in-tree'], '>=9999.1.0');
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes(`Node 9999.1.0 or later is needed; this is ${process.versions.node}`), r.stderr);
});

test('a known option goes on to the packages', () => {
  const r = run(['--in-tree']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cannot read sas-plugin-sdk\/package\.json/);
});
