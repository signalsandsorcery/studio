/**
 * Anchor Mix service — the measure → plan → apply pipeline.
 *
 * Driven against real in-memory SQLite with seeded scenes and tracks across
 * all three track tables; only the audio engine is stubbed. The stub returns
 * a fixed `peakDb`, which is exactly what the real engine returns for a
 * gain-exact render, so the arithmetic under test is the production
 * arithmetic.
 *
 * The invariants that actually matter to a musician:
 *   - relative balance between every pair of tracks is IDENTICAL afterwards
 *   - the move is exactly invertible (that is what makes Undo honest)
 *   - a fader parked at zero, and a fader owned by an Animate fade, are left
 *     exactly where they were
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type Database from 'better-sqlite3';

import {
  AnchorMixError,
  applyAnchorMix,
  buildMoves,
  censusSceneTracks,
  clampDeltaToHeadroom,
  ENGINE_BUSY_RETRY_DELAYS_MS,
  isFaderOff,
  isRetryableVolumeRejection,
  kickCandidates,
  planAnchorMix,
  readAnimatedFadeTargets,
  readBusDb,
  readSceneRow,
  trackFaderDb,
  type AnchorMixEngine,
  type AnchorMixTrackRow,
} from '../anchor-mix-service';
import { recomputePlanForTarget } from '../../../shared/utils/anchor-mix-math';
import { DB_MAX, dbToSlider, sliderToDb } from '../../../shared/utils/volume-conversion';
import {
  createTestDatabase,
  seedProject,
  seedSampleTrack,
  seedScene,
  seedTrack,
  type ProjectSeed,
  type SceneSeed,
} from '../../../test/helpers/create-test-database';

const ENGINE_SCENE_ID = '1142';
const DRUM_PANEL = '@signalsandsorcery/drum';
const ANIMATE_PLUGIN_ID = '@signalsandsorcery/animate';

/** dB tolerance — slider↔dB is a power curve, so exactness is to ~1e-9. */
const EPS = 1e-6;

let db: Database.Database;
let project: ProjectSeed;
let scene: SceneSeed;

/** Engine stub: every render reports the peak configured for that track id. */
function makeEngine(peaks: Record<string, number>): AnchorMixEngine & {
  renders: string[];
  volumeCalls: Array<{ trackId: string; db: number }>;
} {
  const renders: string[] = [];
  const volumeCalls: Array<{ trackId: string; db: number }> = [];
  return {
    renders,
    volumeCalls,
    sceneRenderOnly: (_sceneId, options) => {
      const trackId = options?.trackIds?.[0] ?? '';
      renders.push(trackId);
      return Promise.resolve({
        ok: true,
        data: { success: true, outputPath: '/tmp/x.wav', peakDb: peaks[trackId] ?? -12 },
      });
    },
    setTrackVolume: (trackId, volumeDb) => {
      volumeCalls.push({ trackId, db: volumeDb });
      return Promise.resolve({ ok: true });
    },
  };
}

/** Run `fn` without a render lock — the lock itself is covered by its own suite. */
const noLock = <T,>(fn: () => Promise<T>): Promise<T> => fn();

function setPluginData(pluginId: string, key: string, value: unknown): void {
  db.prepare(
    `INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value)
     VALUES (?, ?, ?, 'scene', ?, ?, ?)`
  ).run(
    `${pluginId}-${key}-${scene.id}`,
    pluginId,
    project.id,
    scene.id,
    key,
    JSON.stringify(value)
  );
}

beforeEach(async () => {
  db = await createTestDatabase();
  project = seedProject(db, { tempo: 124 });
  scene = seedScene(db, project.id, { length_bars: 4 });
  db.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run(
    ENGINE_SCENE_ID,
    scene.id
  );
});

afterEach(() => {
  db.close();
});

// ---------------------------------------------------------------------------

