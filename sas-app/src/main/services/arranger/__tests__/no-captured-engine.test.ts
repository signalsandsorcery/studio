/**
 * S-240 guard: no arranger file captures an engine INSTANCE: an engine restart replaces the shared
 * instance, and a captured one stays dead (10-04: arrangement Play broken after EngineRecovery).
 * S-591C removed the long-lived runtime and prep that held a live handle. A per-call
 * `await getSharedEngine()` is fine only where the result dies with the call — those files are
 * listed here, each with why.
 */
import * as fs from 'fs';
import * as path from 'path';

const DIR = path.join(__dirname, '..');
/** Files whose `await getSharedEngine()` is per call (the instance never outlives it). */
const PER_CALL_OK: Record<string, string> = {};

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : sources(p);
    return e.name.endsWith('.ts') ? [p] : [];
  });
}

describe('S-240: no captured engine instance in the arranger', () => {
  it('no other arranger file captures an instance (add a per-call file to PER_CALL_OK with its reason)', () => {
    const offenders = sources(DIR)
      .filter((f) => /=\s*await getSharedEngine\(\)/.test(fs.readFileSync(f, 'utf-8')))
      .map((f) => path.relative(DIR, f))
      .filter((rel) => !(rel in PER_CALL_OK));
    expect(offenders).toEqual([]);
  });
});
