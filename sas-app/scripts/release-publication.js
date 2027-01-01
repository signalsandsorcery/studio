/** Exact workflow + public bytes, not push acknowledgement. Injectable for offline tests. */
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const { isDeepStrictEqual } = require('node:util');
const { parse, parseFragment } = require('parse5');
const releaseNotesMarkdown = require('markdown-it')({ html: true });
const { assertSiteDownloads, downloadChoices, platformArch } = require('./studio-download-controls');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function fileDigest(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function bundleInventory(bundle) {
  const path = require('path');
  if (!fs.lstatSync(bundle).isDirectory() || fs.lstatSync(bundle).isSymbolicLink()) throw new Error('Package root must be a real directory');
  const canonicalRoot = fs.realpathSync(bundle);
  const h = crypto.createHash('sha256');
  async function walk(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name), st = fs.lstatSync(file);
      h.update(path.relative(bundle, file)); h.update('\0');
      if (st.isSymbolicLink()) {
        const target = fs.realpathSync(file);
        if (target !== canonicalRoot && !target.startsWith(canonicalRoot + path.sep)) throw new Error('Package symlink escapes bundle');
        h.update('link:'); h.update(fs.readlinkSync(file));
      }
      else if (st.isDirectory()) await walk(file);
      else { h.update(String(st.mode & 0o777)); h.update(await fileDigest(file)); }
    }
  }
  await walk(bundle); return h.digest('hex');
}
const DOCS_ACTIONS = 'repos/shiehn/signals-and-sorcery-docs/actions';
const fullSha = /^[a-f0-9]{40}$/;

function latestDocsRun(sha, run) {
  if (!fullSha.test(sha)) throw new Error('Docs deploy requires full pushed SHA');
  const endpoint = `${DOCS_ACTIONS}/workflows/deploy.yml/runs`;
  const result = JSON.parse(run('gh', ['api', `${endpoint}?branch=main&event=push&head_sha=${sha}&per_page=100`]));
  const runs = (result.workflow_runs || []).filter(r => r.head_sha === sha && r.head_branch === 'main' && r.event === 'push' && r.path === '.github/workflows/deploy.yml' && r.name === 'Deploy Docs');
  // Prefer the latest attempt; never accept an older success over a newer failed or running attempt.
  runs.sort((a, b) => b.id - a.id || b.run_attempt - a.run_attempt);
  return runs[0];
}

class DocsDeployError extends Error {
  constructor(run) {
    super(`Docs deploy ${run.id} ${run.conclusion}`);
    this.run = run;
  }
}

async function waitForDocsDeploy(sha, { run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }), sleep = pause, now = Date.now, timeoutMs = 20 * 60_000 } = {}) {
  if (!fullSha.test(sha)) throw new Error('Docs deploy requires full pushed SHA');
  const start = now();
  while (now() - start < timeoutMs) {
    const current = latestDocsRun(sha, run);
    if (current?.status === 'completed') {
      if (current.conclusion !== 'success') throw new DocsDeployError(current);
      return current.id;
    }
    await sleep(10_000);
  }
  throw new Error(`Timed out waiting for matching Deploy Docs push ${sha}`);
}
const SITE = 'https://signalsandsorcery.com';
const STUDIO_PUBLIC_REPO = 'https://github.com/signalsandsorcery/studio';
/** Names the repository had before: GitHub sends their links on, so an entry that was published under one stays valid. */
const FORMER_PUBLIC_REPOS = [];
/**
 * The tag an installer was built from. Platforms can publish one version from different commits, and `vX.Y.Z` is the
 * first one's, so a platform's installer names `vX.Y.Z-<platform>`.
 */
function releaseSourceTag(version, platform) { return platform ? `v${version}-${platform}` : `v${version}`; }
function releaseSourceUrl(version, platform, repo = STUDIO_PUBLIC_REPO) { return `${repo}/tree/${releaseSourceTag(version, platform)}`; }
/** Whether `url` is this version's source on this platform, in the public repository under any name it has had. */
function isReleaseSourceUrl(url, version, platform, repos = [STUDIO_PUBLIC_REPO, ...FORMER_PUBLIC_REPOS]) {
  return repos.some(repo => url === releaseSourceUrl(version, platform, repo));
}
/** The published source link leads to that version: anyone can read sas-app/package.json at its tag, and it says so. */
async function verifyReleaseSource(version, platform, { request = fetch, sleep = pause, attempts = 18, repo = STUDIO_PUBLIC_REPO } = {}) {
  const tag = releaseSourceTag(version, platform);
  const url = `${repo.replace('https://github.com/', 'https://raw.githubusercontent.com/')}/${tag}/sas-app/package.json`;
  let last;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(10_000);
    try {
      const response = await fetchNoRedirect(request, url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const found = (await response.json()).version;
      if (found === version) return;
      last = new Error(`it holds version ${found}`);
    } catch (error) {
      last = error;
    }
  }
  throw new Error(`The installers are public, but their source link does not lead to ${version}: ${repo}/tree/${tag} (${last?.message}). Push that tag to the public repository.`, { cause: last });
}
/** S-903 (review MED-2): the page people read for `version`'s release notes; downloads.json names it (releaseNotesUrl). */
function releaseNotesPageUrl(version, site = SITE) { return `${site}/release-notes/${version}.html`; }
/** S-903 (review NIT): a fetch that refuses any redirect, so a check can never pass off another host's answer. */
function fetchNoRedirect(request, url, timeoutMs = 30_000) {
  return request(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
}

function releaseArch(platform) {
  if (!Object.hasOwn(platformArch, platform)) throw new Error('Unknown release platform: ' + platform);
  return platformArch[platform];
}

function versionAtLeast(version, minimum) {
  if (![version, minimum].every(v => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v))) return false;
  return version.localeCompare(minimum, 'en', { numeric: true }) >= 0;
}

