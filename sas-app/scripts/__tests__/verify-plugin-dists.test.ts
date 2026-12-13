import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  newestSourceMtime,
  resolveDistEntry,
  checkPackage,
  resolvePluginPackages,
} from '../verify-plugin-dists';

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-plugin-dists-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const BASE = 1_700_000_000_000; // fixed epoch ms for deterministic mtimes

/**
 * Minimal built package: package.json (main → dist/index.js) + a source file +
 * (optionally) a dist entry. dist mtime = BASE; source mtime = BASE + srcOffsetMs
 * (negative = source older than dist → up to date; positive = stale).
 */
function makePackage(
  dir: string,
  opts: { withDist?: boolean; srcOffsetMs?: number; main?: string | null; withBuild?: boolean } = {},
): void {
  const { withDist = true, srcOffsetMs = -60_000, main = './dist/index.js', withBuild = true } = opts;
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: path.basename(dir),
      ...(main ? { main } : {}),
      scripts: withBuild ? { build: 'tsup' } : {},
    }),
  );
  const srcFile = path.join(dir, 'src', 'index.ts');
  fs.writeFileSync(srcFile, '// source');

  if (withDist) {
    const distEntry = path.join(dir, 'dist', 'index.js');
    fs.mkdirSync(path.dirname(distEntry), { recursive: true });
    fs.writeFileSync(distEntry, '// built');
    fs.utimesSync(distEntry, new Date(BASE), new Date(BASE));
  }
  fs.utimesSync(srcFile, new Date(BASE + srcOffsetMs), new Date(BASE + srcOffsetMs));
}

describe('newestSourceMtime', () => {
  it('returns the newest source mtime, ignoring dist/ and non-source files', () => {
    const dir = path.join(tmp, 'pkg');
    makePackage(dir, { srcOffsetMs: -60_000 });
    // package.json (.json) and dist/index.js are excluded; only src/index.ts counts.
    expect(newestSourceMtime(dir)).toBe(BASE - 60_000);
  });

  it('ignores node_modules', () => {
    const dir = path.join(tmp, 'pkg');
    makePackage(dir, { srcOffsetMs: -60_000 });
    const nm = path.join(dir, 'node_modules', 'dep');
    fs.mkdirSync(nm, { recursive: true });
    const planted = path.join(nm, 'index.ts');
    fs.writeFileSync(planted, '// dep');
    fs.utimesSync(planted, new Date(BASE + 999_999), new Date(BASE + 999_999)); // much newer
    expect(newestSourceMtime(dir)).toBe(BASE - 60_000); // node_modules ignored
  });
});

describe('resolveDistEntry', () => {
  it('resolves main to an absolute path', () => {
    const dir = path.join(tmp, 'pkg');
    makePackage(dir);
    expect(resolveDistEntry(dir)).toBe(path.join(dir, 'dist', 'index.js'));
  });

  it('returns null when no main/module is declared', () => {
    const dir = path.join(tmp, 'pkg');
    makePackage(dir, { main: null });
    expect(resolveDistEntry(dir)).toBeNull();
  });
});

describe('checkPackage', () => {
  it('PASS when dist is newer than source', () => {
    const dir = path.join(tmp, 'fresh');
    makePackage(dir, { srcOffsetMs: -60_000 });
    expect(checkPackage(dir).status).toBe('PASS');
  });

  it('STALE when source is newer than dist (the original bug)', () => {
    const dir = path.join(tmp, 'stale');
    makePackage(dir, { srcOffsetMs: +60_000 });
    const result = checkPackage(dir);
    expect(result.status).toBe('STALE');
    expect(result.message).toMatch(/npm run build/);
  });

  it('STALE when the dist entry is missing entirely', () => {
    const dir = path.join(tmp, 'unbuilt');
    makePackage(dir, { withDist: false });
    expect(checkPackage(dir).status).toBe('STALE');
  });

  it('SKIP when the directory does not exist', () => {
    expect(checkPackage(path.join(tmp, 'nope')).status).toBe('SKIP');
  });

  it('SKIP when no main/module entry is declared', () => {
    const dir = path.join(tmp, 'nomain');
    makePackage(dir, { main: null });
    expect(checkPackage(dir).status).toBe('SKIP');
  });
});

describe('resolvePluginPackages', () => {
  it('returns only in-scope file: deps that declare a build script', () => {
    const root = path.join(tmp, 'app');
    fs.mkdirSync(root, { recursive: true });
    makePackage(path.join(tmp, 'a')); // @x file: + build
    makePackage(path.join(tmp, 'b')); // @x file: + build
    makePackage(path.join(tmp, 'nobuild'), { withBuild: false }); // @x file: but no build script
    makePackage(path.join(tmp, 'other')); // out-of-scope file: + build (e.g. test harness)

    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'app',
        dependencies: {
          '@x/a': 'file:../a',
          '@x/nobuild': 'file:../nobuild',
          '@other/harness': 'file:../other', // different scope → excluded
          '@x/registry': '^1.0.0', // not a file: dep → excluded
        },
        devDependencies: { '@x/b': 'file:../b' },
      }),
    );

    expect(resolvePluginPackages(root, '@x/')).toEqual([path.join(tmp, 'a'), path.join(tmp, 'b')]);
  });
});