describe('pure math', () => {
  it('treats a missing volume as unity (0 dB), matching the DB default', () => {
    expect(trackFaderDb(null)).toBeCloseTo(0, 6);
    expect(trackFaderDb(undefined)).toBeCloseTo(0, 6);
    expect(trackFaderDb(0.75)).toBeCloseTo(0, 6);
  });

  it('treats a fader at zero as OFF, but not a merely quiet one', () => {
    expect(isFaderOff(0)).toBe(true);
    expect(isFaderOff(0.01)).toBe(false);
    expect(isFaderOff(null)).toBe(false);
  });

  it('clamps the WHOLE delta at the ceiling, never per track', () => {
    // Loudest track sits at +2 dB ⇒ only 4 dB of headroom above it.
    const { deltaDb, clamped } = clampDeltaToHeadroom(9, [-6, 0, 2]);
    expect(deltaDb).toBeCloseTo(DB_MAX - 2, 6);
    expect(clamped).toEqual({ reason: 'ceiling' });
  });

  it('clamps at the floor when pulling down past -60', () => {
    const { deltaDb, clamped } = clampDeltaToHeadroom(-80, [-50, -10]);
    expect(deltaDb).toBeCloseTo(-10, 6);
    expect(clamped).toEqual({ reason: 'floor' });
  });

  it('passes a delta through untouched when there is room', () => {
    expect(clampDeltaToHeadroom(-7.6, [-6, 0, 2])).toEqual({ deltaDb: -7.6, clamped: null });
  });

  it('is a no-op when nothing is movable', () => {
    expect(clampDeltaToHeadroom(-8, [])).toEqual({ deltaDb: 0, clamped: null });
  });
});

// ---------------------------------------------------------------------------

describe('scene census', () => {
  it('covers all three track tables and stays inside the project', () => {
    const other = seedProject(db, { name: 'Other' });
    const otherScene = seedScene(db, other.id);
    seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'e1',
      display_name: 'Kick',
      role: 'kicks',
    });
    seedSampleTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'e2',
      display_name: 'Loop',
    });
    db.prepare(
      `INSERT INTO audio_tracks (id, project_id, scene_id, display_name, engine_track_id, volume)
       VALUES ('a1', ?, ?, 'Texture', 'e3', 0.75)`
    ).run(project.id, scene.id);
    // Same scene id shape in another project must NOT leak in.
    seedTrack(db, {
      project_id: other.id,
      scene_id: otherScene.id,
      engine_track_id: 'e9',
      display_name: 'Foreign',
    });

    const rows = censusSceneTracks(db, project.id, scene.id);
    expect(rows.map((r) => r.display_name).sort()).toEqual(['Kick', 'Loop', 'Texture']);
    expect(rows.map((r) => r.kind).sort()).toEqual(['audio', 'sample', 'synth']);
  });

  it('excludes tracks marked deleted', () => {
    const t = seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'e1',
      display_name: 'Gone',
    });
    db.prepare(`UPDATE tracks SET binding_status = 'deleted' WHERE id = ?`).run(t.id);
    expect(censusSceneTracks(db, project.id, scene.id)).toHaveLength(0);
  });
});

describe('scene gate', () => {
  it('refuses transition scenes — their levels are automation, not faders', () => {
    db.prepare(`UPDATE loop_sections SET scene_type = 'transition' WHERE id = ?`).run(scene.id);
    expect(() => readSceneRow(db, project.id, scene.id)).toThrow(AnchorMixError);
    try {
      readSceneRow(db, project.id, scene.id);
    } catch (e) {
      expect((e as AnchorMixError).code).toBe('transition_unsupported');
    }
  });

  it('refuses a scene with no engine binding', () => {
    db.prepare('UPDATE loop_sections SET engine_item_id = NULL WHERE id = ?').run(scene.id);
    try {
      readSceneRow(db, project.id, scene.id);
      throw new Error('expected a throw');
    } catch (e) {
      expect((e as AnchorMixError).code).toBe('no_scene');
    }
  });
});

describe('panel bus compensation', () => {
  it('reads the bus fader in dB (bus volume is NOT a slider)', () => {
    setPluginData(DRUM_PANEL, 'panelBus', { version: 1, engaged: true, volume: -3, fx: [] });
    expect(readBusDb(db, project.id, scene.id, DRUM_PANEL)).toBe(-3);
  });

  it('ignores a bus that is not engaged, and tracks with no panel', () => {
    setPluginData(DRUM_PANEL, 'panelBus', { version: 1, engaged: false, volume: -3, fx: [] });
    expect(readBusDb(db, project.id, scene.id, DRUM_PANEL)).toBe(0);
    expect(readBusDb(db, project.id, scene.id, null)).toBe(0);
  });

  it('survives a malformed blob rather than failing the measurement', () => {
    db.prepare(
      `INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value)
       VALUES ('bad', ?, ?, 'scene', ?, 'panelBus', '{not json')`
    ).run(DRUM_PANEL, project.id, scene.id);
    expect(readBusDb(db, project.id, scene.id, DRUM_PANEL)).toBe(0);
  });
});

