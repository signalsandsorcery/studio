/**
 * S-655 guard (red team NIT): `getEntityData` answers values as the core stores them, so a field blob is still its
 * marker there. Only core-entity-data.ts (`readEntityData`, which rehydrates) and the track-existence probe in
 * core-panel-data-storage.ts (which reads no value) may call it. Any other reader goes through `readEntityData`.
 */

import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const SRC = path.resolve(__dirname, '../../..');
const ALLOWED: Record<string, number> = {
  'main/services/core-entity-data.ts': 2,
  'main/services/core-panel-data-storage.ts': 1,
};

function sources(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === '__tests__' || e.name === 'node_modules') continue;
      sources(p, out);
    } else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) {
      out.push(p);
    }
  }
  return out;
}

describe('S-655: who may call getEntityData', () => {
  it('only the rehydrating reader and the track-existence probe', () => {
    const found: Record<string, number> = {};
    for (const f of sources(SRC)) {
      const rel = path.relative(SRC, f).split(path.sep).join('/');
      if (rel === 'main/services/core-app-data.ts') continue; // the definition
      const n = (fs.readFileSync(f, 'utf8').match(/\.getEntityData\s*\(/g) ?? []).length;
      if (n > 0) found[rel] = n;
    }
    expect(found).toEqual(ALLOWED);
  });

  it('the probe reads existence only (its values are never used)', () => {
    const src = fs.readFileSync(path.join(SRC, 'main/services/core-panel-data-storage.ts'), 'utf8');
    const line = src.split('\n').find((l) => l.includes('.getEntityData(')) ?? '';
    expect(line).toMatch(/const probe = await coreAppDataClient\(\)\.getEntityData\(\{ kind: 'track', id: trackId \}/);
    expect(src).not.toMatch(/probe\.data/);
  });
});
