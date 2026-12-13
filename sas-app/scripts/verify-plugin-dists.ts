/**
 * Stale-plugin-dist guard.
 *
 * The sibling plugin packages (sas-*-plugin) and the SDK are `file:` deps that
 * the app loads from their COMPILED `dist/` bundle — NOT from `.ts`/`.tsx`
 * source. `dist/` is gitignored and there is no `prepare`/`postinstall` hook and
 * no monorepo build orchestrator, so editing a plugin's source without re-running
 * its `npm run build` ships a STALE bundle to the running app. That exact gap
 * silently broke sound-history persistence (the save + restore code was in source
 * but never compiled). Source-level Jest tests run against `src/` and cannot
 * catch this — only an mtime check can.
 *
 * Default: warn-only (exit 0) — meant to ride `preelectron:dev` as a heads-up.
 * Strict (`--strict` or `VERIFY_STRICT=true`): exit 1 if any dist is stale, for
 * CI / release gating.
 *
 * Usage:
 *   npx ts-node scripts/verify-plugin-dists.ts
 *   npm run verify:plugin-dists
 *   VERIFY_STRICT=true npm run verify:plugin-dists
 */

import * as fs from 'fs';
import * as path from 'path';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DistStatus = 'PASS' | 'STALE' | 'SKIP';

export interface DistCheckResult {
  pkg: string; // friendly path, e.g. "../sas-drum-plugin"
  status: DistStatus;
  message: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SAS_APP_ROOT = path.resolve(__dirname, '..');

// Source extensions whose edits imply the dist needs a rebuild. Deliberately
// excludes `.json` (package.json version bumps would cause noisy false STALEs).
const SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);

// Directories never counted as "source": build output, deps, VCS, test/coverage.
const IGNORE_DIRS = new Set(['dist', 'node_modules', '.git', 'coverage', 'build', '.turbo']);

// ---------------------------------------------------------------------------
// Helpers (exported for testing)
// ---------------------------------------------------------------------------

/**
 * Newest mtime (ms) among source files under `dir`, recursively, skipping
 * IGNORE_DIRS and non-source extensions. Returns 0 if no source files found.
 */
export function newestSourceMtime(dir: string): number {
  let newest = 0;
  const walk = (d: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name)) continue;
        walk(path.join(d, ent.name));
      } else if (ent.isFile() && SOURCE_EXTS.has(path.extname(ent.name))) {
        try {
          const m = fs.statSync(path.join(d, ent.name)).mtimeMs;
          if (m > newest) newest = m;
        } catch {
          /* unreadable file — ignore */
        }
      }
    }
  };
  walk(dir);
  return newest;
}

/**
 * Resolve the built entry file for a package from its package.json `main`
 * (falling back to `module`). Returns an absolute path, or null if neither is
 * declared.
 */
export function resolveDistEntry(pkgDir: string): string | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf-8')) as {
      main?: string;
      module?: string;
    };
    const entry = pkg.main ?? pkg.module;
    return entry ? path.resolve(pkgDir, entry) : null;
  } catch {
    return null;
  }
}

/**
 * Compare a package's newest source mtime against its built entry's mtime.
 * STALE if the entry is missing or older than the newest source file.
 */
export function checkPackage(pkgDir: string): DistCheckResult {
  const friendly = path.relative(SAS_APP_ROOT, pkgDir) || path.basename(pkgDir);
  const rebuildHint = `cd ${friendly} && npm run build`;

  if (!fs.existsSync(pkgDir)) {
    return { pkg: friendly, status: 'SKIP', message: 'package directory not found' };
  }

  const distEntry = resolveDistEntry(pkgDir);
  if (!distEntry) {
    return { pkg: friendly, status: 'SKIP', message: 'no main/module entry declared — not a built package' };
  }
  if (!fs.existsSync(distEntry)) {
    return { pkg: friendly, status: 'STALE', message: `dist not built — run \`${rebuildHint}\`` };
  }

  const distMtime = fs.statSync(distEntry).mtimeMs;
  const srcMtime = newestSourceMtime(pkgDir);

  if (srcMtime > distMtime) {
    const ageMin = Math.max(1, Math.round((srcMtime - distMtime) / 60000));
    return {
      pkg: friendly,
      status: 'STALE',
      message: `source is newer than dist (by ~${ageMin} min) — run \`${rebuildHint}\``,
    };
  }
  return { pkg: friendly, status: 'PASS', message: 'dist is up to date' };
}

/**
 * The app's own plugin/SDK packages, which it loads at runtime from a built
 * entry. Derived from sas-app's package.json `file:` deps under the
 * `@signalsandsorcery/` scope that declare a `build` script. The scope filter
 * deliberately excludes other file: deps (e.g. the `@errantry/*` test harness)
 * that build to dist too but don't affect the running app — checking them would
 * only add noise to the preelectron:dev heads-up.
 */
export function resolvePluginPackages(sasAppRoot: string, scopePrefix = '@signalsandsorcery/'): string[] {
  let pkgJson: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try {
    pkgJson = JSON.parse(fs.readFileSync(path.join(sasAppRoot, 'package.json'), 'utf-8'));
  } catch {
    return [];
  }
  const deps = { ...pkgJson.dependencies, ...pkgJson.devDependencies };
  const dirs: string[] = [];
  for (const [name, spec] of Object.entries(deps)) {
    if (!name.startsWith(scopePrefix)) continue;
    if (typeof spec !== 'string' || !spec.startsWith('file:')) continue;
    const abs = path.resolve(sasAppRoot, spec.slice('file:'.length));
    const subPkgPath = path.join(abs, 'package.json');
    if (!fs.existsSync(subPkgPath)) continue;
    try {
      const sub = JSON.parse(fs.readFileSync(subPkgPath, 'utf-8')) as { scripts?: Record<string, string> };
      if (sub.scripts?.build) dirs.push(abs);
    } catch {
      /* unreadable sub-package — skip */
    }
  }
  return dirs.sort();
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export interface RunResult {
  results: DistCheckResult[];
  stale: number;
  success: boolean; // false only matters in strict mode
}

export function runChecks(sasAppRoot: string): RunResult {
  const results = resolvePluginPackages(sasAppRoot).map(checkPackage);
  const stale = results.filter((r) => r.status === 'STALE').length;
  return { results, stale, success: stale === 0 };
}

function printResults(run: RunResult, strict: boolean): void {
  console.log('\n-- Plugin dist freshness --');
  for (const r of run.results) {
    const tag =
      r.status === 'PASS'
        ? '\x1b[32m[PASS]\x1b[0m'
        : r.status === 'STALE'
          ? '\x1b[33m[STALE]\x1b[0m'
          : '\x1b[90m[SKIP]\x1b[0m';
    console.log(`  ${tag} ${r.pkg}: ${r.message}`);
  }

  if (run.stale > 0) {
    console.log(
      `\n\x1b[33m⚠ ${run.stale} plugin dist(s) are stale.\x1b[0m The running app loads the ` +
        `COMPILED dist, so source edits won't take effect until you rebuild (commands above).`,
    );
    if (!strict) {
      console.log('  (warn-only — pass --strict or set VERIFY_STRICT=true to make this fatal.)');
    }
  } else {
    console.log('\n\x1b[32mAll plugin dists are up to date.\x1b[0m');
  }
}

// Only run when executed directly.
if (require.main === module) {
  const strict = process.argv.includes('--strict') || process.env.VERIFY_STRICT === 'true';
  const run = runChecks(SAS_APP_ROOT);
  printResults(run, strict);
  process.exit(strict && !run.success ? 1 : 0);
}