/** The Linux artifact formats (E12): the Debian package, and the AppImage beside it (its own manifest key). */
const LINUX_FORMATS = { deb: 'x64', appimage: 'x64AppImage' };

/** The manifest key a platform's artifact is published under (`format` matters on Linux only). */
function manifestArch(platform, format = 'deb') {
  if (platform !== 'linux') return releaseArch(platform);
  if (!Object.hasOwn(LINUX_FORMATS, format)) throw new Error('Unknown Linux artifact format: ' + format);
  return LINUX_FORMATS[format];
}

function canonicalArtifactBasename(version, platform, format = 'deb') {
  releaseArch(platform);
  manifestArch(platform, format);
  if (!versionAtLeast(version, '0.0.0')) throw new Error('Invalid publication identity');
  const underscored = version.replace(/\./g, '_');
  if (platform === 'linux' && format === 'appimage') return `signals-and-sorcery-${version}-x86_64.AppImage`;
  const names = {
    mac: `signals-and-sorcery-${underscored}-arm64.dmg`,
    windows: `signals-and-sorcery-${underscored}-win-x64.exe`,
    linux: `signals-and-sorcery_${version}_amd64.deb`
  };
  return names[platform];
}

function canonicalArtifactUrl(version, bucket, platform, format = 'deb') {
  const basename = canonicalArtifactBasename(version, platform, format);
  if (!/^[\w.-]+$/.test(bucket)) throw new Error('Invalid publication identity');
  return `https://storage.googleapis.com/${bucket}/${basename}`;
}

function assertArtifact(expected, bucket, platform, format = 'deb') {
  if (expected.url !== canonicalArtifactUrl(expected.version, bucket, platform, format)) throw new Error('Unexpected public download URL');
  if (!/^[a-f0-9]{64}$/.test(expected.sha256) || !Number.isSafeInteger(expected.bytes) || expected.bytes <= 0) throw new Error('Invalid publication identity');
}

function assertManifest(remote, expected, platform = 'mac', latestVersion = expected.version, latestMayAdvance = false, format = 'deb') {
  // #561: `format` picks the Linux key (x64 for the .deb, x64AppImage); every other platform has one key.
  const actual = remote?.platforms?.[platform]?.[manifestArch(platform, format)];
  const latestMatches = latestMayAdvance
    ? versionAtLeast(remote?.latest?.version, latestVersion)
    : remote?.latest?.version === latestVersion;
  if (!latestMatches || !actual || actual.version !== expected.version || actual.url !== expected.url || actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes) throw new Error('Published manifest differs from release artifact');
  // S-903 (review MED-2): the release notes link the update reads is the one this release wrote
  if ((actual.releaseNotesUrl ?? null) !== (expected.releaseNotesUrl ?? null)) throw new Error('Published manifest release notes link differs from the release');
  if ((actual.sourceUrl ?? null) !== (expected.sourceUrl ?? null)) throw new Error('Published manifest source link differs from the release');
}
async function verifyPublication(expected, bucket, { request = fetch, sleep = pause, attempts = 18, requireReleaseNotes = false, platform = 'mac', latestVersion = expected.version, latestMayAdvance = false, format = 'deb' } = {}) {
  assertArtifact(expected, bucket, platform, format);
  if (expected.releaseNotesUrl !== undefined && expected.releaseNotesUrl !== releaseNotesPageUrl(expected.version)) throw new Error('Unexpected release notes URL');
  if (requireReleaseNotes && expected.releaseNotesUrl !== releaseNotesPageUrl(expected.version)) throw new Error('Manifest entry must link this version\'s release notes (releaseNotesUrl)');
  if (expected.sourceUrl !== undefined && !isReleaseSourceUrl(expected.sourceUrl, expected.version, platform)) throw new Error('Unexpected source URL');
  let last;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const readManifest = async url => {
        const response = await fetchNoRedirect(request, url);
        if (!response.ok) throw new Error(`Manifest HTTP ${response.status}`);
        const doc = await response.json();
        assertManifest(doc, expected, platform, latestVersion, latestMayAdvance, format);
        return doc;
      };
      const cloud = await readManifest(`https://storage.googleapis.com/${bucket}/downloads.json`);
      const site = await readManifest(`${SITE}/downloads.json`);
      if (!isDeepStrictEqual(downloadChoices(cloud), downloadChoices(site))) {
        throw new Error('Cloud and site manifests disagree on Studio download choices');
      }
      // #561 (D-865): the homepage's Mac button and the downloads page, rendered from the site's downloads.json.
      const page = async url => {
        const response = await fetchNoRedirect(request, url);
        if (!response.ok) throw new Error(`${url} HTTP ${response.status}`);
        return response.text();
      };
      const pages = { homepage: await page(`${SITE}/`), downloads: await page(`${SITE}/downloads/`) };
      try {
        assertSiteDownloads(pages, site, platform);
      } catch (error) {
        throw new Error(`Published site download link verification failed: ${error.message}`, { cause: error });
      }
      last = null;
      break;
    } catch (e) { last = e; if (attempt + 1 < attempts) await sleep(10_000); }
  }
  if (last) throw last;
  return verifyArtifactDownload(expected, request);
}

