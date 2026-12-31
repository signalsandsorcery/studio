/**
 * #561 (D-865): the release's site check against the live site as captured on 2026-12-03 (docs main 9300a86f):
 * the homepage, /downloads/ and the site's downloads.json, byte for byte. The homepage has one Mac button and no
 * Studio downloads list; every installer is on the downloads page.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { assertSiteDownloads, assertHomepageMacButton, assertDownloadsPage } = require('../studio-download-controls');

const dir = path.join(__dirname, 'fixtures', 'site-d865');
const pages = { homepage: fs.readFileSync(path.join(dir, 'index.html'), 'utf8'), downloads: fs.readFileSync(path.join(dir, 'downloads.html'), 'utf8') };
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'downloads.json'), 'utf8'));

test('the live D-865 site passes the check for every platform, with no Studio downloads list on the homepage', () => {
  assert.doesNotMatch(pages.homepage, /studio-downloads/);
  for (const platform of ['mac', 'linux', 'windows']) assert.doesNotThrow(() => assertSiteDownloads(pages, manifest, platform), platform);
});

test('a mac release the homepage button does not point to is refused', () => {
  const next = structuredClone(manifest);
  next.platforms.mac.arm64.url = 'https://storage.googleapis.com/docs-assets/signals-and-sorcery-9_9_9-arm64.dmg';
  assert.throws(() => assertHomepageMacButton(pages.homepage, next), /button points to .*6_0_1-arm64\.dmg, not .*9_9_9-arm64\.dmg/);
  assert.throws(() => assertSiteDownloads(pages, next, 'mac'), /button points to/);
});

test('a release the downloads page does not link is refused, for its own keys only', () => {
  for (const [platform, arch, url] of [
    ['linux', 'x64', 'https://storage.googleapis.com/docs-assets/signals-and-sorcery_9.9.9_amd64.deb'],
    ['linux', 'x64AppImage', 'https://storage.googleapis.com/docs-assets/signals-and-sorcery-9.9.9-x86_64.AppImage'],
    ['windows', 'x64', 'https://storage.googleapis.com/docs-assets/signals-and-sorcery-9_9_9-win-x64.exe'],
  ]) {
    const next = structuredClone(manifest);
    next.platforms[platform][arch].url = url;
    assert.throws(() => assertSiteDownloads(pages, next, platform), new RegExp(`does not link ${platform}\\.${arch}`));
    for (const other of ['mac', 'linux', 'windows'].filter(p => p !== platform)) {
      assert.doesNotThrow(() => assertSiteDownloads(pages, next, other), `${platform} change seen by ${other}`);
    }
  }
});

test('the retained Intel entry is not a Mac key the site must link', () => {
  assert.ok(manifest.platforms.mac.x64);
  assert.doesNotThrow(() => assertDownloadsPage(pages.downloads, manifest, ['mac']));
});

test('a declared sourceUrl must be linked on the downloads page', () => {
  const sourceUrl = 'https://github.com/signalsandsorcery/studio/tree/v6.0.1';
  const next = structuredClone(manifest);
  next.platforms.mac.arm64.sourceUrl = sourceUrl;
  assert.throws(
    () => assertDownloadsPage(pages.downloads, next, ['mac']),
    /does not link source for mac\.arm64/,
  );
  const withLink = pages.downloads.replace(
    '</body>',
    `<a href="${sourceUrl}">Source of this version</a></body>`,
  );
  assert.doesNotThrow(() => assertDownloadsPage(withLink, next, ['mac']));
});
