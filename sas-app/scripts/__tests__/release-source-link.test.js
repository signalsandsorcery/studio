const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  STUDIO_PUBLIC_REPO,
  isReleaseSourceUrl,
  verifyReleaseSource,
  assertManifest,
  canonicalArtifactUrl,
  releaseNotesPageUrl,
  releaseSourceTag,
  releaseSourceUrl,
} = require('../release-publication');
const { manifestForRelease } = require('../release-manifest-coordination');

const VERSION = '6.1.0';
const BUCKET = 'docs-assets';
const SHA = 'a'.repeat(64);
const BASE_ENTRY = {
  version: VERSION,
  url: canonicalArtifactUrl(VERSION, BUCKET, 'mac'),
  sha256: SHA,
  bytes: 123456,
  date: '2026-12-25T00:00:00.000Z',
  releaseNotesUrl: releaseNotesPageUrl(VERSION),
};

test('releaseSourceTag and releaseSourceUrl format the public Studio tag URL', () => {
  assert.equal(releaseSourceTag(VERSION), 'v6.1.0');
  assert.equal(releaseSourceUrl(VERSION), `${STUDIO_PUBLIC_REPO}/tree/v6.1.0`);
  // Two platforms can publish one version from two commits: each names its own.
  assert.equal(releaseSourceUrl(VERSION, 'windows'), `${STUDIO_PUBLIC_REPO}/tree/v6.1.0-windows`);
});

test('assertManifest accepts matching sourceUrl, omits legacy sourceUrl, and rejects mismatch', () => {
  const sourceUrl = releaseSourceUrl(VERSION, 'mac');
  const withSource = { ...BASE_ENTRY, sourceUrl };
  const doc = { latest: { version: VERSION }, platforms: { mac: { arm64: withSource } } };
  assert.doesNotThrow(() => assertManifest(doc, withSource, 'mac'));

  const legacyDoc = { latest: { version: VERSION }, platforms: { mac: { arm64: BASE_ENTRY } } };
  assert.doesNotThrow(() => assertManifest(legacyDoc, BASE_ENTRY, 'mac'));

  assert.throws(
    () => assertManifest(legacyDoc, withSource, 'mac'),
    /source link differs/,
  );
  assert.throws(
    () => assertManifest(doc, { ...BASE_ENTRY, sourceUrl: `${STUDIO_PUBLIC_REPO}/tree/v9.9.9` }, 'mac'),
    /source link differs/,
  );
});

test('manifestForRelease propagates sourceUrl, fills missing sourceUrl, and rejects conflict', () => {
  const sourceUrl = releaseSourceUrl(VERSION, 'mac');
  const empty = { latest: { version: VERSION }, platforms: {}, versions: [] };
  const first = manifestForRelease(empty, 'mac', { ...BASE_ENTRY, sourceUrl });
  assert.equal(first.platforms.mac.arm64.sourceUrl, sourceUrl);
  assert.equal(first.versions[0].sourceUrl, releaseSourceUrl(VERSION));

  const legacy = manifestForRelease(empty, 'mac', BASE_ENTRY);
  assert.equal(legacy.platforms.mac.arm64.sourceUrl, undefined);

  const filled = manifestForRelease(legacy, 'mac', { ...BASE_ENTRY, sourceUrl });
  assert.equal(filled.platforms.mac.arm64.sourceUrl, sourceUrl);
  assert.equal(filled.versions[0].sourceUrl, releaseSourceUrl(VERSION));

  assert.throws(
    () => manifestForRelease(first, 'mac', { ...BASE_ENTRY, sourceUrl: `${STUDIO_PUBLIC_REPO}/tree/v9.9.9` }),
    /Conflicting artifact identity/,
  );
});

test('a source link stays valid when the repository gets another name, and only for its own version and platform', () => {
  const repos = ['https://github.com/signalsandsorcery/new', STUDIO_PUBLIC_REPO];
  assert.ok(isReleaseSourceUrl(releaseSourceUrl(VERSION, 'mac'), VERSION, 'mac'));
  assert.ok(isReleaseSourceUrl(releaseSourceUrl(VERSION, 'mac'), VERSION, 'mac', repos));
  assert.ok(isReleaseSourceUrl(releaseSourceUrl(VERSION, 'mac', repos[0]), VERSION, 'mac', repos));
  assert.ok(!isReleaseSourceUrl(releaseSourceUrl(VERSION, 'mac', 'https://github.com/somebody/studio'), VERSION, 'mac', repos));
  assert.ok(!isReleaseSourceUrl(releaseSourceUrl(VERSION, 'linux'), VERSION, 'mac'));
  assert.ok(!isReleaseSourceUrl(releaseSourceUrl('6.0.9', 'mac'), VERSION, 'mac'));
});

test('the source check reads the version at the platform\'s public tag, and waits for a tag that was just pushed', async () => {
  const asked = [];
  const answers = [{ ok: false, status: 404 }, { ok: true, json: async () => ({ version: VERSION }) }];
  await verifyReleaseSource(VERSION, 'linux', { request: async url => { asked.push(url); return answers.shift(); }, sleep: async () => undefined });
  assert.deepEqual(asked, Array(2).fill('https://raw.githubusercontent.com/signalsandsorcery/studio/v6.1.0-linux/sas-app/package.json'));
  const never = request => verifyReleaseSource(VERSION, 'linux', { request, sleep: async () => undefined, attempts: 2 });
  await assert.rejects(never(async () => ({ ok: false, status: 404 })), /v6\.1\.0-linux \(HTTP 404\)\. Push that tag/);
  await assert.rejects(never(async () => ({ ok: true, json: async () => ({ version: '6.0.9' }) })), /holds version 6\.0\.9/);
});
