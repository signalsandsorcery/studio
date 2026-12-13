/**
 * Unit tests for fills/fill-decider (the PURE family/param picker extracted
 * from the retired services/transition-fill-variety).
 *
 * Load-bearing properties:
 *   1. DETERMINISM — same seed + constraints → identical decision, always.
 *   2. VARIETY — different seeds produce a spread of families + density.
 *   3. CONSTRAINTS — explicit family/density override the pick; availableRoles
 *      narrows the family pool to drum-backable families.
 */

import { decideFill, normalizeRoleSet } from '../fill-decider';
import { FILL_FAMILIES, type FillFamily } from '../fill-patterns';

describe('decideFill — determinism', () => {
  it('returns the same decision for the same seed across 100 invocations', () => {
    const first = decideFill({ seed: 'fill-abc-123' });
    for (let i = 0; i < 100; i++) {
      expect(decideFill({ seed: 'fill-abc-123' })).toEqual(first);
    }
  });

  it('accepts a numeric seed and is stable for it', () => {
    const a = decideFill({ seed: 4242 });
    const b = decideFill({ seed: 4242 });
    expect(a).toEqual(b);
  });

  it('differs across seeds (string)', () => {
    const a = decideFill({ seed: 'seed-a' });
    const b = decideFill({ seed: 'seed-b' });
    expect(a).not.toEqual(b);
  });
});

describe('decideFill — always enabled with no role constraint', () => {
  it('enabled=true for any seed when availableRoles is omitted', () => {
    for (let i = 0; i < 50; i++) {
      const d = decideFill({ seed: `any-${i}` });
      expect(d.enabled).toBe(true);
    }
  });

  it('carries a well-formed params bundle when enabled', () => {
    const d = decideFill({ seed: 'shape', barCount: 4 });
    expect(d.enabled).toBe(true);
    if (!d.enabled) return;
    expect(d.params.barCount).toBe(4);
    expect([1, 2, 3]).toContain(d.params.barFocus);
    expect([8, 16, 32, 'dotted-8']).toContain(d.params.subdivision);
    expect(['sparse', 'medium', 'dense']).toContain(d.params.densityLevel);
    expect([0, 0.55, 0.6]).toContain(d.params.swing);
    expect(['every', 'alt', 'downbeat', 'synco']).toContain(d.params.accentPattern);
    expect(Number.isInteger(d.params.humanizationSeed)).toBe(true);
    expect(Number.isInteger(d.params.noteChoiceSeed)).toBe(true);
  });

  it('threads barCount through to params (2/4/8)', () => {
    for (const barCount of [2, 4, 8] as const) {
      const d = decideFill({ seed: 'bars', barCount });
      expect(d.enabled).toBe(true);
      if (d.enabled) expect(d.params.barCount).toBe(barCount);
    }
  });

  it('defaults barCount to 4 when omitted', () => {
    const d = decideFill({ seed: 'default-bars' });
    expect(d.enabled).toBe(true);
    if (d.enabled) expect(d.params.barCount).toBe(4);
  });
});

describe('decideFill — variety', () => {
  it('selects a variety of families across 500 seeds', () => {
    const families = new Set<FillFamily>();
    for (let i = 0; i < 500; i++) {
      const d = decideFill({ seed: `variety-${i}` });
      if (d.enabled) families.add(d.family);
    }
    expect(families.size).toBeGreaterThanOrEqual(6);
  });

  it('selects a variety of density levels across seeds', () => {
    const densities = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const d = decideFill({ seed: `density-${i}` });
      if (d.enabled) densities.add(d.params.densityLevel);
    }
    expect(densities).toContain('sparse');
    expect(densities).toContain('medium');
    expect(densities).toContain('dense');
  });
});

describe('decideFill — explicit overrides', () => {
  it('honours an explicit family across many seeds', () => {
    for (let i = 0; i < 50; i++) {
      const d = decideFill({ seed: `fam-${i}`, family: 'hat-run' });
      expect(d.enabled).toBe(true);
      if (d.enabled) {
        expect(d.family).toBe('hat-run');
        expect(d.targetRoleFamily).toBe('hats');
      }
    }
  });

  it('honours an explicit density across many seeds', () => {
    for (let i = 0; i < 50; i++) {
      const d = decideFill({ seed: `den-${i}`, density: 'dense' });
      expect(d.enabled).toBe(true);
      if (d.enabled) expect(d.params.densityLevel).toBe('dense');
    }
  });

  it('targetRoleFamily always agrees with the chosen family', () => {
    const expectedRole: Record<FillFamily, string> = {
      'kick-ramp': 'kicks',
      'kick-pulse': 'kicks',
      'snare-roll': 'snares',
      'snare-build': 'snares',
      'hat-run': 'hats',
      'perc-fill': 'perc',
      'crash-hit': 'cymbals',
      'ghost-tease': 'kicks',
    };
    for (const family of FILL_FAMILIES) {
      const d = decideFill({ seed: 'role-agree', family });
      expect(d.enabled).toBe(true);
      if (d.enabled) expect(d.targetRoleFamily).toBe(expectedRole[family]);
    }
  });
});

describe('decideFill — availableRoles constraint', () => {
  it('never picks a family unsupported by the available roles (snares-only)', () => {
    for (let i = 0; i < 100; i++) {
      const d = decideFill({ seed: `snares-only-${i}`, availableRoles: ['snares'] });
      expect(d.enabled).toBe(true);
      if (d.enabled) {
        // snares-only → snare-targeting families OR ghost-tease (accepts snares).
        expect(['snare-roll', 'snare-build', 'ghost-tease']).toContain(d.family);
      }
    }
  });

  it('a generic "drums" role keeps every family eligible', () => {
    const families = new Set<FillFamily>();
    for (let i = 0; i < 300; i++) {
      const d = decideFill({ seed: `drums-${i}`, availableRoles: ['drums'] });
      if (d.enabled) families.add(d.family);
    }
    expect(families.size).toBeGreaterThanOrEqual(6);
  });

  it('disabled when availableRoles contains no drum role (purely melodic)', () => {
    for (let i = 0; i < 20; i++) {
      const d = decideFill({ seed: `melodic-${i}`, availableRoles: ['bass', 'keys', 'pads'] });
      expect(d.enabled).toBe(false);
    }
  });

  it('recognizes compound role tokens like "drums + perc"', () => {
    const d = decideFill({ seed: 'compound', availableRoles: ['drums + perc'] });
    expect(d.enabled).toBe(true);
  });
});

describe('normalizeRoleSet', () => {
  it('keeps canonical drum roles and drops non-drum ones', () => {
    const set = normalizeRoleSet(['kicks', 'bass', 'snares', 'pads']);
    expect(set.has('kicks')).toBe(true);
    expect(set.has('snares')).toBe(true);
    expect(set.has('bass')).toBe(false);
    expect(set.has('pads')).toBe(false);
  });

  it('tokenizes compound / punctuated strings', () => {
    const set = normalizeRoleSet(['808s / kicks', 'hats-closed']);
    expect(set.has('kicks')).toBe(true);
    expect(set.has('808s')).toBe(true);
  });

  it('ignores non-string entries defensively', () => {
    const set = normalizeRoleSet(['kicks', undefined as unknown as string, 'snares']);
    expect(set.has('kicks')).toBe(true);
    expect(set.has('snares')).toBe(true);
  });
});