describe('animate fade detection', () => {
  it('claims fade-in / fade-out targets and ignores other animation types', () => {
    setPluginData(ANIMATE_PLUGIN_ID, 'animate', {
      version: 1,
      animations: [
        { id: 'a', type: 'fade-out', enabled: true, targets: ['t1', 't2'] },
        { id: 'b', type: 'pumper', enabled: true, targets: ['t3'] },
        { id: 'c', type: 'fade-in', enabled: false, targets: ['t4'] },
      ],
    });
    const claimed = readAnimatedFadeTargets(db, project.id, scene.id);
    expect([...claimed].sort()).toEqual(['t1', 't2']);
  });

  it('claims nothing when there is no animate blob', () => {
    expect(readAnimatedFadeTargets(db, project.id, scene.id).size).toBe(0);
  });
});

describe('anchor auto-selection', () => {
  it('finds kick tracks by normalised role and skips silenced ones', () => {
    const rows: AnchorMixTrackRow[] = [
      { id: '1', display_name: 'Kick', engine_track_id: 'e1', role: 'kicks', plugin_id: null, volume: 0.75, kind: 'synth' },
      { id: '2', display_name: 'Bass', engine_track_id: 'e2', role: 'bass', plugin_id: null, volume: 0.75, kind: 'synth' },
      { id: '3', display_name: 'Kick Off', engine_track_id: 'e3', role: 'kicks', plugin_id: null, volume: 0, kind: 'synth' },
      { id: '4', display_name: 'Unbound', engine_track_id: null, role: 'kicks', plugin_id: null, volume: 0.75, kind: 'synth' },
    ];
    expect(kickCandidates(rows).map((r) => r.id)).toEqual(['1']);
  });
});

// ---------------------------------------------------------------------------

