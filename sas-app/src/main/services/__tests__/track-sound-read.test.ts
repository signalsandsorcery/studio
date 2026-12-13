/**
 * readTrackSound family routing — the single implementation behind
 * `host.getTrackSound` and the agent `dsl_import_sound` tool.
 *
 * Regression pin for the bass mapping: bass voices persist their Surge preset
 * in `tracks.preset_state` exactly like synth tracks, but the bass plugin id
 * was missing from PLUGIN_FAMILY, so `getTrackSound` returned null for every
 * bass track — which broke verbatim sound copies (transition group fades) and
 * the transition drift re-sync for bass. Real in-memory SQLite, no mocks.
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type Database from 'better-sqlite3';
import { readTrackSound } from '../track-sound-read';
import { familyFromPluginId } from '../../tools/lib/track-sound-context';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  type ProjectSeed,
  type SceneSeed,
} from '../../../test/helpers/create-test-database';

const BASS_PLUGIN_ID = '@signalsandsorcery/bass-generator';
const SYNTH_PLUGIN_ID = '@signalsandsorcery/synth-generator';

const PRESET_STATE = JSON.stringify({
  pluginState: 'SURGE-BLOB-BASS',
  stateType: 'valuetree',
  synth: { name: 'Deep Sub' },
});

describe('readTrackSound family routing', () => {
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

  it('maps the bass plugin to the synth family', () => {
    expect(familyFromPluginId(BASS_PLUGIN_ID)).toBe('synth');
  });

  it('returns the Surge preset snapshot for a BASS-owned track (synth branch)', () => {
    const track = seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'eng-bass-v0',
      display_name: 'bass-123-v0',
      content_type: 'midi',
    });
    db.prepare('UPDATE tracks SET preset_state = ? WHERE id = ?').run(PRESET_STATE, track.id);

    const snap = readTrackSound(db, track.id, project.id, BASS_PLUGIN_ID);

    expect(snap).toEqual({
      kind: 'preset',
      state: 'SURGE-BLOB-BASS',
      label: 'Deep Sub',
      stateType: 'valuetree',
    });
    // Same track through the synth plugin id resolves identically (shared branch).
    expect(readTrackSound(db, track.id, project.id, SYNTH_PLUGIN_ID)).toEqual(snap);
  });

  it('still returns null for an unrecognised plugin family', () => {
    const track = seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'eng-x',
      display_name: 'Mystery',
      content_type: 'midi',
    });
    db.prepare('UPDATE tracks SET preset_state = ? WHERE id = ?').run(PRESET_STATE, track.id);
    expect(readTrackSound(db, track.id, project.id, '@someone/unknown-plugin')).toBeNull();
  });

  it('project scoping is enforced — a foreign project id reads nothing', () => {
    const track = seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'eng-bass-v0',
      display_name: 'bass-123-v0',
      content_type: 'midi',
    });
    db.prepare('UPDATE tracks SET preset_state = ? WHERE id = ?').run(PRESET_STATE, track.id);
    expect(readTrackSound(db, track.id, 'other-project', BASS_PLUGIN_ID)).toBeNull();
  });
});

describe('readTrackSound instrument identity (deep-copy support, SDK 3.13.0)', () => {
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

  const RAW_PRESET = JSON.stringify({
    pluginState: 'DIVA-RAW',
    stateType: 'raw',
    synth: { name: 'Analog Brass' },
  });

  it('names the custom instrument a raw state belongs to (a catalog id, so the apply side loads a fresh instance)', () => {
    const track = seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'eng-syn-diva',
      display_name: 'synth-diva',
      content_type: 'midi',
    });
    db.prepare('UPDATE tracks SET preset_state = ?, instrument_plugin_id = ?, instrument_name = ? WHERE id = ?')
      .run(RAW_PRESET, 'VST3-Diva-726290ab-357abb5a', 'Diva', track.id);

    const snap = readTrackSound(db, track.id, project.id, SYNTH_PLUGIN_ID);

    expect(snap).toEqual({
      kind: 'preset',
      state: 'DIVA-RAW',
      label: 'Analog Brass',
      stateType: 'raw',
      instrument: { pluginId: 'VST3-Diva-726290ab-357abb5a', name: 'Diva' },
    });
  });

  it('omits instrument for default-Surge rows (NULL instrument_plugin_id)', () => {
    const track = seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: 'eng-syn-surge',
      display_name: 'synth-surge',
      content_type: 'midi',
    });
    db.prepare('UPDATE tracks SET preset_state = ? WHERE id = ?').run(PRESET_STATE, track.id);

    const snap = readTrackSound(db, track.id, project.id, SYNTH_PLUGIN_ID);

    expect(snap).not.toBeNull();
    expect(snap && snap.kind === 'preset' ? snap.instrument : undefined).toBeUndefined();
  });
});
