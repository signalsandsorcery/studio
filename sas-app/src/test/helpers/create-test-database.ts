/**
 * Shared Test Database Helper
 *
 * Creates an in-memory SQLite database with the frozen v1 music-DB schema (applyV1Schema: the schema the legacy
 * migrations built, snapshotted at sas-platform fa61ac5c; the migrations and their runner are deleted, D-879).
 * Test-only: never shipped (src/test is outside tsconfig.main.json's include).
 *
 * Also provides seed functions for inserting test data into common tables.
 */

import Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import { applyV1Schema } from '../../main/services/convert/__tests__/helpers/v1-schema/apply-v1-schema';

// ============================================================================
// Seed Data Interfaces
// ============================================================================

export interface ProjectSeed {
  id: string;
  name: string;
  engine_project_id: string;
  project_path: string;
  tempo: number;
  time_signature_num: number;
  time_signature_den: number;
  active_scene_id: string | null;
  binding_status: string;
}

export interface SceneSeed {
  id: string;
  project_id: string;
  name: string;
  display_name: string | null;
  length_bars: number;
  /** Migration 078: "N/D" meter; default '4/4' (exercises the DB DEFAULT path). */
  time_signature: string;
  chord_progression_id: string | null;
  genre: string | null;
}

export interface TrackSeed {
  id: string;
  project_id: string;
  scene_id: string;
  engine_track_id: string | null;
  display_name: string;
  role: string | null;
  plugin_id: string | null;
  content_type: string | null;
  volume: number | null;
  pan: number | null;
  prompt: string | null;
  instrument_plugin_id: string | null;
  instrument_name: string | null;
}

export interface ChordProgressionSeed {
  id: string;
  project_id: string;
  key_tonic: string;
  key_mode: string;
  bars_per_chord: number;
  chords: string | null;
}

export interface SampleTrackSeed {
  id: string;
  project_id: string;
  scene_id: string | null;
  sample_id: string;
  engine_track_id: string | null;
  display_name: string;
  volume: number | null;
  pan: number | null;
}

export interface PluginSecretSeed {
  id: string;
  plugin_id: string;
  key: string;
  encrypted_value: string;
  encryption_method: string;
}

// ============================================================================
// Database Factory
// ============================================================================

/**
 * Create an in-memory SQLite database holding the frozen v1 schema (every legacy migration, 001-098).
 * Kept async so its callers' `await` stays valid.
 */
export async function createTestDatabase(): Promise<Database.Database> {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');

  applyV1Schema(db);

  return db;
}

// ============================================================================
// Seed Functions
// ============================================================================

/**
 * Seed a project row. Returns the full seeded data.
 */
export function seedProject(
  db: Database.Database,
  overrides?: Partial<ProjectSeed>
): ProjectSeed {
  const data: ProjectSeed = {
    id: uuidv4(),
    name: 'Test Project',
    engine_project_id: uuidv4(),
    project_path: '/tmp/test-project.edit',
    tempo: 120,
    time_signature_num: 4,
    time_signature_den: 4,
    active_scene_id: null,
    binding_status: 'bound',
    ...overrides,
  };

  db.prepare(
    `INSERT INTO projects (id, engine_project_id, project_path, name, tempo, time_signature_num, time_signature_den, active_scene_id, binding_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    data.id,
    data.engine_project_id,
    data.project_path,
    data.name,
    data.tempo,
    data.time_signature_num,
    data.time_signature_den,
    data.active_scene_id,
    data.binding_status
  );

  return data;
}

/**
 * Seed a scene (loop_section) row. Returns the full seeded data.
 */
export function seedScene(
  db: Database.Database,
  projectId: string,
  overrides?: Partial<Omit<SceneSeed, 'project_id'>>
): SceneSeed {
  const data: SceneSeed = {
    id: uuidv4(),
    project_id: projectId,
    name: 'scene-test',
    display_name: 'Test Scene',
    length_bars: 4,
    time_signature: '4/4',
    chord_progression_id: null,
    genre: null,
    ...overrides,
  };

  db.prepare(
    `INSERT INTO loop_sections (id, project_id, name, display_name, length_bars, time_signature, chord_progression_id, genre)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    data.id,
    data.project_id,
    data.name,
    data.display_name,
    data.length_bars,
    data.time_signature,
    data.chord_progression_id,
    data.genre
  );

  return data;
}

