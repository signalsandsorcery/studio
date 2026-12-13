/**
 * @jest-environment node
 *
 * S-866 A1+A2 (ADR 0010 S-866 amendment section 14): no recording module imports `better-sqlite3`. The recording
 * store is the record (D-674); the app keeps no ledger of its own. A static walk of the import graph (static
 * imports, `import()` and `require()` of relative paths) from each recording module must never reach the SQLite
 * addon or the music database module. The walk stops at the shared engine client (`src/audio-engine/`): every module
 * that talks to the engine imports it, and it is not a recording module.
 */
import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const SRC = path.resolve(__dirname, '../../..');
const ROOTS = [
  'main/services/core-recording-store.ts',
  'main/services/store-recording-lab.ts',
  'main/tools/core/core-recording-store-handlers.ts',
  'main/services/input-calibration-service.ts',
];
const FORBIDDEN = [/^better-sqlite3$/, /music-engine\/database(\/index)?$/];
const SPEC = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;

function resolve(from: string, spec: string): string | null {
  const base = path.resolve(path.dirname(from), spec);
  for (const c of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  return null;
}

/** Every forbidden import reachable from `root`, as the chain that reaches it. */
function forbiddenFrom(root: string): string[] {
  const seen = new Set<string>();
  const hits: string[] = [];
  const walk = (file: string, chain: string[]): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = fs.readFileSync(file, 'utf8').replace(/^\s*(\/\/|\*).*$/gm, '');
    for (const m of text.matchAll(SPEC)) {
      const spec = m[1];
      const at = [...chain, path.relative(SRC, file)];
      if (FORBIDDEN.some((f) => f.test(spec))) hits.push(`${at.join(' -> ')} -> ${spec}`);
      if (!spec.startsWith('.')) continue;
      const next = resolve(file, spec);
      if (next && !path.relative(SRC, next).startsWith(`audio-engine${path.sep}`)) walk(next, at);
    }
  };
  walk(path.join(SRC, root), []);
  return hits;
}

describe('S-866: no recording module imports better-sqlite3', () => {
  it.each(ROOTS)('%s reaches no SQLite', (root) => {
    expect(fs.existsSync(path.join(SRC, root))).toBe(true);
    expect(forbiddenFrom(root)).toEqual([]);
  });

  it('the walk sees a forbidden import (a module known to reach the database)', () => {
    expect(forbiddenFrom('main/services/project-switch-service.ts').length).toBeGreaterThan(0);
  });
});
