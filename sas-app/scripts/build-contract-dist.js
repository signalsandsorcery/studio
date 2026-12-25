#!/usr/bin/env node
/**
 * Build @signalsandsorcery/arranger-contract's dist — and the arranger UI
 * editor's (@signalsandsorcery/arranger-ui, S-061), which the renderer bundles
 * — when missing or stale (S-070).
 *
 * sas-app consumes the contract as a `file:` dependency and its main process
 * `require`s the BUILT bundle (dist/index.cjs; types from dist/types). That
 * dist is a gitignored build artifact of sas-arranger/packages/contract, so a
 * fresh checkout — or a contract source edit — leaves the app unable to
 * compile, test or start. This runs before sas-app's own build, typecheck,
 * test and electron:dev (package.json `pre*` scripts). It is cheap when the
 * dist is fresh: one mtime walk, no build.
 *
 * The contract is an npm WORKSPACE member (sas-arranger/package.json
 * `workspaces`), so its build tools (esbuild, typescript) are installed at the
 * workspace root — installed on demand here with the root's lockfile.
 *
 *   node scripts/build-contract-dist.js           # build if missing / stale
 *   node scripts/build-contract-dist.js --force   # always build
 *   node scripts/build-contract-dist.js --check   # exit 1 if missing / stale, never build
 */
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const PACKAGE_NAME = '@signalsandsorcery/arranger-contract';
/**
 * Every sas-arranger workspace package sas-app links (`file:`), in build
 * order: the UI editor (S-061, a renderer devDependency bundled by Vite)
 * externalizes the contract, so the contract builds first.
 */
const ARRANGER_PACKAGES = [PACKAGE_NAME, '@signalsandsorcery/arranger-ui'];
const APP_ROOT = path.resolve(__dirname, '..');

/** Files whose change can change the dist (relative to the package dir). */
const INPUT_DIRS = ['src', 'scripts'];
const INPUT_FILES = ['package.json', 'tsconfig.json', 'tsconfig.build.json'];
/** Outputs sas-app needs: the CJS runtime entry and the declarations. */
const OUTPUTS = ['dist/index.cjs', 'dist/index.js', 'dist/types/index.d.ts'];

/** A linked package's directory, from sas-app's `file:` (dev)dependency spec; null when not linked. */
function linkedPackageDir(appRoot, name) {
  const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
  const spec = (pkg.dependencies || {})[name] ?? (pkg.devDependencies || {})[name];
  if (typeof spec !== 'string' || !spec.startsWith('file:')) return null;
  return path.resolve(appRoot, spec.slice('file:'.length));
}

/** The contract package directory, from sas-app's `file:` dependency spec. */
function contractPackageDir(appRoot) {
  const dir = linkedPackageDir(appRoot, PACKAGE_NAME);
  if (!dir) throw new Error(`${PACKAGE_NAME} is not a file: dependency of ${appRoot}/package.json`);
  return dir;
}

/** The npm workspace root that owns `dir` (a package.json with `workspaces`), or null. */
function workspaceRootOf(dir) {
  let cur = path.dirname(path.resolve(dir));
  for (;;) {
    const manifest = path.join(cur, 'package.json');
    if (fs.existsSync(manifest)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        if (Array.isArray(pkg.workspaces) || (pkg.workspaces && Array.isArray(pkg.workspaces.packages))) {
          return cur;
        }
      } catch {
        /* unreadable manifest: keep walking */
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function newestMtime(target) {
  let newest = 0;
  const walk = (p) => {
    let st;
    try {
      st = fs.statSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p)) {
        if (name === 'node_modules' || name === 'dist') continue;
        walk(path.join(p, name));
      }
    } else if (st.mtimeMs > newest) {
      newest = st.mtimeMs;
    }
  };
  walk(target);
  return newest;
}

/**
 * 'missing' (an output is absent), 'stale' (an input is newer than the oldest
 * output) or 'fresh'.
 */
function distStatus(pkgDir) {
  let oldestOutput = Infinity;
  for (const rel of OUTPUTS) {
    const file = path.join(pkgDir, rel);
    if (!fs.existsSync(file)) return 'missing';
    oldestOutput = Math.min(oldestOutput, fs.statSync(file).mtimeMs);
  }
  let newestInput = 0;
  for (const rel of [...INPUT_DIRS, ...INPUT_FILES]) {
    newestInput = Math.max(newestInput, newestMtime(path.join(pkgDir, rel)));
  }
  return newestInput > oldestOutput ? 'stale' : 'fresh';
}

/** Are the package's build tools resolvable from its directory? */
function buildToolsInstalled(pkgDir) {
  try {
    require.resolve('esbuild', { paths: [pkgDir] });
    require.resolve('typescript/bin/tsc', { paths: [pkgDir] });
    return true;
  } catch {
    return false;
  }
}

function run(cmd, cwd) {
  console.log(`[build-contract-dist] ${path.relative(APP_ROOT, cwd) || '.'} $ ${cmd}`);
  execSync(cmd, { cwd, stdio: 'inherit' });
}

/** Check / build one linked package's dist; returns a process exit code. */
function buildPackage(name, pkgDir, { force, checkOnly }) {
  if (!fs.existsSync(path.join(pkgDir, 'package.json'))) {
    console.error(`[build-contract-dist] missing checkout: ${pkgDir}`);
    return 1;
  }
  const status = distStatus(pkgDir);
  if (checkOnly) {
    if (status === 'fresh') return 0;
    console.error(`[build-contract-dist] ${name} dist is ${status} — run \`npm run build:contract\` in sas-app`);
    return 1;
  }
  if (status === 'fresh' && !force) return 0;

  console.log(`[build-contract-dist] ${name} dist is ${force ? 'being rebuilt (--force)' : status}`);
  if (!buildToolsInstalled(pkgDir)) {
    const root = workspaceRootOf(pkgDir) || pkgDir;
    const hasLock = fs.existsSync(path.join(root, 'package-lock.json'));
    console.log(`[build-contract-dist] ${path.basename(root)} is not built: installing its packages ${hasLock ? 'from the lock file' : '(it has no lock file)'}. This downloads them.`);
    run(hasLock ? 'npm ci --no-audit --no-fund' : 'npm install --no-audit --no-fund', root);
  }
  run('npm run build', pkgDir);
  const after = distStatus(pkgDir);
  if (after !== 'fresh') {
    console.error(`[build-contract-dist] ${name}: build finished but the dist is still ${after}`);
    return 1;
  }
  return 0;
}

function main(argv) {
  const opts = { force: argv.includes('--force'), checkOnly: argv.includes('--check') };
  contractPackageDir(APP_ROOT); // the contract link is required
  for (const name of ARRANGER_PACKAGES) {
    const dir = linkedPackageDir(APP_ROOT, name);
    if (!dir) continue; // not linked by this checkout
    const code = buildPackage(name, dir, opts);
    if (code !== 0) return code;
  }
  return 0;
}

module.exports = {
  contractPackageDir,
  linkedPackageDir,
  workspaceRootOf,
  distStatus,
  buildToolsInstalled,
  PACKAGE_NAME,
  ARRANGER_PACKAGES,
  OUTPUTS,
};

if (require.main === module) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    console.error(`[build-contract-dist] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