async function verifyArtifactDownload(expected, request) {
  const download = await fetchNoRedirect(request, expected.url, 15 * 60_000);
  if (!download.ok || !download.body) throw new Error(`Download HTTP ${download.status}`);
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  for await (const chunk of download.body) { bytes += chunk.length; hash.update(chunk); }
  if (bytes !== expected.bytes || hash.digest('hex') !== expected.sha256) throw new Error('Public download bytes differ from signed artifact');
  return true;
}
/**
 * S-903 (review LOW-2): stable fragments of the notes that the rendered page must carry, so a broken or partial render
 * (a theme that drops the body) cannot pass on the version string alone. The disclosure (D-719) and the "not yet" list
 * heading, each only when the notes carry it.
 */
const NOTES_PAGE_FRAGMENTS = ['adapted from Tracktion Engine', 'Not in this preview yet'];
const notesAttribute = (node, key) => node.attrs?.find(({ name }) => name === key)?.value;
const notesHasClass = (node, name) => notesAttribute(node, 'class')?.split(/\s+/u).includes(name);
const notesExcludedTags = new Set(['aside', 'footer', 'head', 'header', 'nav', 'noscript', 'pre', 'script', 'style', 'template', 'title']);
const notesExcludedRoles = new Set(['banner', 'complementary', 'contentinfo', 'navigation']);

function notesChildren(node) {
  const children = node.childNodes || [];
  const visible = node.tagName === 'details' && notesAttribute(node, 'open') === undefined
    ? children.filter(child => child.tagName === 'summary').slice(0, 1)
    : children;
  return visible.filter(child =>
    !notesExcludedTags.has(child.tagName) &&
    !notesExcludedRoles.has(notesAttribute(child, 'role')) &&
    notesAttribute(child, 'hidden') === undefined &&
    notesAttribute(child, 'aria-hidden')?.toLowerCase() !== 'true' &&
    !/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\s*(?:!important)?\s*(?:;|$)/iu
      .test(notesAttribute(child, 'style') || '')
  );
}

function notesElements(node, match) {
  return notesChildren(node).flatMap(child => match(child) ? [child] : notesElements(child, match));
}

function notesText(node, inCode = false) {
  if (node.nodeName === '#text' || node.tagName === 'br') {
    const visible = node.tagName === 'br' ? ' ' : node.value;
    return { visible, prose: inCode ? ' '.repeat(visible.length) : visible };
  }
  const parts = notesChildren(node).map(child => notesText(child, inCode || node.tagName === 'code'));
  const visible = parts.map(part => part.visible).join('');
  const prose = parts.map(part => part.prose).join('');
  // Preserve inline markup, but never let a required phrase join across blocks.
  return /^(?:blockquote|dd|div|dt|h[1-6]|li|p|section|td|th)$/u.test(node.tagName)
    ? { visible: `\0${visible}\0`, prose: `\0${prose}\0` }
    : { visible, prose };
}

const normalizeNotesText = text => text.replace(/\s+/gu, ' ').trim();

