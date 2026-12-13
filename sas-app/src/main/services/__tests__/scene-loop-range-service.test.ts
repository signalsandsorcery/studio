/**
 * scene-loop-range-service — the ephemeral per-scene sub-loop store (loop
 * markers). Pure in-memory; validates against the scene's bar count, keeps
 * "no sub-loop" single-represented (full range → cleared), and re-fits stored
 * windows when a scene's bar count changes.
 */

import { SceneLoopRangeService } from '../scene-loop-range-service';

describe('SceneLoopRangeService', () => {
  let service: SceneLoopRangeService;

  beforeEach(() => {
    service = new SceneLoopRangeService();
  });

  it('get returns null for an unknown scene', () => {
    expect(service.get('nope')).toBeNull();
  });

  it('set stores a valid sub-range and get returns it', () => {
    const result = service.set('s1', { startBar: 1, endBar: 2 }, 16);
    expect(result).toEqual({ ok: true, range: { startBar: 1, endBar: 2 } });
    expect(service.get('s1')).toEqual({ startBar: 1, endBar: 2 });
  });

  it('set(null) clears', () => {
    service.set('s1', { startBar: 1, endBar: 2 }, 16);
    expect(service.set('s1', null, 16)).toEqual({ ok: true, range: null });
    expect(service.get('s1')).toBeNull();
  });

  it('a full-scene range normalizes to cleared', () => {
    service.set('s1', { startBar: 2, endBar: 4 }, 16);
    const result = service.set('s1', { startBar: 0, endBar: 16 }, 16);
    expect(result).toEqual({ ok: true, range: null });
    expect(service.get('s1')).toBeNull();
  });

  it('rejects invalid ranges without touching the stored value', () => {
    service.set('s1', { startBar: 1, endBar: 2 }, 16);
    const result = service.set('s1', { startBar: 5, endBar: 3 }, 16);
    expect(result.ok).toBe(false);
    expect(service.get('s1')).toEqual({ startBar: 1, endBar: 2 }); // unchanged
    expect(service.set('s2', { startBar: 0, endBar: 20 }, 16).ok).toBe(false);
    expect(service.get('s2')).toBeNull();
  });

  describe('clampToBars (scene:setBars re-fit)', () => {
    it('no-ops when no range is stored', () => {
      expect(service.clampToBars('s1', 4)).toEqual({ changed: false, range: null });
    });

    it('no-ops when the range still fits', () => {
      service.set('s1', { startBar: 1, endBar: 2 }, 16);
      expect(service.clampToBars('s1', 8)).toEqual({
        changed: false,
        range: { startBar: 1, endBar: 2 },
      });
    });

    it('shrinks a range that overhangs the new length', () => {
      service.set('s1', { startBar: 4, endBar: 12 }, 16);
      expect(service.clampToBars('s1', 8)).toEqual({
        changed: true,
        range: { startBar: 4, endBar: 8 },
      });
      expect(service.get('s1')).toEqual({ startBar: 4, endBar: 8 });
    });

    it('clears when the clamped window covers the whole (smaller) scene', () => {
      service.set('s1', { startBar: 0, endBar: 8 }, 16);
      expect(service.clampToBars('s1', 8)).toEqual({ changed: true, range: null });
      expect(service.get('s1')).toBeNull();
    });

    it('clears when the range is fully stranded past the new length', () => {
      service.set('s1', { startBar: 8, endBar: 12 }, 16);
      // New length 4: start pins to bar 3, end to 4 → [3, 4) survives...
      expect(service.clampToBars('s1', 4)).toEqual({
        changed: true,
        range: { startBar: 3, endBar: 4 },
      });
      // ...but with a 1-bar scene nothing sub-scene can survive.
      service.set('s2', { startBar: 8, endBar: 12 }, 16);
      expect(service.clampToBars('s2', 1)).toEqual({ changed: true, range: null });
    });
  });

  it('clear / clearAll / getMany', () => {
    service.set('a', { startBar: 0, endBar: 1 }, 4);
    service.set('b', { startBar: 2, endBar: 4 }, 8);
    expect(service.getMany(['a', 'b', 'c'])).toEqual({
      a: { startBar: 0, endBar: 1 },
      b: { startBar: 2, endBar: 4 },
      c: null,
    });
    service.clear('a');
    expect(service.get('a')).toBeNull();
    expect(service.get('b')).not.toBeNull();
    service.clearAll();
    expect(service.get('b')).toBeNull();
  });
});
