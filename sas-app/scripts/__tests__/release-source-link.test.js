const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  STUDIO_PUBLIC_REPO,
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
});

test('assertManifest accepts matching sourceUrl, omits legacy sourceUrl, and rejects mismatch', () => {
  const sourceUrl = releaseSourceUrl(VERSION);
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
  const sourceUrl = releaseSourceUrl(VERSION);
  const empty = { latest: { version: VERSION }, platforms: {}, versions: [] };
  const first = manifestForRelease(empty, 'mac', { ...BASE_ENTRY, sourceUrl });
  assert.equal(first.platforms.mac.arm64.sourceUrl, sourceUrl);
  assert.equal(first.versions[0].sourceUrl, sourceUrl);

  const legacy = manifestForRelease(empty, 'mac', BASE_ENTRY);
  assert.equal(legacy.platforms.mac.arm64.sourceUrl, undefined);

  const filled = manifestForRelease(legacy, 'mac', { ...BASE_ENTRY, sourceUrl });
  assert.equal(filled.platforms.mac.arm64.sourceUrl, sourceUrl);
  assert.equal(filled.versions[0].sourceUrl, sourceUrl);

  assert.throws(
    () => manifestForRelease(first, 'mac', { ...BASE_ENTRY, sourceUrl: `${STUDIO_PUBLIC_REPO}/tree/v9.9.9` }),
    /Conflicting artifact identity/,
  );
});
