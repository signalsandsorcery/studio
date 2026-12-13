/**
 * Unit tests for transition key compatibility (parse + score + relationship).
 */

import {
  COMPATIBLE_SCORE_THRESHOLD,
  computeKeyCompatibility,
  parseSceneKey,
} from '../transition-key-compatibility';
import type { QuarterBarChordGrid } from '../../../shared/types/transition-plan.types';

describe('parseSceneKey', () => {
  it('parses "C major" / "c# minor" / "Db minor" / "A"', () => {
    expect(parseSceneKey('C major')).toEqual({ tonic: 'C', mode: 'major' });
    expect(parseSceneKey('c# minor')).toEqual({ tonic: 'C#', mode: 'minor' });
    expect(parseSceneKey('Db minor')).toEqual({ tonic: 'Db', mode: 'minor' });
    expect(parseSceneKey('db minor')).toEqual({ tonic: 'Db', mode: 'minor' });
    expect(parseSceneKey('EB major')).toEqual({ tonic: 'Eb', mode: 'major' });
    expect(parseSceneKey('A')).toEqual({ tonic: 'A', mode: 'major' });
  });

  it('returns null for unparseable keys', () => {
    expect(parseSceneKey('H major')).toBeNull();
    expect(parseSceneKey('')).toBeNull();
    expect(parseSceneKey(null)).toBeNull();
    expect(parseSceneKey(undefined)).toBeNull();
  });
});

describe('computeKeyCompatibility', () => {
  it('same key → relationship same, score 100, compatible', () => {
    const r = computeKeyCompatibility('C major', 'C major');
    expect(r.relationship).toBe('same');
    expect(r.score).toBe(100);
    expect(r.compatible).toBe(true);
  });

  it('relative keys (C major / A minor) → relative, compatible', () => {
    const r = computeKeyCompatibility('C major', 'A minor');
    expect(r.relationship).toBe('relative');
    expect(r.compatible).toBe(true);
  });

  it('parallel keys (C major / C minor) → parallel, compatible', () => {
    const r = computeKeyCompatibility('C major', 'C minor');
    expect(r.relationship).toBe('parallel');
    expect(r.compatible).toBe(true);
  });

  it('dominant (C major / G major) → near, compatible', () => {
    const r = computeKeyCompatibility('C major', 'G major');
    expect(r.relationship).toBe('near');
    expect(r.compatible).toBe(true);
  });

  it('distant keys (C major / F# major) → distant, NOT compatible', () => {
    const r = computeKeyCompatibility('C major', 'F# major');
    expect(r.relationship).toBe('distant');
    expect(r.compatible).toBe(false);
    expect(r.score).toBeLessThan(COMPATIBLE_SCORE_THRESHOLD);
  });

  it('unparseable key → distant + incompatible (safe default = mask)', () => {
    const r = computeKeyCompatibility('garbage', 'C major');
    expect(r.keyA).toBeNull();
    expect(r.compatible).toBe(false);
    expect(r.relationship).toBe('distant');
    expect(r.score).toBe(0);
  });

  it('reports shared chords when grids are supplied', () => {
    const a: QuarterBarChordGrid = {
      '1': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '2': ['G:maj', 'G:maj', 'G:maj', 'G:maj'],
    };
    const b: QuarterBarChordGrid = {
      '1': ['A:min', 'A:min', 'A:min', 'A:min'],
      '2': ['G:maj', 'G:maj', 'G:maj', 'G:maj'],
    };
    const r = computeKeyCompatibility('C major', 'G major', a, b);
    expect(r.sharedChords.some((c) => c.startsWith('G'))).toBe(true);
  });
});
