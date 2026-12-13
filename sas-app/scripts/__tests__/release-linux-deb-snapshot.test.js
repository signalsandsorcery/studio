'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { withVerifiedLinuxDebUpload } = require('../release-linux-deb-evidence');

const original = process.env.SAS_DEBIAN_FIXTURE;
const replacement = process.env.SAS_DEBIAN_REPLACEMENT;
const work = process.env.SAS_DEBIAN_TEST_TMPDIR;
const needsFixture = { skip: process.platform !== 'linux' || process.arch !== 'x64'
  ? 'requires native Linux x64'
  : (!original || !replacement || !work) && 'requires retained Debian fixture paths and owned scratch' };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = object => Buffer.from(JSON.stringify(object));

async function setup(t, copy = true) {
  const root = await fs.mkdtemp(path.join(work, 'deb-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const scratchDir = path.join(root, 'snapshot');
  await fs.mkdir(scratchDir, { mode: 0o700 });
  const artifactName = 'signals-and-sorcery_6.0.1_amd64.deb';
  const source = path.join(root, artifactName);
  if (copy) await fs.copyFile(original, source);
  const stage = { target: 'linux-x64', studioCommit: 'a'.repeat(40) };
  const stageReceipt = json(stage);
  const identity = { ...stage, package: 'signals-and-sorcery', version: '6.0.1',
    architecture: 'amd64', name: artifactName, bytes: 437335526,
    sha256: '569da2369f2f123f6a5b81a331a33dd7a9942475bce064a68e48cbd80efa8d42',
    stageReceiptSha256: hash(stageReceipt) };
  const installedReceipt = json(identity);
  const reviewed = {
    studioCommit: identity.studioCommit, version: identity.version,
    bytes: identity.bytes, sha256: identity.sha256,
    stageReceiptSha256: identity.stageReceiptSha256, installedReceiptSha256: hash(installedReceipt),
  };
  return { source, root, identity, input: { sourceDir: root, scratchDir, artifactName,
    reviewed, stageReceipt, installedReceipt } };
}

async function replace(f) {
  const incoming = path.join(f.root, 'incoming');
  await fs.copyFile(replacement, incoming);
  await fs.rename(incoming, f.source);
}

const unexpectedUpload = () => assert.fail('Uploader called before valid admission');

test('emits the same verified fixture bytes after the original pathname is replaced', needsFixture, async t => {
  const f = await setup(t);
  const uploaded = await withVerifiedLinuxDebUpload(f.input, async (identity, source) => {
    assert.deepEqual(identity, { ...f.identity, installedReceiptSha256: f.input.reviewed.installedReceiptSha256 });
    await replace(f);
    const digest = createHash('sha256');
    let bytes = 0;
    for await (const chunk of source) {
      assert.ok(chunk.length <= 1024 * 1024);
      digest.update(chunk);
      bytes += chunk.length;
    }
    return { bytes, sha256: digest.digest('hex') };
  });
  assert.deepEqual(uploaded, { bytes: f.identity.bytes, sha256: f.identity.sha256 });
  assert.equal((await fs.stat(f.source)).size, 100750424);
  const peakKiB = process.resourceUsage().maxRSS;
  assert.ok(peakKiB < 192 * 1024, `expected bounded Linux memory, saw ${peakKiB} KiB`);
  t.diagnostic(`Node peak RSS: ${peakKiB} KiB for ${f.identity.bytes} bytes`);
  assert.deepEqual(await fs.readdir(f.input.scratchDir), []);
});

test('refuses externally supplied control or measurement before touching any pathname', async () => {
  for (const unbound of [{ measurement: {} }, { control: {} }, { bytes: 1 }, { sha256: 'a' }, { artifactBytes: Buffer.alloc(5) }]) {
    await assert.rejects(withVerifiedLinuxDebUpload(unbound, unexpectedUpload), /bound snapshot measurements/);
  }
});

test('refuses source replacement between open and admission', needsFixture, async t => {
  const f = await setup(t);
  const statfs = fs.statfs;
  t.mock.method(fs, 'statfs', async (...args) => {
    await replace(f);
    return statfs(...args);
  });
  await assert.rejects(withVerifiedLinuxDebUpload(f.input, unexpectedUpload), /source changed before admission/);
  assert.deepEqual(await fs.readdir(f.input.scratchDir), []);
});

test('refuses replacement after snapshot measurement but before admission', needsFixture, async t => {
  const f = await setup(t);
  const lstat = fs.lstat;
  t.mock.method(fs, 'lstat', async (name, ...args) => {
    if (name.endsWith(f.input.artifactName)) await replace(f);
    return lstat(name, ...args);
  });
  await assert.rejects(withVerifiedLinuxDebUpload(f.input, unexpectedUpload), /source changed before admission/);
  assert.deepEqual(await fs.readdir(f.input.scratchDir), []);
});

test('refuses a symlink source within the owned fixture directory', needsFixture, async t => {
  const f = await setup(t, false);
  await fs.copyFile(replacement, path.join(f.root, 'replacement.deb'));
  await fs.symlink('replacement.deb', f.source);
  await assert.rejects(withVerifiedLinuxDebUpload(f.input, unexpectedUpload), { code: 'ELOOP' });
});

test('refuses a matching control fixture when its reviewed byte digest differs', needsFixture, async t => {
  const f = await setup(t);
  f.input.reviewed.sha256 = 'f'.repeat(64);
  await assert.rejects(withVerifiedLinuxDebUpload(f.input, unexpectedUpload), /installer bytes/);
  assert.deepEqual(await fs.readdir(f.input.scratchDir), []);
});

test('refuses an unsupported scratch filesystem without a named-file fallback', needsFixture, async t => {
  const f = await setup(t);
  const open = fs.open;
  t.mock.method(fs, 'open', async (name, flags, ...args) => {
    if ((flags & constants.O_EXCL) !== 0) throw Object.assign(new Error(), { code: 'EOPNOTSUPP' });
    return open(name, flags, ...args);
  });
  await assert.rejects(withVerifiedLinuxDebUpload(f.input, unexpectedUpload), { code: 'EDEBSNAPSHOTUNSUPPORTED' });
  assert.deepEqual(await fs.readdir(f.input.scratchDir), []);
});

test('refuses insufficient scratch space before creating the snapshot', needsFixture, async t => {
  const f = await setup(t);
  t.mock.method(fs, 'statfs', async () => ({ bavail: 1n, bsize: 4096n }));
  await assert.rejects(withVerifiedLinuxDebUpload(f.input, unexpectedUpload), { code: 'EDEBSNAPSHOTSPACE' });
  assert.deepEqual(await fs.readdir(f.input.scratchDir), []);
});

test('refuses upload acknowledgment for a partial read', needsFixture, async t => {
  const f = await setup(t);
  await assert.rejects(withVerifiedLinuxDebUpload(f.input, async (_, source) => {
    for await (const bytes of source) {
      assert.ok(bytes.length > 0);
      break;
    }
    return 'premature acknowledgment';
  }), /did not consume the complete Debian snapshot/);
  assert.deepEqual(await fs.readdir(f.input.scratchDir), []);
});