describe('planAnchorMix', () => {
  function seedBand(): { kick: string; bass: string; pad: string } {
    const kick = seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'e-kick',
      display_name: 'Kick',
      role: 'kicks',
      volume: 0.75, // 0 dB
    });
    const bass = seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'e-bass',
      display_name: 'Bass',
      role: 'bass',
      volume: dbToSlider(-2),
    });
    const pad = seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'e-pad',
      display_name: 'Pad',
      role: 'pads',
      volume: dbToSlider(-6),
    });
    return { kick: kick.id, bass: bass.id, pad: pad.id };
  }

  it('measures fader-neutral and bit-honest, and renders exactly once', async () => {
    seedBand();
    const engine = makeEngine({ 'e-kick': -0.4 });
    let seenOptions: Record<string, unknown> | undefined;
    const spy: AnchorMixEngine = {
      ...engine,
      sceneRenderOnly: (sceneId, options) => {
        seenOptions = options as Record<string, unknown>;
        return engine.sceneRenderOnly(sceneId, options);
      },
    };

    await planAnchorMix({
      db,
      engine: spy,
      projectId: project.id,
      sceneId: scene.id,
      targetPeakDb: -8,
      sampleRate: 48000,
      bpm: 124,
      withRenderLock: noLock,
    });

    expect(engine.renders).toEqual(['e-kick']);
    // These four flags are the whole reason the number means anything.
    expect(seenOptions).toMatchObject({
      neutralizeVolume: true,
      neutralizePan: false,
      normaliseByRMS: false,
      peakLimitEnabled: false,
      trackIds: ['e-kick'],
      loopBars: 4,
      bpm: 124,
    });
    // 4/4 must not add meter params — that would change the render-cache key.
    expect(seenOptions).not.toHaveProperty('timeSigNumerator');
  });

  it('computes the delta from the anchor peak and applies it to every track', async () => {
    seedBand();
    const plan = await planAnchorMix({
      db,
      engine: makeEngine({ 'e-kick': -0.4 }),
      projectId: project.id,
      sceneId: scene.id,
      targetPeakDb: -8,
      sampleRate: 48000,
      bpm: 124,
      withRenderLock: noLock,
    });

    expect(plan.anchor.name).toBe('Kick');
    expect(plan.anchor.effectivePeakDb).toBeCloseTo(-0.4, 6); // fader 0 dB, no bus
    expect(plan.deltaDb).toBeCloseTo(-7.6, 6);
    expect(plan.clamped).toBeNull();

    const byName = Object.fromEntries(plan.tracks.map((t) => [t.name, t]));
    expect(byName.Kick.toDb).toBeCloseTo(-7.6, 6);
    expect(byName.Bass.toDb).toBeCloseTo(-9.6, 6);
    expect(byName.Pad.toDb).toBeCloseTo(-13.6, 6);
  });

  it('preserves the relative balance between every pair of tracks', async () => {
    seedBand();
    const plan = await planAnchorMix({
      db,
      engine: makeEngine({ 'e-kick': -0.4 }),
      projectId: project.id,
      sceneId: scene.id,
      targetPeakDb: -8,
      sampleRate: 48000,
      bpm: 124,
      withRenderLock: noLock,
    });

    for (const a of plan.tracks) {
      for (const b of plan.tracks) {
        expect(a.toDb - b.toDb).toBeCloseTo(a.fromDb - b.fromDb, 6);
      }
    }
  });

  it('folds the panel bus fader into the measured peak but never moves the bus', async () => {
    const { kick } = seedBand();
    db.prepare('UPDATE tracks SET plugin_id = ? WHERE id = ?').run(DRUM_PANEL, kick);
    setPluginData(DRUM_PANEL, 'panelBus', { version: 1, engaged: true, volume: -3, fx: [] });

    const plan = await planAnchorMix({
      db,
      engine: makeEngine({ 'e-kick': -0.4 }),
      projectId: project.id,
      sceneId: scene.id,
      targetPeakDb: -8,
      sampleRate: 48000,
      bpm: 124,
      withRenderLock: noLock,
    });

    expect(plan.anchor.busDb).toBe(-3);
    expect(plan.anchor.effectivePeakDb).toBeCloseTo(-3.4, 6);
    expect(plan.deltaDb).toBeCloseTo(-4.6, 6);
    expect(plan.warnings.join(' ')).toContain('panel bus');
    // The blob is untouched.
    expect(readBusDb(db, project.id, scene.id, DRUM_PANEL)).toBe(-3);
  });

  it('leaves faders parked at zero alone and keeps them out of the headroom maths', async () => {
    seedBand();
    seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'e-off',
      display_name: 'Muted Layer',
      role: 'pads',
      volume: 0,
    });

    const plan = await planAnchorMix({
      db,
      engine: makeEngine({ 'e-kick': -0.4 }),
      projectId: project.id,
      sceneId: scene.id,
      targetPeakDb: -8,
      sampleRate: 48000,
      bpm: 124,
      withRenderLock: noLock,
    });

    expect(plan.tracks.map((t) => t.name)).not.toContain('Muted Layer');
    expect(plan.skipped).toContainEqual(
      expect.objectContaining({ name: 'Muted Layer', reason: 'fader-off' })
    );
  });

  it('leaves an Animate-owned fader alone and says so', async () => {
    const { pad } = seedBand();
    setPluginData(ANIMATE_PLUGIN_ID, 'animate', {
      version: 1,
      animations: [{ id: 'a', type: 'fade-out', enabled: true, targets: [pad] }],
    });

    const plan = await planAnchorMix({
      db,
      engine: makeEngine({ 'e-kick': -0.4 }),
      projectId: project.id,
      sceneId: scene.id,
      targetPeakDb: -8,
      sampleRate: 48000,
      bpm: 124,
      withRenderLock: noLock,
    });

    expect(plan.tracks.map((t) => t.name)).toEqual(['Kick', 'Bass']);
    expect(plan.skipped).toContainEqual(
      expect.objectContaining({ name: 'Pad', reason: 'animated-fade' })
    );
    expect(plan.warnings.join(' ')).toContain('Animate fade');
  });

  it('clamps the whole move when the loudest track would pass the +6 dB ceiling', async () => {
    seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'e-kick',
      display_name: 'Kick',
      role: 'kicks',
      volume: dbToSlider(4),
    });
    seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'e-bass',
      display_name: 'Bass',
      role: 'bass',
      volume: dbToSlider(0),
    });

    // Kick raw peak -30, fader +4 ⇒ effective -26. Target -8 wants +18 dB,
    // but the kick is only 2 dB below the ceiling.
    const plan = await planAnchorMix({
      db,
      engine: makeEngine({ 'e-kick': -30 }),
      projectId: project.id,
      sceneId: scene.id,
      targetPeakDb: -8,
      sampleRate: 48000,
      bpm: 124,
      withRenderLock: noLock,
    });

    expect(plan.requestedDeltaDb).toBeCloseTo(18, 6);
    expect(plan.deltaDb).toBeCloseTo(2, 6);
    expect(plan.clamped).toEqual({ reason: 'ceiling', achievedAnchorPeakDb: -24 });
    // Balance still preserved even under the clamp.
    const [a, b] = plan.tracks;
    expect(a.toDb - b.toDb).toBeCloseTo(a.fromDb - b.fromDb, 6);
  });

  it('picks the LOUDEST kick when the scene has several', async () => {
    seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'e-kick-a',
      display_name: 'Kick A',
      role: 'kicks',
      volume: 0.75,
    });
    seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'e-kick-b',
      display_name: 'Kick B',
      role: 'kicks',
      volume: 0.75,
    });

    const engine = makeEngine({ 'e-kick-a': -12, 'e-kick-b': -3 });
    const plan = await planAnchorMix({
      db,
      engine,
      projectId: project.id,
      sceneId: scene.id,
      targetPeakDb: -8,
      sampleRate: 48000,
      bpm: 124,
      withRenderLock: noLock,
    });

    expect(engine.renders.sort()).toEqual(['e-kick-a', 'e-kick-b']);
    expect(plan.anchor.name).toBe('Kick B');
    expect(plan.deltaDb).toBeCloseTo(-5, 6);
  });

  it('refuses when the anchor renders silent instead of inventing a delta', async () => {
    seedBand();
    await expect(
      planAnchorMix({
        db,
        engine: makeEngine({ 'e-kick': -100 }),
        projectId: project.id,
        sceneId: scene.id,
        targetPeakDb: -8,
        sampleRate: 48000,
        bpm: 124,
        withRenderLock: noLock,
      })
    ).rejects.toMatchObject({ code: 'anchor_silent' });
  });

  it('asks for an explicit anchor when the scene has no kick', async () => {
    seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'e-pad',
      display_name: 'Pad',
      role: 'pads',
      volume: 0.75,
    });
    await expect(
      planAnchorMix({
        db,
        engine: makeEngine({}),
        projectId: project.id,
        sceneId: scene.id,
        targetPeakDb: -8,
        sampleRate: 48000,
        bpm: 124,
        withRenderLock: noLock,
      })
    ).rejects.toMatchObject({ code: 'anchor_not_found' });
  });

  it('honours an explicit anchor over the kick', async () => {
    const { bass } = seedBand();
    const plan = await planAnchorMix({
      db,
      engine: makeEngine({ 'e-bass': -10 }),
      projectId: project.id,
      sceneId: scene.id,
      anchorTrackDbId: bass,
      targetPeakDb: -8,
      sampleRate: 48000,
      bpm: 124,
      withRenderLock: noLock,
    });
    expect(plan.anchor.name).toBe('Bass');
    // raw -10 + fader -2 = -12 effective ⇒ +4 to reach -8.
    expect(plan.deltaDb).toBeCloseTo(4, 6);
  });

  it('passes the scene meter only when it is not 4/4', async () => {
    seedBand();
    db.prepare(`UPDATE loop_sections SET time_signature = '3/4' WHERE id = ?`).run(scene.id);
    const engine = makeEngine({ 'e-kick': -0.4 });
    let seen: Record<string, unknown> | undefined;
    await planAnchorMix({
      db,
      engine: {
        ...engine,
        sceneRenderOnly: (s, o) => {
          seen = o as Record<string, unknown>;
          return engine.sceneRenderOnly(s, o);
        },
      },
      projectId: project.id,
      sceneId: scene.id,
      targetPeakDb: -8,
      sampleRate: 48000,
      bpm: 124,
      withRenderLock: noLock,
    });
    expect(seen).toMatchObject({ timeSigNumerator: 3, timeSigDenominator: 4 });
  });
});

