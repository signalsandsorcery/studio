import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import * as root from '../index';
import { CONTRACT_VERSION } from '../version';

describe('CONTRACT_VERSION', () => {
  it('is the package version (one number to bump, never two that drift)', () => {
    const pkg = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json'), 'utf8'));
    expect(CONTRACT_VERSION).toBe(pkg.version);
  });

  it('is exported from the package root, with the phase rule', () => {
    expect(root.CONTRACT_VERSION).toBe(CONTRACT_VERSION);
    expect(root.wrapPhase(-4, 16)).toBe(12);
    expect(root.wrapPhase(16 - 1e-12, 16)).toBe(0);
    expect(root.PHASE_EPS).toBe(1e-9);
  });
});
