#!/usr/bin/env node
/**
 * Build every `file:` dependency (plugin SDK + plugins + the arranger contract)
 * before building the app.
 *
 * Why this exists: the SDK and all plugins resolve to `./dist/index.js`, have NO
 * `prepare` hooks, and are consumed as file: deps — so each machine bundles
 * whatever dist/ it last built LOCALLY. That made cross-machine builds silently
 * diverge (a Windows box with stale dists ships old plugin behavior with zero
 * errors — the 2026-07-17 near-miss: v3.16.0-from-Windows would have bundled
 * plugins without semantic prompt-passing). Deterministic fix: rebuild every
 * file: dep from source, SDK first (plugins depend on it), on every release.
 *
 * Usage: node scripts/build-file-deps.js   (also wired as `npm run build:deps`
 * and invoked by scripts/release.js before the app build)
 */
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const appRoot = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));

const fileDeps = Object.entries(pkg.dependencies || {})
  .filter(([, v]) => typeof v === 'string' && v.startsWith('file:'))
  .map(([name, v]) => ({ name, dir: path.resolve(appRoot, v.slice('file:'.length)) }));

// SDK first — every plugin depends on it.
fileDeps.sort((a, b) =>
  (a.name.includes('plugin-sdk') ? -1 : 0) - (b.name.includes('plugin-sdk') ? -1 : 0),
);

let built = 0;
let skipped = 0;
for (const { name, dir } of fileDeps) {
  const depPkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(depPkgPath)) {
    console.error(`✗ ${name}: missing checkout at ${dir} — clone the sibling repo first`);
    process.exitCode = 1;
    continue;
  }
  const depPkg = JSON.parse(fs.readFileSync(depPkgPath, 'utf8'));
  // The arranger contract is an npm workspace member (sas-arranger): its build
  // tools install at the workspace root, with that root's lockfile — the
  // dedicated script knows how (S-070).
  if (name === '@signalsandsorcery/arranger-contract') {
    console.log(`▸ building ${name}`);
    execSync('node scripts/build-contract-dist.js --force', { cwd: appRoot, stdio: 'inherit' });
    built += 1;
    continue;
  }
  if (!depPkg.scripts || !depPkg.scripts.build) {
    console.log(`- ${name}: no build script, skipping`);
    skipped += 1;
    continue;
  }
  // deps must be installed for tsup/tsc to run
  if (!fs.existsSync(path.join(dir, 'node_modules'))) {
    console.log(`  ${name}: installing dev deps…`);
    execSync('npm install --no-audit --no-fund', { cwd: dir, stdio: 'inherit' });
  }
  console.log(`▸ building ${name}`);
  execSync('npm run build', { cwd: dir, stdio: 'inherit' });
  built += 1;
}

if (process.exitCode) {
  console.error('\nbuild:deps FAILED — see missing checkouts above');
  process.exit(process.exitCode);
}
console.log(`\nbuild:deps done: ${built} built, ${skipped} skipped — dists are fresh on this machine`);