// ---------------------------------------------------------------------------

describe('recomputePlanForTarget (the modal re-derives without re-measuring)', () => {
  it('gives the same answer as a fresh plan at the new target', async () => {
    seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'e-kick',
      display_name: 'Kick',
      role: 'kicks',
      volume: 0.75,
    });
    seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'e-bass',
      display_name: 'Bass',
      role: 'bass',
      volume: dbToSlider(-2),
    });

    const args = {
      db,
      projectId: project.id,
      sceneId: scene.id,
      sampleRate: 48000,
      bpm: 124,
      withRenderLock: noLock,
    };
    const at8 = await planAnchorMix({
      ...args,
      engine: makeEngine({ 'e-kick': -0.4 }),
      targetPeakDb: -8,
    });
    const at12Fresh = await planAnchorMix({
      ...args,
      engine: makeEngine({ 'e-kick': -0.4 }),
      targetPeakDb: -12,
    });
    const at12Local = recomputePlanForTarget(at8, -12);

    expect(at12Local.deltaDb).toBeCloseTo(at12Fresh.deltaDb, 6);
    expect(at12Local.tracks.map((t) => t.toDb)).toEqual(
      at12Fresh.tracks.map((t) => t.toDb)
    );
  });
});

// ---------------------------------------------------------------------------

