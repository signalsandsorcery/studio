'use strict';
// S-871 #155: the release smoke's scratch path. release-candidate.js used mkdtemp(os.tmpdir()), a /var/folders symlink
// spelling that release-smoke-sandbox.privateAncestors refuses ("Unsafe scratch ancestry", Mac A's build-only run).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sandbox = require('../release-smoke-sandbox');

const roots = [];
function temp() { const root = fs.mkdtempSync('/private/tmp/sas-scratch-unit-'); roots.push(root); return root; }
test.after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
const read = file => fs.readFileSync(path.join(__dirname, '..', '..', file), 'utf8');

test('the default smoke scratch is canonical, private, under /private/tmp, and passes privateAncestors', () => {
  assert.equal(sandbox.SMOKE_SCRATCH_BASE, '/private/tmp');
  const dir = sandbox.smokeScratch('sas-release-smoke-'); roots.push(dir);
  assert.equal(fs.realpathSync(dir), dir);
  assert.match(dir, /^\/private\/tmp\/sas-release-smoke-[A-Za-z0-9]{6}$/);
  assert.equal(fs.lstatSync(dir).mode & 0o777, 0o700);
  assert.doesNotThrow(() => sandbox.privateAncestors(dir));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a symlinked base comes out canonical (realpath), so privateAncestors sees real directories', () => {
  const root = temp();
  fs.mkdirSync(path.join(root, 'real'), { mode: 0o700 });
  fs.symlinkSync(path.join(root, 'real'), path.join(root, 'link'));
  assert.equal(sandbox.smokeScratchParent(path.join(root, 'link')), path.join(root, 'real'));
  const dir = sandbox.smokeScratch('sas-release-smoke-', { base: path.join(root, 'link') });
  assert.equal(path.dirname(dir), path.join(root, 'real'));
  assert.doesNotThrow(() => sandbox.privateAncestors(dir));
  // The uncanonical spelling of the same directory is what privateAncestors refuses.
  assert.throws(() => sandbox.privateAncestors(path.join(root, 'link', path.basename(dir))), /real directory/);
});

test('the /var/folders spelling of os.tmpdir() comes out under /private/var/folders', { skip: !fs.existsSync('/var/folders') || fs.realpathSync('/var') !== '/private/var' }, () => {
  assert.equal(sandbox.smokeScratchParent('/var/folders'), '/private/var/folders');
  const t = os.tmpdir();
  if (t.startsWith('/var/folders/')) assert.equal(sandbox.smokeScratchParent(t), '/private' + t.replace(/\/$/, ''));
});

test('the macOS per-user temp dir is refused even canonical (0755 parent), and the refused dir is removed', (t) => {
  const tmp = os.tmpdir();
  if (!tmp.startsWith('/var/folders/') && !tmp.startsWith('/private/var/folders/')) return t.skip('TMPDIR is not the per-user /var/folders temp dir');
  const canonical = fs.realpathSync(tmp);
  const userDir = path.dirname(canonical);
  if ((fs.lstatSync(userDir).mode & 0o077) === 0) return t.skip(`${userDir} is already private`);
  const before = new Set(fs.readdirSync(canonical).filter(n => n.startsWith('sas-scratch-refused-')));
  assert.throws(() => sandbox.smokeScratch('sas-scratch-refused-', { base: tmp }), /privately owned/);
  assert.deepEqual(fs.readdirSync(canonical).filter(n => n.startsWith('sas-scratch-refused-') && !before.has(n)), []);
});

test('exact names are created exclusively, prefixes must be plain names', () => {
  const root = temp();
  const dir = sandbox.smokeScratch('sas-smoke-controls-' + 'a'.repeat(32), { base: root, exact: true });
  assert.equal(dir, path.join(root, 'sas-smoke-controls-' + 'a'.repeat(32)));
  assert.equal(fs.lstatSync(dir).mode & 0o777, 0o700);
  assert.throws(() => sandbox.smokeScratch('sas-smoke-controls-' + 'a'.repeat(32), { base: root, exact: true }), /EEXIST/);
  for (const bad of ['../x', 'a/b', '', undefined]) assert.throws(() => sandbox.smokeScratch(bad, { base: root }), /plain name/);
});

test('release-candidate.js and the controls driver build their scratch with smokeScratch, never os.tmpdir()', () => {
  const candidate = read('scripts/release-candidate.js');
  assert.match(candidate, /const scratch = require\('\.\/release-smoke-sandbox'\)\.smokeScratch\('sas-release-smoke-'\);/);
  assert.doesNotMatch(candidate, /tmpdir\(\)/);
  const driver = read('scripts/release-smoke-sandbox-review.js');
  assert.match(driver, /const root = require\('\.\/release-smoke-sandbox'\)\.smokeScratch\(`sas-smoke-controls-\$\{id\}`, \{ exact: true \}\);/);
  assert.doesNotMatch(driver, /privateDir\(`\/private\/tmp\/sas-smoke-controls-/);
});
