/**
 * Kick-onset derivation tests (panel-bus sidechain trigger set).
 *
 * Real in-memory SQLite with seed data (seed-over-mocks rule) — the service
 * is pure DB reads, so nothing is mocked at all. Load-bearing cases: role
 * normalization (raw drum-panel 'kick' vs canonical 'kicks'), the
 * exclude-requesting-panel rule that disambiguates 808s, project/scene
 * scoping, deleted-track filtering, onset dedupe, and malformed-blob
 * tolerance.
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type Database from 'better-sqlite3';

import { deriveKickOnsets, deriveSceneLoopQn } from '../kick-onset-service';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  type ProjectSeed,
  type SceneSeed,
} from '../../../test/helpers/create-test-database';

const BASS_PLUGIN = '@signalsandsorcery/bass-generator';
const DRUM_PLUGIN = '@signalsandsorcery/drum-generator';

describe('deriveKickOnsets', () => {
  let db: Database.Database;
  let project: ProjectSeed;
  let scene: SceneSeed;

  beforeEach(async () => {
    db = await createTestDatabase();
    project = seedProject(db, { tempo: 120 });
    scene = seedScene(db, project.id, { length_bars: 4 });
  });

  afterEach(() => {
    db.close();
  });

  let seedCounter = 0;

  function seedMidiTrack(overrides: {
    role: string | null;
    plugin_id?: string | null;
    scene_id?: string;
    project_id?: string;
    midi?: unknown;
    binding_status?: string;
  }): string {
    const track = seedTrack(db, {
      project_id: overrides.project_id ?? project.id,
      scene_id: overrides.scene_id ?? scene.id,
      role: overrides.role,
      plugin_id: overrides.plugin_id ?? DRUM_PLUGIN,
      // (project_id, scene_id, display_name, role) is UNIQUE — vary the name.
      display_name: `Test Track ${++seedCounter}`,
    });
    if (overrides.midi !== undefined) {
      const value = typeof overrides.midi === 'string' ? overrides.midi : JSON.stringify(overrides.midi);
      db.prepare('UPDATE tracks SET midi_data = ? WHERE id = ?').run(value, track.id);
    }
    if (overrides.binding_status) {
      db.prepare('UPDATE tracks SET binding_status = ? WHERE id = ?').run(overrides.binding_status, track.id);
    }
    return track.id;
  }

  function note(startTime: number): { pitch: number; startTime: number; duration: number; velocity: number } {
    return { pitch: 60, startTime, duration: 0.25, velocity: 100 };
  }

  it('collects onsets from canonical AND raw drum-panel kick roles', () => {
    seedMidiTrack({ role: 'kicks', midi: [note(0), note(2)] });
    seedMidiTrack({ role: 'kick', midi: [note(1), note(3)] }); // raw folder name

    const result = deriveKickOnsets(db, project.id, scene.id, BASS_PLUGIN);
    expect(result.onsetsQn).toEqual([0, 1, 2, 3]);
    expect(result.kickTrackCount).toBe(2);
  });

  it('includes 808s and drums roles, ignores non-kick roles', () => {
    seedMidiTrack({ role: '808s', midi: [note(0)] });
    seedMidiTrack({ role: 'drums', midi: [note(1)] });
    seedMidiTrack({ role: 'bass', plugin_id: BASS_PLUGIN, midi: [note(2)] });
    seedMidiTrack({ role: 'pads', plugin_id: null, midi: [note(3)] });

    const result = deriveKickOnsets(db, project.id, scene.id, BASS_PLUGIN);
    expect(result.onsetsQn).toEqual([0, 1]);
    expect(result.kickTrackCount).toBe(2);
  });

  it("excludes the requesting panel's own tracks (a bass-panel 808 ducks, never triggers)", () => {
    seedMidiTrack({ role: '808s', plugin_id: BASS_PLUGIN, midi: [note(0)] });
    seedMidiTrack({ role: '808s', plugin_id: DRUM_PLUGIN, midi: [note(2)] });

    const result = deriveKickOnsets(db, project.id, scene.id, BASS_PLUGIN);
    expect(result.onsetsQn).toEqual([2]);
    expect(result.kickTrackCount).toBe(1);
  });

  it('is scene- and project-scoped and skips deleted tracks', () => {
    const otherScene = seedScene(db, project.id, { length_bars: 4 });
    const otherProject = seedProject(db, { tempo: 120 });
    const otherProjectScene = seedScene(db, otherProject.id, { length_bars: 4 });

    seedMidiTrack({ role: 'kicks', midi: [note(0)] });
    seedMidiTrack({ role: 'kicks', scene_id: otherScene.id, midi: [note(1)] });
    seedMidiTrack({
      role: 'kicks',
      project_id: otherProject.id,
      scene_id: otherProjectScene.id,
      midi: [note(2)],
    });
    seedMidiTrack({ role: 'kicks', midi: [note(3)], binding_status: 'deleted' });

    const result = deriveKickOnsets(db, project.id, scene.id, BASS_PLUGIN);
    expect(result.onsetsQn).toEqual([0]);
    expect(result.kickTrackCount).toBe(1);
  });

  it('dedupes near-coincident onsets across tracks and sorts the union', () => {
    seedMidiTrack({ role: 'kicks', midi: [note(2), note(0)] });
    seedMidiTrack({ role: 'kick', midi: [note(0.0004), note(1)] }); // within epsilon of 0

    const result = deriveKickOnsets(db, project.id, scene.id, BASS_PLUGIN);
    expect(result.onsetsQn).toEqual([0, 1, 2]);
  });

  it('tolerates malformed and non-array midi_data without failing the derivation', () => {
    seedMidiTrack({ role: 'kicks', midi: 'not-json{{{' });
    seedMidiTrack({ role: 'kicks', midi: { notes: 'wrong-shape' } });
    seedMidiTrack({ role: 'kicks', midi: [note(1), { pitch: 60 }, { startTime: 'NaN' }] });
    seedMidiTrack({ role: 'kicks' }); // no midi_data at all

    const result = deriveKickOnsets(db, project.id, scene.id, BASS_PLUGIN);
    expect(result.onsetsQn).toEqual([1]);
    expect(result.kickTrackCount).toBe(1);
  });

  it('drops negative onsets', () => {
    seedMidiTrack({ role: 'kicks', midi: [note(-0.5), note(0.5)] });
    const result = deriveKickOnsets(db, project.id, scene.id, BASS_PLUGIN);
    expect(result.onsetsQn).toEqual([0.5]);
  });

  // -------------------------------------------------------------------------
  // Trigger NOTE filter — a whole-kit lane must not pump on its hats
  // -------------------------------------------------------------------------

  /** A note at an explicit pitch/velocity (GM: 36 = kick, 42 = closed hat). */
  function pitchedNote(
    pitch: number,
    startTime: number,
    velocity = 100
  ): { pitch: number; startTime: number; duration: number; velocity: number } {
    return { pitch, startTime, duration: 0.25, velocity };
  }

  it("a whole-kit 'drums' lane triggers on its GM kicks only, not its hats", () => {
    seedMidiTrack({
      role: 'drums',
      midi: [
        pitchedNote(36, 0), // kick
        pitchedNote(42, 0.5), // closed hat — must NOT pump
        pitchedNote(38, 1), // snare — must NOT pump
        pitchedNote(42, 1.5),
        pitchedNote(35, 2), // acoustic bass drum — also a kick
        pitchedNote(42, 2.5),
      ],
    });

    const result = deriveKickOnsets(db, project.id, scene.id, BASS_PLUGIN);
    expect(result.onsetsQn).toEqual([0, 2]);
    expect(result.kickTrackCount).toBe(1);
  });

  it("an off-GM 'drums' kit keeps every note rather than losing the duck", () => {
    // No 35/36 anywhere — the kit is mapped somewhere else entirely. Better a
    // busy pump than a silently dead one.
    seedMidiTrack({ role: 'drums', midi: [pitchedNote(60, 0), pitchedNote(62, 1)] });
    const result = deriveKickOnsets(db, project.id, scene.id, BASS_PLUGIN);
    expect(result.onsetsQn).toEqual([0, 1]);
  });

  it('dedicated kick lanes are never pitch-filtered', () => {
    // A sampler maps its kick to whatever pitch it likes; on a 'kicks' lane
    // every note is a kick by definition.
    seedMidiTrack({ role: 'kicks', midi: [pitchedNote(60, 0), pitchedNote(72, 1)] });
    seedMidiTrack({ role: '808s', midi: [pitchedNote(24, 2)] });
    const result = deriveKickOnsets(db, project.id, scene.id, BASS_PLUGIN);
    expect(result.onsetsQn).toEqual([0, 1, 2]);
  });

  // -------------------------------------------------------------------------
  // Velocity — loop-relative, so an even loop is unchanged
  // -------------------------------------------------------------------------

  it('normalises velocities against the loudest hit in the scene', () => {
    seedMidiTrack({
      role: 'kicks',
      midi: [pitchedNote(36, 0, 100), pitchedNote(36, 1, 50), pitchedNote(36, 2, 25)],
    });

    const result = deriveKickOnsets(db, project.id, scene.id, BASS_PLUGIN);
    expect(result.onsetsQn).toEqual([0, 1, 2]);
    expect(result.onsetVels[0]).toBeCloseTo(1);
    expect(result.onsetVels[1]).toBeCloseTo(0.5);
    expect(result.onsetVels[2]).toBeCloseTo(0.25);
  });

  it('an evenly-programmed loop yields all-1.0 velocities at ANY absolute level', () => {
    // The no-regression guarantee: the engine scales depth by these, so all
    // 1.0 means the duck is bit-identical to the velocity-blind behaviour.
    seedMidiTrack({ role: 'kicks', midi: [pitchedNote(36, 0, 70), pitchedNote(36, 2, 70)] });
    const result = deriveKickOnsets(db, project.id, scene.id, BASS_PLUGIN);
    expect(result.onsetVels).toEqual([1, 1]);
  });

  it('velocities stay parallel to onsets through the cross-track sort', () => {
    seedMidiTrack({ role: 'kicks', midi: [pitchedNote(36, 2, 40)] });
    seedMidiTrack({ role: 'kick', midi: [pitchedNote(36, 0, 120)] });

    const result = deriveKickOnsets(db, project.id, scene.id, BASS_PLUGIN);
    expect(result.onsetsQn).toEqual([0, 2]);
    expect(result.onsetVels[0]).toBeCloseTo(1); // the qn-0 hit is the loud one
    expect(result.onsetVels[1]).toBeCloseTo(40 / 120);
  });

  it('layered kicks on one beat collapse to a single hit at the harder velocity', () => {
    seedMidiTrack({ role: 'kicks', midi: [pitchedNote(36, 0, 40)] });
    seedMidiTrack({ role: 'kick', midi: [pitchedNote(36, 0.0004, 127)] }); // within epsilon

    const result = deriveKickOnsets(db, project.id, scene.id, BASS_PLUGIN);
    expect(result.onsetsQn).toEqual([0]);
    expect(result.onsetVels).toEqual([1]);
  });

  it('a missing or zero velocity counts as a full hit', () => {
    seedMidiTrack({
      role: 'kicks',
      midi: [{ pitch: 36, startTime: 0, duration: 0.25 }, pitchedNote(36, 1, 0)],
    });
    const result = deriveKickOnsets(db, project.id, scene.id, BASS_PLUGIN);
    expect(result.onsetVels).toEqual([1, 1]);
  });
});

