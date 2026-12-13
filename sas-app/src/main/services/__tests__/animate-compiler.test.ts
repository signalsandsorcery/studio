/**
 * Animate compiler — pure mapping + validation coverage.
 *
 * Load-bearing cases:
 *   - validation: unsupported (later-slice) types, reactive listen rules,
 *     target∩source feedback rejection, unknown-param rejection,
 *   - slot model: type → slot mapping and enabled-only conflict detection,
 *   - compilation: pumper ghost grid, duck onset passthrough, autopan phase
 *     spread, gate pattern cleaning, dj-filter/riser sweep configs, fade
 *     curve endpoints (seconds domain),
 *   - clears: idle configs per slot,
 *   - animateDigestForTrack: enabled-only, target-filtered, stable digest
 *     (real in-memory SQLite per the seed-over-mocks rule).
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type Database from 'better-sqlite3';
import {
  ANIMATE_KEY,
  ANIMATE_PLUGIN_ID,
  animateDigestForTrack,
  clearPushForSlot,
  compileAnimation,
  findSlotConflict,
  ghostGrid,
  slotForType,
  validateAnimationSpec,
  type AnimateSceneShape,
} from '../animate-compiler';
import type { AnimationSpec } from '../../../shared/types/plugin-sdk.types';
import { createTestDatabase, seedProject, seedScene, type ProjectSeed, type SceneSeed } from '../../../test/helpers/create-test-database';

const SHAPE: AnimateSceneShape = { barQn: 4, loopLengthQn: 16, bpm: 120 };

function spec(overrides: Partial<AnimationSpec>): AnimationSpec {
  return {
    id: 'anim-1',
    type: 'autopan',
    enabled: true,
    targets: ['t1'],
    params: { amount: 0.7 },
    ...overrides,
  };
}

describe('validateAnimationSpec', () => {
  it('rejects later-slice types with the supported list', () => {
    expect(() => validateAnimationSpec(spec({ type: 'washout' }))).toThrow(/not available yet/);
    expect(() => validateAnimationSpec(spec({ type: 'sidechain-filter' }))).toThrow(/not available yet/);
  });

  it('requires targets and a numeric amount', () => {
    expect(() => validateAnimationSpec(spec({ targets: [] }))).toThrow(/at least one target/);
    expect(() =>
      validateAnimationSpec(spec({ params: {} as AnimationSpec['params'] }))
    ).toThrow(/amount/);
  });

  it('rejects duplicate targets', () => {
    expect(() => validateAnimationSpec(spec({ targets: ['t1', 't1'] }))).toThrow(/twice/);
  });

  it('reactive types need listen sources; others must not carry them', () => {
    expect(() => validateAnimationSpec(spec({ type: 'duck' }))).toThrow(/listens to source/);
    expect(() =>
      validateAnimationSpec(
        spec({ type: 'autopan', listen: { sources: ['s1'], derive: 'midi-onsets' } })
      )
    ).toThrow(/does not take listen/);
  });

  it('rejects the animate-what-you-listen-to feedback shape', () => {
    expect(() =>
      validateAnimationSpec(
        spec({ type: 'duck', targets: ['t1'], listen: { sources: ['t1'], derive: 'midi-onsets' } })
      )
    ).toThrow(/feedback/);
  });

  it('rejects audio derives until the analysis slice ships', () => {
    expect(() =>
      validateAnimationSpec(
        spec({ type: 'duck', listen: { sources: ['s1'], derive: 'audio-onsets' } })
      )
    ).toThrow(/not available yet/);
  });

  it('rejects params a type does not use', () => {
    expect(() =>
      validateAnimationSpec(spec({ type: 'pumper', params: { amount: 0.5, baseHz: 400 } }))
    ).toThrow(/does not use param 'baseHz'/);
  });

  it('accepts a fully-specified reactive duck', () => {
    expect(() =>
      validateAnimationSpec(
        spec({
          type: 'duck',
          params: { amount: 0.6, presetId: 'hard' },
          listen: { sources: ['s1', 's2'], derive: 'midi-onsets' },
        })
      )
    ).not.toThrow();
  });
});

describe('slot model', () => {
  it('maps types to their engine slot', () => {
    expect(slotForType('pumper')).toBe('ducker');
    expect(slotForType('duck')).toBe('ducker');
    expect(slotForType('fade-in')).toBe('volume-curve');
    expect(slotForType('fade-out')).toBe('volume-curve');
    expect(slotForType('autopan')).toBe('motion');
    expect(slotForType('dj-filter')).toBe('motion');
  });

  it('detects conflicts only among ENABLED animations sharing a target + slot', () => {
    const gate = spec({ id: 'a', type: 'trance-gate', targets: ['t1', 't2'] });
    const pan = spec({ id: 'b', type: 'autopan', targets: ['t2'] });
    const conflict = findSlotConflict(pan, [gate]);
    expect(conflict).toEqual({ animationId: 'a', trackDbId: 't2', slot: 'motion' });

    // Different slot on the same target — no conflict.
    expect(findSlotConflict(spec({ id: 'c', type: 'pumper', targets: ['t2'] }), [gate])).toBeNull();
    // Disabled claimant — no conflict.
    expect(findSlotConflict(pan, [{ ...gate, enabled: false }])).toBeNull();
    // Disabled candidate — no conflict.
    expect(findSlotConflict({ ...pan, enabled: false }, [gate])).toBeNull();
  });
});

describe('compileAnimation', () => {
  it('pumper: ghost grid at the rate step, duck preset carried', () => {
    const compiled = compileAnimation(
      spec({ type: 'pumper', params: { amount: 0.6, rateQn: 1, presetId: 'hard' } }),
      SHAPE
    );
    expect(compiled.pushes).toHaveLength(1);
    const push = compiled.pushes[0];
    expect(push.kind).toBe('track-duck');
    if (push.kind === 'track-duck') {
      expect(push.config.onsetsQn).toEqual(ghostGrid(16, 1));
      expect(push.config.onsetsQn).toHaveLength(16);
      expect(push.config.presetId).toBe('hard');
      expect(push.config.amount).toBe(0.6);
      expect(push.config.loopLengthQn).toBe(16);
    }
    expect(compiled.onsetCount).toBe(16);
  });

  it('duck: derived onsets pass through to every target', () => {
    const compiled = compileAnimation(
      spec({
        type: 'duck',
        targets: ['t1', 't2'],
        params: { amount: 0.5 },
        listen: { sources: ['s1'], derive: 'midi-onsets' },
      }),
      SHAPE,
      [0, 2, 4]
    );
    expect(compiled.pushes).toHaveLength(2);
    for (const push of compiled.pushes) {
      expect(push.kind).toBe('track-duck');
      if (push.kind === 'track-duck') expect(push.config.onsetsQn).toEqual([0, 2, 4]);
    }
    expect(compiled.onsetCount).toBe(3);
  });

  it('autopan: pan target, phase spread across targets when requested', () => {
    const compiled = compileAnimation(
      spec({ type: 'autopan', targets: ['t1', 't2'], params: { amount: 0.7, rateQn: 8, phaseSpread: true } }),
      SHAPE
    );
    const configs = compiled.pushes.map((p) => (p.kind === 'track-motion' ? p.config : null));
    expect(configs[0]?.target).toBe('pan');
    expect(configs[0]?.phase01).toBe(0);
    expect(configs[1]?.phase01).toBe(0.5);
    expect(configs[0]?.rateQn).toBe(8);
    expect(configs[0]?.barQn).toBe(4);
    expect(configs[0]?.loopLengthQn).toBe(16);
  });

  it('trance-gate: square amp gate with cleaned per-bar pattern', () => {
    const compiled = compileAnimation(
      spec({ type: 'trance-gate', params: { amount: 0.8, patternQn: [1, 0.5, -3, Number.NaN] } }),
      SHAPE
    );
    const push = compiled.pushes[0];
    if (push.kind === 'track-motion') {
      expect(push.config.target).toBe('amp');
      expect(push.config.shape).toBe('square');
      expect(push.config.patternQn).toEqual([1, 0.5]);
    } else {
      throw new Error('expected motion push');
    }
  });

  it('dj-filter: hp climbs, lp closes — sweep mode over the loop', () => {
    const hp = compileAnimation(spec({ type: 'dj-filter', params: { amount: 0.8 } }), SHAPE).pushes[0];
    const lp = compileAnimation(
      spec({ type: 'dj-filter', params: { amount: 0.8, filter: 'lp' } }),
      SHAPE
    ).pushes[0];
    if (hp.kind !== 'track-motion' || lp.kind !== 'track-motion') throw new Error('expected motion');
    expect(hp.config.mode).toBe('sweep');
    expect(hp.config.filter).toBe('hp');
    expect(hp.config.sweepFromHz).toBeLessThan(hp.config.sweepToHz!);
    expect(lp.config.filter).toBe('lp');
    expect(lp.config.sweepFromHz).toBeGreaterThan(lp.config.sweepToHz!);
  });

  it('fade-in: equal-power curve from the floor to unity over lengthBars', () => {
    const compiled = compileAnimation(
      spec({ type: 'fade-in', params: { amount: 1, lengthBars: 2 } }),
      SHAPE
    );
    const push = compiled.pushes[0];
    if (push.kind !== 'volume-curve') throw new Error('expected volume curve');
    // 2 bars × 4 qn × 0.5 s/qn at 120 BPM = 4 s
    expect(push.points[0]).toEqual({ time: 0, db: -60 });
    const last = push.points[push.points.length - 1];
    expect(last.time).toBeCloseTo(4);
    expect(last.db).toBeCloseTo(0);
    // Monotonic rise
    for (let i = 1; i < push.points.length; i++) {
      expect(push.points[i].db).toBeGreaterThanOrEqual(push.points[i - 1].db);
    }
  });

  it('fade-out: sits at the loop tail and lands on the floor at the wrap', () => {
    const compiled = compileAnimation(
      spec({ type: 'fade-out', params: { amount: 1, lengthBars: 1 } }),
      SHAPE
    );
    const push = compiled.pushes[0];
    if (push.kind !== 'volume-curve') throw new Error('expected volume curve');
    // Loop = 16 qn = 8 s; fade starts at 8 - 2 = 6 s.
    expect(push.points[0].time).toBeCloseTo(6);
    expect(push.points[0].db).toBeCloseTo(0);
    const last = push.points[push.points.length - 1];
    expect(last.time).toBeCloseTo(8);
    expect(last.db).toBe(-60);
  });

  it('fades skip silently when the scene has no shape yet', () => {
    const compiled = compileAnimation(
      spec({ type: 'fade-in', params: { amount: 1 } }),
      { barQn: 4, loopLengthQn: 0, bpm: 120 }
    );
    expect(compiled.pushes).toHaveLength(0);
  });
});

describe('clearPushForSlot', () => {
  it('idles motion and duck, empties volume curves', () => {
    const motion = clearPushForSlot('t1', 'motion');
    expect(motion.kind === 'track-motion' && motion.config.amount).toBe(0);
    const duck = clearPushForSlot('t1', 'ducker');
    expect(duck.kind === 'track-duck' && duck.config.onsetsQn).toEqual([]);
    const vol = clearPushForSlot('t1', 'volume-curve');
    expect(vol.kind === 'volume-curve' && vol.points).toEqual([]);
  });
});

describe('animateDigestForTrack', () => {
  let db: Database.Database;
  let project: ProjectSeed;
  let scene: SceneSeed;

  beforeEach(async () => {
    db = await createTestDatabase();
    project = seedProject(db, {});
    scene = seedScene(db, project.id, { length_bars: 4 });
  });

  afterEach(() => {
    db.close();
  });

  function writeBlob(animations: unknown[]): void {
    db.prepare(
      `INSERT OR REPLACE INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value)
       VALUES (?, ?, ?, 'scene', ?, ?, ?)`
    ).run(
      'pd-animate',
      ANIMATE_PLUGIN_ID,
      project.id,
      scene.id,
      ANIMATE_KEY,
      JSON.stringify({ version: 1, animations })
    );
  }

  it('null when no blob, no enabled spec, or the track is untargeted', () => {
    expect(animateDigestForTrack(db, project.id, scene.id, 'trk')).toBeNull();
    writeBlob([{ id: 'a', type: 'autopan', enabled: false, targets: ['trk'], params: { amount: 1 } }]);
    expect(animateDigestForTrack(db, project.id, scene.id, 'trk')).toBeNull();
    writeBlob([{ id: 'a', type: 'autopan', enabled: true, targets: ['other'], params: { amount: 1 } }]);
    expect(animateDigestForTrack(db, project.id, scene.id, 'trk')).toBeNull();
  });

  it('stable digest for the targeting specs; changes when params change', () => {
    writeBlob([{ id: 'a', type: 'autopan', enabled: true, targets: ['trk'], params: { amount: 0.5 } }]);
    const first = animateDigestForTrack(db, project.id, scene.id, 'trk');
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    writeBlob([{ id: 'a', type: 'autopan', enabled: true, targets: ['trk'], params: { amount: 0.5 } }]);
    expect(animateDigestForTrack(db, project.id, scene.id, 'trk')).toBe(first);
    writeBlob([{ id: 'a', type: 'autopan', enabled: true, targets: ['trk'], params: { amount: 0.9 } }]);
    expect(animateDigestForTrack(db, project.id, scene.id, 'trk')).not.toBe(first);
  });
});