/**
 * Seed a track row. Returns the full seeded data.
 */
export function seedTrack(
  db: Database.Database,
  overrides?: Partial<TrackSeed>
): TrackSeed {
  const data: TrackSeed = {
    id: uuidv4(),
    project_id: 'default-project',
    scene_id: 'default-scene',
    engine_track_id: null,
    display_name: 'Test Track',
    role: null,
    plugin_id: null,
    content_type: 'midi',
    volume: null,
    pan: null,
    prompt: null,
    instrument_plugin_id: null,
    instrument_name: null,
    ...overrides,
  };

  db.prepare(
    `INSERT INTO tracks (id, project_id, scene_id, engine_track_id, display_name, role, plugin_id, content_type, volume, pan, prompt, instrument_plugin_id, instrument_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    data.id,
    data.project_id,
    data.scene_id,
    data.engine_track_id,
    data.display_name,
    data.role,
    data.plugin_id,
    data.content_type,
    data.volume,
    data.pan,
    data.prompt,
    data.instrument_plugin_id,
    data.instrument_name
  );

  return data;
}

/**
 * Seed a chord progression row. Returns the full seeded data.
 */
export function seedChordProgression(
  db: Database.Database,
  overrides?: Partial<ChordProgressionSeed>
): ChordProgressionSeed {
  const data: ChordProgressionSeed = {
    id: uuidv4(),
    project_id: 'default-project',
    key_tonic: 'C',
    key_mode: 'major',
    bars_per_chord: 1,
    chords: JSON.stringify(['C:maj', 'F:maj', 'G:maj', 'C:maj']),
    ...overrides,
  };

  db.prepare(
    `INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, bars_per_chord, chords)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    data.id,
    data.project_id,
    data.key_tonic,
    data.key_mode,
    data.bars_per_chord,
    data.chords
  );

  return data;
}

/**
 * Seed a sample track row. Requires a sample row to exist (or creates a minimal one).
 * Returns the full seeded data.
 */
export function seedSampleTrack(
  db: Database.Database,
  overrides?: Partial<SampleTrackSeed>
): SampleTrackSeed {
  const sampleId = overrides?.sample_id ?? uuidv4();

  // Ensure sample exists (needed for FK)
  const existingSample = db.prepare('SELECT id FROM samples WHERE id = ?').get(sampleId) as { id: string } | undefined;
  if (!existingSample) {
    db.prepare(
      `INSERT INTO samples (id, filename, file_path, md5_hash)
       VALUES (?, ?, ?, ?)`
    ).run(sampleId, 'test-sample.wav', '/tmp/test-sample.wav', uuidv4());
  }

  const data: SampleTrackSeed = {
    id: uuidv4(),
    project_id: 'default-project',
    scene_id: null,
    sample_id: sampleId,
    engine_track_id: null,
    display_name: 'Test Sample Track',
    volume: null,
    pan: null,
    ...overrides,
  };

  db.prepare(
    `INSERT INTO sample_tracks (id, project_id, scene_id, sample_id, engine_track_id, display_name, volume, pan)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    data.id,
    data.project_id,
    data.scene_id,
    data.sample_id,
    data.engine_track_id,
    data.display_name,
    data.volume,
    data.pan
  );

  return data;
}

/**
 * Seed a plugin secret row. Returns the full seeded data.
 */
export function seedPluginSecret(
  db: Database.Database,
  overrides?: Partial<PluginSecretSeed>
): PluginSecretSeed {
  const data: PluginSecretSeed = {
    id: uuidv4(),
    plugin_id: 'test-plugin',
    key: 'test-key',
    encrypted_value: 'test-value',
    encryption_method: 'base64',
    ...overrides,
  };

  db.prepare(
    `INSERT INTO plugin_secrets (id, plugin_id, key, encrypted_value, encryption_method)
     VALUES (?, ?, ?, ?, ?)`
  ).run(
    data.id,
    data.plugin_id,
    data.key,
    data.encrypted_value,
    data.encryption_method
  );

  return data;
}
