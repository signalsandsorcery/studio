'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ReleaseManager } = require('../release');
const contract = require('../rust-release-contract');
const publication = require('../release-publication');

const linuxOnly = { skip: process.platform !== 'linux' };
const version = '7.0.1';
const bucket = 'fixture-bucket';
const basename = 'signals-and-sorcery_7.0.1_amd64.deb';

function snapshot(root, dir = root) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
    .flatMap(entry => {
      const name = path.join(dir, entry.name);
      const relative = path.relative(root, name);
      return entry.isDirectory()
        ? [[relative, 'directory'], ...snapshot(root, name)]
        : [[relative, fs.readFileSync(name)]];
    });
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'linux-release-admission-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const docs = path.join(root, 'docs');
  const effects = [];
  const forbid = name => () => {
    effects.push(name);
    assert.fail(`Unexpected Linux release effect: ${name}`);
  };
  const manager = new ReleaseManager({
    docsRepoPath: docs,
    execFile: forbid('execFile'),
    request: forbid('request'),
    askGitPush: forbid('askGitPush'),
    manifestStore: { read: forbid('manifest read'), write: forbid('manifest write') },
  });
  manager.log = () => {};
  manager.packagePath = path.join(root, 'package.json');
  const artifact = path.join(root, 'dist', basename);
  for (const [file, bytes] of [
    [artifact, 'generated Debian artifact'],
    [manager.downloadsPath, '{"platforms":{}}\n'],
    [manager.packagePath, JSON.stringify({ version }) + '\n'],
    [path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n'],
  ]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  t.mock.method(contract, 'assertReadiness', forbid('assertReadiness'));
  for (const name of ['exec', 'git', 'guardReleaseFiles', 'releaseGit']) {
    t.mock.method(manager, name, forbid(name));
  }
  return { manager, effects, forbid, root, artifact };
}

for (const [mode, args] of [
  ['default', []],
  ['build-only', ['--build-only']],
  ['publish-built', ['--publish-built']],
]) {
  test(`native Linux refuses ${mode} before any release effect`, linuxOnly, async t => {
    const priorArgs = process.argv;
    t.after(() => { process.argv = priorArgs; });
    process.argv = ['node', 'release.js', ...args, '-y'];
    const { manager, effects, forbid, root } = fixture(t);
    for (const name of [
      'preflightGitRepo', 'runTests', 'bumpVersion', 'buildRustEngine', 'buildAudioTool',
      'stageFfmpeg', 'buildStemSplitter', 'buildDMG', 'buildWindowsInstaller', 'verifyCandidate',
      'syncDocsRepo', 'publishReleaseNotes', 'uploadToGCP', 'updateDownloadsJSON',
      'uploadDownloadsManifest', 'deployDocs', 'commitAndTag',
    ]) {
      t.mock.method(manager, name, forbid(name));
    }

    const before = snapshot(root);
    // #289: Linux reaches its own publisher, which refuses these (with -y, or without the two artifacts and the
    // committed reviewed evidence) before any release effect, as the macOS-only refusal did before it.
    await assert.rejects(manager.run(), /Use --publish-built <the Debian package> <the AppImage>|requires reviewed target/);
    assert.deepEqual(effects, []);
    assert.deepEqual(snapshot(root), before);
  });
}

test('native Linux publication methods refuse before any release effect', linuxOnly, async t => {
  const { manager, effects, root } = fixture(t);
  const before = snapshot(root);
  const error = { message: 'No native publication evidence verifier configured for linux' };
  await assert.rejects(manager.uploadDownloadsManifest(version, 'linux'), error);
  await assert.rejects(manager.deployDocs('linux'), error);
  assert.deepEqual(effects, []);
  assert.deepEqual(snapshot(root), before);
});

test('the Linux projection requires the canonical amd64 Debian artifact identity', linuxOnly, t => {
  const { root, artifact } = fixture(t);
  const before = snapshot(root);
  const bytes = fs.readFileSync(artifact);
  const url = publication.canonicalArtifactUrl(version, bucket, 'linux');
  assert.equal(publication.releaseArch('linux'), 'x64');
  assert.equal(url, `https://storage.googleapis.com/${bucket}/${basename}`);
  const identity = {
    version, url, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  publication.assertArtifact(identity, bucket, 'linux');
  for (const name of ['renamed_7.0.1_amd64.deb', 'signals-and-sorcery_7.0.1_amd64.AppImage',
    'signals-and-sorcery_7.0.1_arm64.deb']) {
    assert.throws(() => publication.assertArtifact({
      ...identity, url: `https://storage.googleapis.com/${bucket}/${name}`,
    }, bucket, 'linux'), /Unexpected public download URL/);
  }
  assert.deepEqual(snapshot(root), before);
});