describe('applyAnchorMix', () => {
  const rows: AnchorMixTrackRow[] = [
    { id: '1', display_name: 'Kick', engine_track_id: 'e1', role: 'kicks', plugin_id: null, volume: 0.75, kind: 'synth' },
    { id: '2', display_name: 'Bass', engine_track_id: 'e2', role: 'bass', plugin_id: null, volume: dbToSlider(-2), kind: 'synth' },
  ];

  function planFrom(deltaDb: number): Parameters<typeof applyAnchorMix>[0]['plan'] {
    const { tracks, skipped } = buildMoves(rows, deltaDb, new Set());
    return {
      sceneId: scene.id,
      anchor: {
        trackDbId: '1',
        engineTrackId: 'e1',
        name: 'Kick',
        role: 'kicks',
        rawPeakDb: -0.4,
        faderDb: 0,
        busDb: 0,
        effectivePeakDb: -0.4,
      },
      targetPeakDb: -8,
      requestedDeltaDb: deltaDb,
      deltaDb,
      clamped: null,
      tracks,
      skipped,
      warnings: [],
      candidates: [],
    };
  }

  it('sends dB to the engine and persists the SLIDER position', async () => {
    const engine = makeEngine({});
    const persisted: Array<{ id: string; volume: number }> = [];
    const result = await applyAnchorMix({
      engine,
      plan: planFrom(-7.6),
      persistVolume: (id, volume) => {
        persisted.push({ id, volume });
      },
    });

    expect(result.succeeded).toHaveLength(2);
    expect(engine.volumeCalls[0].db).toBeCloseTo(-7.6, 6);
    expect(engine.volumeCalls[1].db).toBeCloseTo(-9.6, 6);
    // The persisted value must round-trip back to the dB we sent.
    expect(sliderToDb(persisted[0].volume)).toBeCloseTo(-7.6, 6);
    expect(sliderToDb(persisted[1].volume)).toBeCloseTo(-9.6, 6);
  });

  it('is exactly invertible — apply +d then -d restores every fader', async () => {
    const forward = planFrom(-7.6);
    const engine = makeEngine({});
    await applyAnchorMix({ engine, plan: forward, persistVolume: () => {} });

    // Feed the moved levels back in and reverse the delta.
    const movedRows: AnchorMixTrackRow[] = forward.tracks.map((t) => ({
      id: t.trackDbId,
      display_name: t.name,
      engine_track_id: t.engineTrackId,
      role: null,
      plugin_id: null,
      volume: t.toSlider,
      kind: 'synth' as const,
    }));
    const back = buildMoves(movedRows, 7.6, new Set());

    for (let i = 0; i < rows.length; i++) {
      expect(back.tracks[i].toDb).toBeCloseTo(trackFaderDb(rows[i].volume), 6);
    }
  });

  it('collects per-track failures without aborting the batch', async () => {
    const engine = makeEngine({});
    const failing: AnchorMixEngine = {
      ...engine,
      setTrackVolume: (trackId, db_) =>
        trackId === 'e1'
          ? Promise.resolve({ ok: false, error: 'engine said no' })
          : engine.setTrackVolume(trackId, db_),
    };
    const result = await applyAnchorMix({
      engine: failing,
      plan: planFrom(-6),
      persistVolume: () => {},
    });

    expect(result.failed).toEqual([
      { trackDbId: '1', name: 'Kick', error: 'engine said no' },
    ]);
    expect(result.succeeded.map((s) => s.name)).toEqual(['Bass']);
  });

  // A partially-applied anchor is the one outcome the feature must not
  // produce: the tracks that DID move look fine, so the broken balance is
  // invisible. Our own measurement render leaves the engine's stall clock
  // reading ~2.7s for one poll tick, which fail-fast-rejects the first fader
  // moves of the very apply it was measured for (2026-08-16).
  describe('transient engine-busy rejections', () => {
    /** Rejects the first `busyCount` calls for `trackId` the way StallPolicy does. */
    function makeBusyEngine(trackId: string, busyCount: number) {
      const calls: Array<{ trackId: string; db: number }> = [];
      let remaining = busyCount;
      const engine: AnchorMixEngine = {
        sceneRenderOnly: () =>
          Promise.resolve({ ok: true, data: { success: true, outputPath: '', peakDb: -1 } }),
        setTrackVolume: (id, db_) => {
          calls.push({ trackId: id, db: db_ });
          if (id === trackId && remaining > 0) {
            remaining--;
            return Promise.resolve({
              ok: false,
              error: 'Engine busy: a plugin is loading (message thread stalled 2712ms).',
              errorCode: 'ENGINE_BUSY_PLUGIN_LOADING',
              retryable: true,
            });
          }
          return Promise.resolve({ ok: true });
        },
      };
      return { engine, calls };
    }

    it('retries a busy rejection rather than leaving the mix half-moved', async () => {
      const { engine, calls } = makeBusyEngine('e1', 1);
      const slept: number[] = [];
      const result = await applyAnchorMix({
        engine,
        plan: planFrom(-6),
        persistVolume: () => {},
        retryDelaysMs: [10, 20],
        sleep: (ms) => {
          slept.push(ms);
          return Promise.resolve();
        },
      });

      expect(result.failed).toEqual([]);
      expect(result.succeeded.map((s) => s.name)).toEqual(['Kick', 'Bass']);
      expect(slept).toEqual([10]); // one backoff, then it went through
      // The retry re-sends the same ABSOLUTE dB, so a retry landing after an
      // attempt that secretly succeeded is a no-op, never a double-apply.
      expect(calls.filter((c) => c.trackId === 'e1').map((c) => c.db)).toEqual([-6, -6]);
    });

    it('gives up once the backoff is exhausted and reports the track honestly', async () => {
      const { engine, calls } = makeBusyEngine('e1', Infinity);
      const result = await applyAnchorMix({
        engine,
        plan: planFrom(-6),
        persistVolume: () => {},
        retryDelaysMs: [10, 20],
        sleep: () => Promise.resolve(),
      });

      expect(calls.filter((c) => c.trackId === 'e1')).toHaveLength(3); // 1 + 2 retries
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]).toMatchObject({ name: 'Kick' });
      // One bad track never aborts the sweep.
      expect(result.succeeded.map((s) => s.name)).toEqual(['Bass']);
    });

    it('does NOT retry a rejection the engine did not call transient', async () => {
      const calls: string[] = [];
      const engine: AnchorMixEngine = {
        sceneRenderOnly: () =>
          Promise.resolve({ ok: true, data: { success: true, outputPath: '', peakDb: -1 } }),
        setTrackVolume: (id) => {
          calls.push(id);
          return id === 'e1'
            ? Promise.resolve({ ok: false, error: 'no such track' })
            : Promise.resolve({ ok: true });
        },
      };
      const result = await applyAnchorMix({
        engine,
        plan: planFrom(-6),
        persistVolume: () => {},
        retryDelaysMs: [10, 20],
        sleep: () => Promise.resolve(),
      });

      expect(calls.filter((id) => id === 'e1')).toHaveLength(1);
      expect(result.failed[0]).toMatchObject({ name: 'Kick', error: 'no such track' });
    });

    it('classifies structurally — retryable/errorCode, never the message text', () => {
      expect(isRetryableVolumeRejection({ ok: false, retryable: true })).toBe(true);
      expect(
        isRetryableVolumeRejection({ ok: false, errorCode: 'ENGINE_BUSY_PLUGIN_LOADING' })
      ).toBe(true);
      // The words "Engine busy" alone must not buy a retry.
      expect(isRetryableVolumeRejection({ ok: false, error: 'Engine busy: whatever' })).toBe(
        false
      );
      expect(isRetryableVolumeRejection({ ok: false, errorCode: 'TRACK_NOT_FOUND' })).toBe(false);
    });

    it('ships a backoff that clears the render window without hanging on a real wedge', () => {
      const total = ENGINE_BUSY_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
      // The phantom window is one ~10ms poll tick; the first delay alone clears it.
      expect(ENGINE_BUSY_RETRY_DELAYS_MS[0]).toBeGreaterThanOrEqual(50);
      // A genuine 13-30s plugin preset scan must NOT be waited out in the UI.
      expect(total).toBeLessThan(5000);
    });
  });

  it('records a persistence throw as a per-track failure', async () => {
    const result = await applyAnchorMix({
      engine: makeEngine({}),
      plan: planFrom(-6),
      persistVolume: (id) => {
        if (id === '2') throw new Error('db locked');
        return Promise.resolve();
      },
    });
    expect(result.succeeded.map((s) => s.name)).toEqual(['Kick']);
    expect(result.failed[0]).toMatchObject({ name: 'Bass', error: 'db locked' });
  });
});

