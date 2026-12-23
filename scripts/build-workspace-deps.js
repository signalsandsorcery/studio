#!/usr/bin/env node
/**
 * Build sas-app's `file:` workspace dependencies in topological order.
 *
 * Every @signalsandsorcery/* and @errantry/* package sas-app consumes is a
 * sibling repo installed as a `file:` dependency whose `dist/` is gitignored
 * — a fresh checkout (CI, new machine) has package entry points that don't
 * exist until each package is built. This script closes that gap:
 *
 *   node scripts/build-workspace-deps.js                  # build all
 *   node scripts/build-workspace-deps.js --in-tree        # preflight contributor locks, then build
 *   node scripts/build-workspace-deps.js --init-submodules  # CI: git submodule
 *        update --init the needed repos first (NOT --recursive: that would
 *        fetch nested dependencies outside the app and CLI build)
 *
 * Order matters: sas-plugin-sdk first (every plugin builds against it), then
 * the plugin/panel repos, then the Errantry packages.
 *
 * The arranger contract (`@signalsandsorcery/arranger-contract`, S-070) is an
 * npm WORKSPACE member of sas-arranger — a plain tracked directory, not a
 * submodule — whose build tools live at the workspace root: it installs there
 * (with sas-arranger's lockfile) and builds in its own directory.
 */

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');

const ROOT = path.resolve(__dirname, '..');

/** Topological build order. Paths relative to the monorepo root. */
const PACKAGES = [
  'sas-plugin-sdk',
  'sas-animate-plugin',
  'sas-arpeggiator-plugin',
  'sas-bass-plugin',
  'sas-chat-plugin',
  'sas-drum-plugin',
  'sas-ensemble-plugin',
  'sas-freesound-plugin',
  'sas-instrument-plugin',
  'sas-loops-plugin',
  'sas-mix-assets',
  'sas-pad-plugin',
  'sas-recorder',
  'sas-stems-plugin',
  'sas-synth-plugin',
  'sas-text2voice-plugin',
  // sas-app's main process requires its built dist (dist/index.cjs).
  'sas-arranger/packages/contract',
  // The arrangement editor (S-061): the renderer bundles its dist; it
  // externalizes the contract, so it builds after it.
  'sas-arranger/packages/ui',
  'Errantry/packages/core',
  'Errantry/packages/electron-bridge',
  // Not a file: dependency, and NOT a submodule — a plain tracked directory.
  // sas-app's Tier-3 suite (src/__tests__/integration/cli-end-to-end.test.ts)
  // spawns `sas-cli/dist/index.js` as a child process. That dist IS committed,
  // so the suite's "skip if not built" guard is always satisfied, but
  // sas-cli/node_modules is gitignored — without this entry the CLI dies at
  // `require('commander')` and all 19 Tier-3 tests fail on a fresh checkout.
  'sas-cli',
];

/**
 * Packages that are npm workspace members: install at the workspace root
 * (relative to the monorepo root) instead of in the package directory.
 */
const INSTALL_ROOT = {
  'sas-arranger/packages/contract': 'sas-arranger',
  'sas-arranger/packages/ui': 'sas-arranger',
  'Errantry/packages/core': 'Errantry',
  'Errantry/packages/electron-bridge': 'Errantry',
};

/** Submodules to init in CI (Errantry is one submodule containing both pkgs). */
const SUBMODULES = [
  'sas-plugin-sdk',
  'sas-animate-plugin',
  'sas-arpeggiator-plugin',
  'sas-bass-plugin',
  'sas-chat-plugin',
  'sas-drum-plugin',
  'sas-ensemble-plugin',
  'sas-freesound-plugin',
  'sas-instrument-plugin',
  'sas-loops-plugin',
  'sas-mix-assets',
  'sas-pad-plugin',
  'sas-recorder',
  'sas-stems-plugin',
  'sas-synth-plugin',
  'sas-text2voice-plugin',
  'Errantry',
];

function run(cmd, cwd) {
  console.log(`\n[workspace-deps] ${path.relative(ROOT, cwd) || '.'} $ ${cmd}`);
  execSync(cmd, { cwd, stdio: 'inherit' });
}

function buildPackage(rel, dir, pkg) {
  if (pkg.scripts && pkg.scripts.build) {
    run('npm run build', dir);
  } else {
    console.log(`[workspace-deps] ${rel}: no build script — skipping build`);
  }
}

function readInTreeJSON(relative) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(ROOT, relative), 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value;
    }
  } catch (error) {
    throw new Error(`cannot read ${relative}: ${error.message}`);
  }
  throw new Error(`${relative} must be a JSON object`);
}

function verifyLockEntry(manifest, entry, label) {
  if (!entry || typeof manifest.name !== 'string' || manifest.name !== entry.name) {
    throw new Error(`${label} is missing or names a different package`);
  }
  // A release-only manifest version bump can leave npm's lock metadata
  // version behind. Check dependency inputs here and let npm ci enforce
  // its normal lock semantics, without rewriting either file.
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'workspaces']) {
    if (!isDeepStrictEqual(manifest[field], entry[field])) {
      throw new Error(`${label} does not match package.json ${field}`);
    }
  }
}

