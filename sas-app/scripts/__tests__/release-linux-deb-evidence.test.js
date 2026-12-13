'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { verifyLinuxDebEvidence } = require('../release-linux-deb-evidence');

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => Buffer.from(JSON.stringify(value));

function fixture() {
  const artifactBytes = Buffer.from('Generated Debian evidence fixture');
  const control = { Package: 'signals-and-sorcery', Version: '6.0.1', Architecture: 'amd64' };
  const stage = { target: 'linux-x64', studioCommit: 'a'.repeat(40) };
  const stageReceipt = json(stage);
  const installed = {
    ...stage,
    package: control.Package,
    version: control.Version,
    architecture: control.Architecture,
    name: 'signals-and-sorcery_6.0.1_amd64.deb',
    bytes: artifactBytes.length,
    sha256: hash(artifactBytes),
    stageReceiptSha256: hash(stageReceipt),
  };
  const installedReceipt = json(installed);
  const reviewed = {
    version: installed.version,
    studioCommit: installed.studioCommit,
    bytes: installed.bytes,
    sha256: installed.sha256,
    stageReceiptSha256: installed.stageReceiptSha256,
    installedReceiptSha256: hash(installedReceipt),
  };
  return { reviewed, stage, stageReceipt, installed, installedReceipt, control,
    artifactBytes, artifactName: installed.name };
}

function replaceReceipt(input, kind, update) {
  input[kind + 'Receipt'] = json({ ...input[kind], ...update });
  input.reviewed[kind + 'ReceiptSha256'] = hash(input[kind + 'Receipt']);
}

test('returns the exact Linux x64 Debian identity bound to both receipt digests', () => {
  const input = fixture();
  const result = verifyLinuxDebEvidence(input);
  assert.deepEqual(result, {
    ...input.installed,
    installedReceiptSha256: hash(input.installedReceipt),
  });
  assert.deepEqual(verifyLinuxDebEvidence(input), result);
});

for (const [name, change, error] of [
  ['missing reviewed identity', f => { delete f.reviewed; }, /Missing reviewed/],
  ['missing version', f => { delete f.reviewed.version; }, /version or Studio commit/],
  ['missing source', f => { delete f.reviewed.studioCommit; }, /version or Studio commit/],
  ['renamed package', f => { f.artifactName = 'studio.deb'; }, /basename/],
  ['renamed AppImage', f => { f.artifactName = f.artifactName.replace('.deb', '.AppImage'); }, /basename/],
  ['path in place of basename', f => { f.artifactName = 'dist/' + f.artifactName; }, /basename/],
  ['missing Debian control', f => { delete f.control; }, /control fields/],
  ['different Debian package', f => { f.control.Package = 'other-studio'; }, /control fields/],
  ['different Debian version', f => { f.control.Version = '6.0.2'; }, /control fields/],
  ['different Debian architecture', f => { f.control.Architecture = 'arm64'; }, /control fields/],
  ['estimated size in place of artifact bytes', f => { f.artifactBytes = f.reviewed.bytes; }, /installer bytes/],
  ['empty artifact', f => { f.artifactBytes = Buffer.alloc(0); }, /installer bytes/],
  ['different size', f => { f.reviewed.bytes += 1; }, /installer bytes/],
  ['same-sized changed bytes', f => { f.artifactBytes[0] ^= 1; }, /installer bytes/],
  ['missing stage receipt', f => { delete f.stageReceipt; }, /stage receipt bytes/],
  ['missing stage identity', f => { delete f.reviewed.stageReceiptSha256; }, /stage receipt bytes/],
  ['changed stage bytes', f => { f.stageReceipt = json({ ...f.stage, extra: true }); }, /stage receipt bytes/],
  ['different stage target with matching digest', f => replaceReceipt(f, 'stage', { target: 'darwin-arm64' }), /stage receipt.*target/],
  ['different stage source with matching digest', f => replaceReceipt(f, 'stage', { studioCommit: 'b'.repeat(40) }), /stage receipt.*Studio commit/],
  ['missing installed receipt', f => { delete f.installedReceipt; }, /installed receipt bytes/],
  ['missing installed identity', f => { delete f.reviewed.installedReceiptSha256; }, /installed receipt bytes/],
  ['changed installed bytes', f => { f.installedReceipt = Buffer.from('{}'); }, /installed receipt bytes/],
  ['estimated installed sizes', f => replaceReceipt(f, 'installed', { estimated: true }), /installed receipt.*exact/],
  ['different installed size', f => replaceReceipt(f, 'installed', { bytes: f.reviewed.bytes + 1 }), /installed receipt.*exact/],
  ['different installed artifact digest', f => replaceReceipt(f, 'installed', { sha256: 'f'.repeat(64) }), /installed receipt.*exact/],
  ['different installed source', f => replaceReceipt(f, 'installed', { studioCommit: 'b'.repeat(40) }), /installed receipt.*exact/],
  ['different installed package', f => replaceReceipt(f, 'installed', { package: 'other-studio' }), /installed receipt.*exact/],
  ['different installed version', f => replaceReceipt(f, 'installed', { version: '6.0.2' }), /installed receipt.*exact/],
  ['different installed architecture', f => replaceReceipt(f, 'installed', { architecture: 'arm64' }), /installed receipt.*exact/],
  ['different installed basename', f => replaceReceipt(f, 'installed', { name: 'studio.deb' }), /installed receipt.*exact/],
  ['different installed stage digest', f => replaceReceipt(f, 'installed', { stageReceiptSha256: 'f'.repeat(64) }), /installed receipt.*exact/],
  ['invalid receipt bytes with matching digest', f => {
    f.installedReceipt = Buffer.from([0xff]);
    f.reviewed.installedReceiptSha256 = hash(f.installedReceipt);
  }, /valid UTF-8 JSON/],
]) {
  test(`rejects ${name}`, () => {
    const input = fixture();
    change(input);
    assert.throws(() => verifyLinuxDebEvidence(input), error);
  });
}
