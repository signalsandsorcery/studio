/**
 * Guard: never `jest.mock('<module>', factory, { virtual: true })` a module
 * that actually resolves on disk.
 *
 * Why (2026-07-03 rotating mock-miss flake): jest-runner shares ONE Resolver —
 * including its `_moduleIDCache` — across every test file a worker runs
 * (jest-runner/build/testWorker.js keeps a module-level resolver map), but
 * `Resolver.getModuleID()`'s cache key omits the per-file `virtualMocks`
 * state. A suite that virtual-mocks an INSTALLED module (e.g. 'electron')
 * makes every module-ID for that specifier collapse to `user:<bareName>:`,
 * and those IDs get cached under shared `(requiring-file, specifier)` keys.
 * A LATER suite in the same worker that mocks the same module normally then
 * registers its mock under the real-path ID while its SUT's lookup hits the
 * stale bare-name ID — the explicit mock is silently skipped and the REAL
 * module loads. Observed as rotating full-run-only failures (analytics /
 * gateway-client / token-storage "0 calls" mock assertions) that always pass
 * in isolation, appearing or vanishing with machine load because load
 * changes which suites share a worker.
 *
 * `virtual: true` exists ONLY for modules that do not exist on disk. For an
 * installed module a plain `jest.mock('<module>', factory)` behaves
 * identically for the mocking suite — and does not poison sibling suites.
 */
import * as fs from 'fs';
import * as path from 'path';

const APP_ROOT = path.join(__dirname, '..', '..', '..');
const SCAN_ROOTS = ['src', 'cli'].map((dir: string) => path.join(APP_ROOT, dir));
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.jest-cache']);

// How far back (in characters) from a `virtual: true` we look for its
// enclosing jest.mock( call. Mock factories in this repo are small; 2000
// chars is generous while keeping unrelated earlier mocks out of range.
const MOCK_CALL_LOOKBACK_CHARS = 2000;

interface VirtualMockSite {
  file: string;
  specifier: string;
}

function collectTestFiles(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) {
    return;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestFiles(full, out);
    } else if (/\.test\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
}

function findVirtualMockSites(file: string): VirtualMockSite[] {
  const content = fs.readFileSync(file, 'utf8');
  const sites: VirtualMockSite[] = [];
  const virtualPattern = /virtual:\s*true/g;
  let match: RegExpExecArray | null;
  while ((match = virtualPattern.exec(content)) !== null) {
    const windowStart = Math.max(0, match.index - MOCK_CALL_LOOKBACK_CHARS);
    const windowText = content.slice(windowStart, match.index);
    const mockCallStart = windowText.lastIndexOf('jest.mock(');
    if (mockCallStart === -1) {
      continue; // `virtual: true` unrelated to a jest.mock call
    }
    const specifierMatch = windowText.slice(mockCallStart).match(/jest\.mock\(\s*['"]([^'"]+)['"]/);
    if (specifierMatch) {
      sites.push({ file, specifier: specifierMatch[1] });
    }
  }
  return sites;
}

function resolvesOnDisk(specifier: string, fromDir: string): boolean {
  if (specifier.startsWith('.') || specifier.startsWith('/')) {
    const base = path.resolve(fromDir, specifier);
    const candidates = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      `${base}.json`,
      path.join(base, 'index.ts'),
      path.join(base, 'index.tsx'),
      path.join(base, 'index.js'),
    ];
    return candidates.some((candidate: string) => {
      return fs.existsSync(candidate) && fs.statSync(candidate).isFile();
    });
  }
  try {
    require.resolve(specifier, { paths: [fromDir] });
    return true;
  } catch {
    return false;
  }
}

describe('no virtual mocks of installed modules', () => {
  const testFiles: string[] = [];
  for (const root of SCAN_ROOTS) {
    collectTestFiles(root, testFiles);
  }

  it('scans a plausible number of test files', () => {
    expect(testFiles.length).toBeGreaterThan(100);
  });

  it('flags no jest.mock(..., { virtual: true }) whose module resolves on disk', () => {
    const offenders: string[] = [];
    for (const file of testFiles) {
      for (const site of findVirtualMockSites(file)) {
        if (resolvesOnDisk(site.specifier, path.dirname(file))) {
          offenders.push(
            `${path.relative(APP_ROOT, site.file)} virtual-mocks '${site.specifier}', which resolves on disk`
          );
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
