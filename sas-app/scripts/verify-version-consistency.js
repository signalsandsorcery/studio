#!/usr/bin/env node

/**
 * Check Studio's version against the current platform's published installer.
 * Releases can arrive out of order. The global latest may be newer, and each
 * marketing page takes its installer URLs from the shared downloads manifest.
 */
const fs = require('fs');
const path = require('path');
const { canonicalArtifactUrl, releaseArch, versionAtLeast } = require('./release-publication');

const ROOT = path.join(__dirname, '..');
const DOCS_REPO = path.join(ROOT, '..', 'signals-and-sorcery-docs');
const PACKAGE_JSON = path.join(ROOT, 'package.json');
const DOWNLOADS_JSON = path.join(DOCS_REPO, 'src', '.vuepress', 'public', 'downloads.json');
const VERSION_FREE_MARKDOWN_FILES = [
  path.join(DOCS_REPO, 'src', 'README.md'),
  path.join(DOCS_REPO, 'src', 'getting-started', 'README.md'),
  path.join(DOCS_REPO, 'src', 'guild', 'README.md'),
];

const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
};

function color(text, c) {
  return `${colors[c]}${text}${colors.reset}`;
}

/**
 * Run all checks. Returns { ok: boolean, errors: string[], expectedVersion }.
 * If expectedVersion is provided, asserts every source matches it.
 * If omitted, derives expectedVersion from package.json and asserts the rest match.
 * `platform` ('mac' | 'windows' | 'linux') selects which downloads.json entry is
 * required; defaults to the host OS.
 */
function verifyVersionConsistency(expectedVersion, platform) {
  const errors = [];
  platform ??= { darwin: 'mac', win32: 'windows', linux: 'linux' }[process.platform];
  if (!['mac', 'windows', 'linux'].includes(platform)) {
    return { ok: false, errors: [`Unsupported release platform: ${platform}`], expectedVersion };
  }

  // 1. package.json
  if (!fs.existsSync(PACKAGE_JSON)) {
    return { ok: false, errors: [`package.json not found at ${PACKAGE_JSON}`], expectedVersion };
  }
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8'));
  const pkgVersion = pkg.version;
  if (!/^\d+\.\d+\.\d+$/.test(pkgVersion || '')) {
    errors.push(`package.json version "${pkgVersion}" is not strict semver X.Y.Z`);
  }

  // If no expected version was supplied, treat package.json as truth.
  if (!expectedVersion) {
    expectedVersion = pkgVersion;
  } else if (pkgVersion !== expectedVersion) {
    errors.push(
      `package.json version mismatch: expected ${expectedVersion}, got ${pkgVersion}`
    );
  }

  if (!expectedVersion) {
    return { ok: false, errors, expectedVersion };
  }

  // 2. downloads.json
  if (!fs.existsSync(DOCS_REPO)) {
    errors.push(
      `signals-and-sorcery-docs not found at ${DOCS_REPO} — cannot verify docs files. ` +
      `The release pipeline depends on this sibling repo.`
    );
    return { ok: errors.length === 0, errors, expectedVersion };
  }
  if (!fs.existsSync(DOWNLOADS_JSON)) {
    errors.push(`downloads.json not found at ${DOWNLOADS_JSON}`);
  } else {
    const downloads = JSON.parse(fs.readFileSync(DOWNLOADS_JSON, 'utf8'));
    if (!versionAtLeast(downloads?.latest?.version, expectedVersion)) {
      errors.push(
        `downloads.json latest.version mismatch: expected at least ${expectedVersion}, got ${downloads?.latest?.version}`
      );
    }

    const arch = releaseArch(platform);
    const entry = downloads?.platforms?.[platform]?.[arch];
    if (!entry) {
      errors.push(`downloads.json platforms.${platform}.${arch} is missing`);
    } else {
      if (entry.version !== expectedVersion) {
        errors.push(
          `downloads.json platforms.${platform}.${arch}.version mismatch: expected ${expectedVersion}, got ${entry.version}`
        );
      }
      if (entry.url !== canonicalArtifactUrl(expectedVersion, process.env.GCP_RELEASE_BUCKET || 'docs-assets', platform)) {
        errors.push(
          `downloads.json platforms.${platform}.${arch}.url does not reference v${expectedVersion}: ${entry.url}`
        );
      }
    }
  }

  for (const file of VERSION_FREE_MARKDOWN_FILES) {
    if (!fs.existsSync(file)) {
      errors.push(`Markdown file not found: ${file}`);
      continue;
    }
    const content = fs.readFileSync(file, 'utf8');
    const versionedUrlPattern = /signals-and-sorcery(?:-\d+_\d+_\d+-(?:arm64|x64|win-x64)\.(?:dmg|exe)|_\d+\.\d+\.\d+_amd64\.deb)\b/gi;
    let match;
    while ((match = versionedUrlPattern.exec(content)) !== null) {
      errors.push(
        `${path.relative(ROOT, file)} contains hardcoded versioned artifact URL ${match[0]} — ` +
        `download links must render from downloads.json in the generated site`
      );
    }
  }

  return { ok: errors.length === 0, errors, expectedVersion };
}

function main() {
  const expectedArg = process.argv[2];
  const result = verifyVersionConsistency(expectedArg);

  if (result.ok) {
    console.log(color(`✅ Version consistency OK at v${result.expectedVersion}`, 'green'));
    console.log(color(`   The platform manifest matches package.json. Marketing pages use manifest download links.`, 'cyan'));
    process.exit(0);
  } else {
    console.error(color(`❌ Version consistency check FAILED`, 'red'));
    if (result.expectedVersion) {
      console.error(color(`   Expected version: ${result.expectedVersion}`, 'yellow'));
    }
    console.error('');
    for (const err of result.errors) {
      console.error(color(`   • ${err}`, 'red'));
    }
    console.error('');
    console.error(color('Resolve drift before releasing. Common fixes:', 'yellow'));
    console.error(color('   • Re-run npm run release (updates downloads.json)', 'yellow'));
    console.error(color('   • Or manually align the failing source to package.json version', 'yellow'));
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { verifyVersionConsistency };
