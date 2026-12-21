import { describe, expect, it } from '@jest/globals';
import {
  DEFAULT_ENGINE_BPM,
  MAX_ENGINE_BPM,
  MIN_ENGINE_BPM,
  clampEngineBpm,
  safeEngineBpm,
} from '../bpm-clamp';

describe('bpm-clamp (shared Web + Electron engine BPM bounds)', () => {
  it('clampEngineBpm clamps finite values to [20, 300] and falls back for invalid inputs', () => {
    expect(clampEngineBpm(140)).toBe(140);
    expect(clampEngineBpm(5)).toBe(MIN_ENGINE_BPM);
    expect(clampEngineBpm(999)).toBe(MAX_ENGINE_BPM);
    expect(clampEngineBpm(Number.NaN)).toBe(DEFAULT_ENGINE_BPM);
    expect(clampEngineBpm(Number.POSITIVE_INFINITY)).toBe(DEFAULT_ENGINE_BPM);
    expect(clampEngineBpm('140')).toBe(DEFAULT_ENGINE_BPM);
    expect(clampEngineBpm(undefined, 128)).toBe(128);
  });

  it('safeEngineBpm falls back below MIN_ENGINE_BPM and clamps above MAX_ENGINE_BPM', () => {
    expect(safeEngineBpm(128)).toBe(128);
    expect(safeEngineBpm(20)).toBe(20);
    expect(safeEngineBpm(19)).toBe(DEFAULT_ENGINE_BPM);
    expect(safeEngineBpm(0)).toBe(DEFAULT_ENGINE_BPM);
    expect(safeEngineBpm(400)).toBe(MAX_ENGINE_BPM);
    expect(safeEngineBpm(Number.NaN)).toBe(DEFAULT_ENGINE_BPM);
    expect(safeEngineBpm(null, 100)).toBe(100);
  });
});