function includesProseFragment({ visible, prose }, fragment) {
  const normalized = normalizeNotesText(fragment);
  if (normalized === '') return true;
  const words = normalized.split(' ');
  const pattern = new RegExp(words.map(word => word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('\\s+'), 'gu');
  for (const match of visible.matchAll(pattern)) {
    // A whole match quoted as inline code contributes no prose, even across adjacent code spans.
    if (/\S/u.test(prose.slice(match.index, match.index + match[0].length))) return true;
  }
  return false;
}

function releaseNotesPageFragments(markdown) {
  // VuePress removes leading YAML front matter before passing the document to Markdown-It.
  const body = String(markdown).replace(/^\uFEFF?---[ \t]*\r?\n(?:[^\n]*\n)*?---[ \t]*(?:\r?\n|$)/u, '');
  const text = notesText(parseFragment(releaseNotesMarkdown.render(body)));
  return NOTES_PAGE_FRAGMENTS.filter(fragment => includesProseFragment(text, fragment));
}

function renderedNotes(html, version) {
  const main = notesElements(parse(html), node => node.tagName === 'main' || notesAttribute(node, 'role') === 'main');
  if (main.length !== 1) return null;
  const themeContent = notesElements(main[0], node => notesHasClass(node, 'theme-default-content'));
  const usesThemeLayout = themeContent.length > 0 || notesHasClass(main[0], 'page');
  const articles = usesThemeLayout ? [] : notesElements(main[0], node => node.tagName === 'article');
  const content = usesThemeLayout ? themeContent : articles.length > 0 ? articles : main;
  if (content.length !== 1) return null;

  const versionHeading = new RegExp(`(?:^|[^\\p{L}\\p{N}.])v?${version.replace(/\./gu, '\\.')}(?![\\p{L}\\p{N}]|\\.\\d|[+-][\\p{L}\\p{N}])`, 'iu');
  const headings = notesElements(content[0], node => node.tagName === 'h1');
  if (!headings.some(heading => versionHeading.test(normalizeNotesText(notesText(heading).visible)))) return null;
  return notesText(content[0]);
}

/** Returns null if the visible notes body does not identify the requested version. */
function missingReleaseNotesFragments(html, version, fragments) {
  const text = renderedNotes(html, version);
  return text === null ? null : fragments.filter(fragment => !includesProseFragment(text, fragment));
}

/**
 * S-903 (review HIGH-1): the release notes on the docs site are the bound bytes. The raw copy
 * (/release-notes/RELEASE-NOTES-<version>.md) must hash to `expectedSha256` (the provenance receipt's), and the page
 * people read (/release-notes/<version>.html) must carry the version heading and `fragments` in the notes body.
 * S-903 (review LOW-3): both URLs carry a cache-busting query (`bust`, the docs HEAD sha) and the retries span ~10 min,
 * GitHub Pages' CDN window (it caches 200s and 404s for up to about 10 min). No redirects are followed.
 */
async function verifyReleaseNotesPublication(version, expectedSha256, { request = fetch, sleep = pause, attempts = 61, intervalMs = 10_000, site = SITE, fragments = [], bust } = {}) {
  if (!/^\d+\.\d+\.\d+$/.test(version || '') || !/^[a-f0-9]{64}$/.test(expectedSha256 || '')) throw new Error('Invalid release notes identity');
  if (bust !== undefined && !/^[a-f0-9]{7,40}$/.test(bust)) throw new Error('Invalid release notes cache key');
  const query = bust ? `?r=${bust}` : '';
  const raw = `${site}/release-notes/RELEASE-NOTES-${version}.md`;
  const page = releaseNotesPageUrl(version, site);
  let last;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetchNoRedirect(request, raw + query);
      if (!response.ok) throw new Error(`Release notes HTTP ${response.status}: ${raw}`);
      const digest = crypto.createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex');
      if (digest !== expectedSha256) throw new Error(`Published release notes differ from the bound notes (${digest} != ${expectedSha256})`);
      const rendered = await fetchNoRedirect(request, page + query);
      const missing = rendered.ok ? missingReleaseNotesFragments(await rendered.text(), version, fragments) : null;
      if (missing === null) throw new Error(`Release notes page is missing or stale: ${page}`);
      if (missing.length) throw new Error(`Release notes page does not carry: ${missing.join(' | ')} (${page})`);
      return { raw, page, sha256: digest };
    } catch (e) { last = e; if (attempt + 1 < attempts) await sleep(intervalMs); }
  }
  throw last;
}
module.exports = { DOCS_ACTIONS, DocsDeployError, latestDocsRun, LINUX_FORMATS, manifestArch, canonicalArtifactBasename, canonicalArtifactUrl, releaseArch, versionAtLeast, assertArtifact, bundleInventory, fileDigest, waitForDocsDeploy, assertManifest, verifyPublication, verifyArtifactDownload, verifyReleaseNotesPublication, releaseNotesPageUrl, STUDIO_PUBLIC_REPO, releaseSourceTag, releaseSourceUrl, isReleaseSourceUrl, verifyReleaseSource, releaseNotesPageFragments, missingReleaseNotesFragments, NOTES_PAGE_FRAGMENTS };