// ---------------------------------------------------------------------------

describe('buildMoves', () => {
  it('never lets a track leave the fader range even if the delta would', () => {
    const rows: AnchorMixTrackRow[] = [
      { id: '1', display_name: 'Hot', engine_track_id: 'e1', role: null, plugin_id: null, volume: dbToSlider(5), kind: 'synth' },
    ];
    const { tracks } = buildMoves(rows, 20, new Set());
    expect(tracks[0].toDb).toBeCloseTo(DB_MAX, 6);
    expect(tracks[0].toSlider).toBeLessThanOrEqual(1 + EPS);
  });

  it('skips tracks with no engine id — they cannot be moved', () => {
    const rows: AnchorMixTrackRow[] = [
      { id: '1', display_name: 'Unbound', engine_track_id: null, role: null, plugin_id: null, volume: 0.75, kind: 'sample' },
    ];
    const { tracks, skipped } = buildMoves(rows, -6, new Set());
    expect(tracks).toHaveLength(0);
    expect(skipped[0].reason).toBe('no-engine-id');
  });
});

// ---------------------------------------------------------------------------
// Live scene id (2026-08-28 stale engine_item_id — same incident as track
// freeze: the cached id pointed at a folder that no longer existed after a
// timed-out project.load skipped the refresh)
// ---------------------------------------------------------------------------

