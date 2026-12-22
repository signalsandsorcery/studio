'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { privateReleaseStep } = require('../private-release-step');
const { assertStagePath, regular, sha256 } = require('../stage-files');

const folder = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sas-step-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('an absent step is null; a present one is loaded; a broken one is not mistaken for an absent one', (t) => {
  const dir = folder(t);
  assert.equal(privateReleaseStep('step', dir), null);
  fs.writeFileSync(path.join(dir, 'step.js'), 'module.exports = { ran: true };');
  assert.deepEqual(privateReleaseStep('step', dir), { ran: true });
  fs.writeFileSync(path.join(dir, 'broken.js'), "require('./not-there');");
  assert.throws(() => privateReleaseStep('broken', dir), { code: 'MODULE_NOT_FOUND' });
});

test('the file helpers: real files only, and never through a link or outside the root', (t) => {
  const dir = folder(t);
  fs.writeFileSync(path.join(dir, 'a'), 'abc');
  fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'link'));
  fs.symlinkSync(dir, path.join(dir, 'loop'));
  assert.equal(sha256(regular(path.join(dir, 'a'))), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.throws(() => regular(path.join(dir, 'link')), /Required regular file/);
  assert.throws(() => regular(dir), /Required regular file/);
  assert.doesNotThrow(() => assertStagePath(dir, path.join(dir, 'new', 'file')));
  assert.throws(() => assertStagePath(dir, path.join(dir, 'loop', 'a')), /is a symlink/);
  assert.throws(() => assertStagePath(dir, path.dirname(dir)), /escapes app root/);
});