function inTreePlan() {
  const roots = new Map();
  return PACKAGES.map((rel) => {
    const installRoot = INSTALL_ROOT[rel] || rel;
    const pkg = readInTreeJSON(`${rel}/package.json`);
    if (!roots.has(installRoot)) {
      const rootManifest = installRoot === rel ? pkg : readInTreeJSON(`${installRoot}/package.json`);
      const lock = readInTreeJSON(`${installRoot}/package-lock.json`);
      if (!Number.isInteger(lock.lockfileVersion) || lock.lockfileVersion < 2 ||
          !lock.packages || typeof lock.packages !== 'object' || Array.isArray(lock.packages)) {
        throw new Error(`${installRoot}/package-lock.json has no npm package-entry table`);
      }
      verifyLockEntry(rootManifest, lock.packages[''], `${installRoot}/package-lock.json root entry`);
      roots.set(installRoot, lock.packages);
    }
    if (installRoot !== rel) {
      const entries = roots.get(installRoot);
      const member = path.posix.relative(installRoot, rel);
      verifyLockEntry(pkg, entries[member], `${installRoot}/package-lock.json entry ${member}`);
      const link = entries[`node_modules/${pkg.name}`];
      if (!link || link.link !== true || link.resolved !== member) {
        throw new Error(`${installRoot}/package-lock.json has no exact workspace link for ${pkg.name}`);
      }
    }
    return { rel, installRoot, pkg };
  });
}

function buildInTree() {
  const plan = inTreePlan();
  const installed = new Set();
  for (const { rel, installRoot, pkg } of plan) {
    if (!installed.has(installRoot)) {
      run('npm ci', path.join(ROOT, installRoot));
      installed.add(installRoot);
    }
    buildPackage(rel, path.join(ROOT, rel), pkg);
  }
}

const USAGE = `Usage: node scripts/build-workspace-deps.js [--in-tree | --init-submodules]

Installs and builds the workspace packages the app depends on, in order.

  --in-tree          check every lockfile first, then install with npm ci (a source checkout)
  --init-submodules  fetch the pinned submodules first (CI)
  --help             show this text
`;

/** Every install runs under this Node, so an old one is refused before the first. */
function requireNode() {
  const wanted = readInTreeJSON('sas-app/package.json').engines.node.replace('>=', '');
  const [major, minor] = process.versions.node.split('.').map(Number);
  const [needMajor, needMinor] = wanted.split('.').map(Number);
  if (major < needMajor || (major === needMajor && minor < needMinor)) {
    console.error(`[workspace-deps] Node ${wanted} or later is needed; this is ${process.versions.node}`);
    process.exit(1);
  }
}

// Answered before anything is installed: a mistyped option must not start a build.
const options = process.argv.slice(2);
if (options.includes('--help') || options.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}
const unknown = options.find((o) => o !== '--in-tree' && o !== '--init-submodules');
if (unknown !== undefined) {
  console.error(`[workspace-deps] unknown option ${unknown}\n\n${USAGE}`);
  process.exit(1);
}
requireNode();

if (process.argv.includes('--in-tree')) {
  if (process.argv.includes('--init-submodules')) {
    console.error('[workspace-deps] --in-tree cannot be combined with --init-submodules');
    process.exit(1);
  }
  try {
    buildInTree();
  } catch (error) {
    console.error(`[workspace-deps] ${error.message}`);
    process.exit(1);
  }
} else {
  if (process.argv.includes('--init-submodules')) {
    run(`git submodule update --init ${SUBMODULES.join(' ')}`, ROOT);
  }

  // Errantry's two packages share the lockfile at their workspace root.
  if (!fs.existsSync(path.join(ROOT, 'Errantry', 'package-lock.json'))) {
    console.error('[workspace-deps] MISSING Errantry/package-lock.json — initialize the pinned Errantry submodule and check its lockfile');
    process.exit(1);
  }

  for (const rel of PACKAGES) {
    const dir = path.join(ROOT, rel);
    const manifest = path.join(dir, 'package.json');
    if (!fs.existsSync(manifest)) {
      console.error(`[workspace-deps] MISSING ${rel} (no package.json) — was the submodule initialized?`);
      process.exit(1);
    }
    const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    const installRoot = INSTALL_ROOT[rel] || rel;
    const installDir = path.join(ROOT, installRoot);
    const useLock = installRoot === 'Errantry' || fs.existsSync(path.join(installDir, 'package-lock.json'));
    run(useLock ? 'npm ci' : 'npm install', installDir);
    buildPackage(rel, dir, pkg);
  }

}

console.log('\n[workspace-deps] All workspace dependencies built.');