describe('planAnchorMix live scene id', () => {
  function seedKick(): void {
    seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'e-kick',
      display_name: 'Kick',
      role: 'kicks',
      volume: 0.75,
    });
    db.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run('1035', scene.id);
  }

  it('measures against the LIVE UUID-named folder when the cached id is stale, and heals the cache', async () => {
    seedKick();
    const base = makeEngine({ 'e-kick': -0.4 });
    const seenSceneIds: string[] = [];
    const engine: AnchorMixEngine = {
      ...base,
      sceneRenderOnly: (sceneId, options) => {
        seenSceneIds.push(sceneId);
        return base.sceneRenderOnly(sceneId, options);
      },
      getSceneList: () =>
        Promise.resolve({
          ok: true,
          data: [
            { id: '1010', name: 'Deck: Deck A' },
            { id: '3156', name: scene.id },
          ],
        }),
    };

    await planAnchorMix({
      db,
      engine,
      projectId: project.id,
      sceneId: scene.id,
      targetPeakDb: -8,
      sampleRate: 48000,
      bpm: 124,
      withRenderLock: noLock,
    });

    expect(seenSceneIds).toEqual(['3156']);
    expect(db.prepare('SELECT engine_item_id FROM loop_sections WHERE id = ?').get(scene.id)).toEqual({
      engine_item_id: '3156',
    });
  });

  it('keeps a live cached id as-is (no rewrite) when the engine still has it', async () => {
    seedKick();
    const base = makeEngine({ 'e-kick': -0.4 });
    const seenSceneIds: string[] = [];
    const engine: AnchorMixEngine = {
      ...base,
      sceneRenderOnly: (sceneId, options) => {
        seenSceneIds.push(sceneId);
        return base.sceneRenderOnly(sceneId, options);
      },
      getSceneList: () => Promise.resolve({ ok: true, data: [{ id: '1035', name: scene.id }] }),
    };

    await planAnchorMix({
      db,
      engine,
      projectId: project.id,
      sceneId: scene.id,
      targetPeakDb: -8,
      sampleRate: 48000,
      bpm: 124,
      withRenderLock: noLock,
    });

    expect(seenSceneIds).toEqual(['1035']);
  });

  it('throws no_scene — without rendering — when the engine has neither the cached id nor the UUID folder', async () => {
    seedKick();
    const base = makeEngine({ 'e-kick': -0.4 });
    const engine: AnchorMixEngine = {
      ...base,
      getSceneList: () => Promise.resolve({ ok: true, data: [{ id: '9', name: 'unrelated-scene' }] }),
    };

    await expect(
      planAnchorMix({
        db,
        engine,
        projectId: project.id,
        sceneId: scene.id,
        targetPeakDb: -8,
        sampleRate: 48000,
        bpm: 124,
        withRenderLock: noLock,
      })
    ).rejects.toMatchObject({ code: 'no_scene' });
    expect(base.renders).toEqual([]);
  });
});