describe('deriveSceneLoopQn', () => {
  let db: Database.Database;
  let project: ProjectSeed;

  beforeEach(async () => {
    db = await createTestDatabase();
    project = seedProject(db, { tempo: 120 });
  });

  afterEach(() => {
    db.close();
  });

  it('computes bars × 4 qn in default 4/4', () => {
    const scene = seedScene(db, project.id, { length_bars: 8 });
    expect(deriveSceneLoopQn(db, project.id, scene.id)).toBe(32);
  });

  it('scales by the scene meter (N × 4/D per bar)', () => {
    const scene = seedScene(db, project.id, { length_bars: 4 });
    db.prepare('UPDATE loop_sections SET time_signature = ? WHERE id = ?').run('6/8', scene.id);
    // 4 bars × 6 × (4/8) = 12 qn
    expect(deriveSceneLoopQn(db, project.id, scene.id)).toBe(12);
  });

  it('returns 0 (never wrap) when the scene has no bar count', () => {
    const scene = seedScene(db, project.id, { length_bars: 4 });
    db.prepare('UPDATE loop_sections SET length_bars = NULL WHERE id = ?').run(scene.id);
    expect(deriveSceneLoopQn(db, project.id, scene.id)).toBe(0);
  });

  it('returns 0 for an unknown or cross-project scene', () => {
    const otherProject = seedProject(db, { tempo: 120 });
    const otherScene = seedScene(db, otherProject.id, { length_bars: 4 });
    expect(deriveSceneLoopQn(db, project.id, otherScene.id)).toBe(0);
    expect(deriveSceneLoopQn(db, project.id, 'no-such-scene')).toBe(0);
  });
});
