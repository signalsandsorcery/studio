/**
 * S-389 test fixture: a real in-memory SQLite DB with the columns the measurement readers use (the
 * current schema's names), migration 097 applied, and seed helpers. Two projects share scene / track
 * id strings on purpose so every test can prove project scoping.
 */
import Database from 'better-sqlite3';

import { applyMeasurements097 as upMeasurements } from '../../../../test/helpers/v1-partial/measurements-097';

export function createMirTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, tempo REAL);
    CREATE TABLE loop_sections (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, display_name TEXT,
      position INTEGER NOT NULL DEFAULT 0, length_bars INTEGER NOT NULL DEFAULT 4,
      time_signature TEXT NOT NULL DEFAULT '4/4', chord_progression_id TEXT, genre TEXT,
      scene_type TEXT NOT NULL DEFAULT 'scene', engine_item_id TEXT
    );
    CREATE TABLE chord_progressions (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, key_tonic TEXT, key_mode TEXT, chords TEXT,
      bars_per_chord INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE tracks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scene_id TEXT, engine_track_id TEXT, track_index INTEGER,
      display_name TEXT NOT NULL, role TEXT, plugin_id TEXT, instrument_plugin_id TEXT, instrument_name TEXT,
      preset_state TEXT, muted INTEGER NOT NULL DEFAULT 0, volume REAL, pan REAL, midi_data TEXT,
      binding_status TEXT NOT NULL DEFAULT 'bound', created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE samples (
      id TEXT PRIMARY KEY, filename TEXT, original_path TEXT, category TEXT, tags TEXT, origin TEXT
    );
    CREATE TABLE sample_tracks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scene_id TEXT, sample_id TEXT, engine_track_id TEXT,
      display_name TEXT NOT NULL, muted INTEGER NOT NULL DEFAULT 0, volume REAL NOT NULL DEFAULT 0.8,
      pan REAL NOT NULL DEFAULT 0, binding_status TEXT NOT NULL DEFAULT 'bound',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE audio_tracks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scene_id TEXT, engine_track_id TEXT, display_name TEXT NOT NULL,
      plugin_id TEXT, muted INTEGER NOT NULL DEFAULT 0, volume REAL, binding_status TEXT NOT NULL DEFAULT 'bound',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE layer_stems (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scene_id TEXT NOT NULL, track_id TEXT NOT NULL,
      content_hash TEXT NOT NULL, file_path TEXT NOT NULL, bars INTEGER NOT NULL, bpm REAL NOT NULL,
      is_stale INTEGER NOT NULL DEFAULT 0, render_recipe TEXT, time_signature TEXT, file_sha256 TEXT,
      rhythm_json TEXT, rhythm_v TEXT, updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  upMeasurements(db);
  return db;
}

export interface SeedScene {
  projectId: string;
  sceneId: string;
  name?: string;
  bars?: number;
  timeSignature?: string;
  genre?: string | null;
  key?: { tonic: string; mode: string } | null;
  chords?: unknown[] | null;
}

export function seedScene(db: Database.Database, s: SeedScene): void {
  let progressionId: string | null = null;
  if (s.key || s.chords) {
    progressionId = `cp-${s.projectId}-${s.sceneId}`;
    db.prepare(`INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords) VALUES (?, ?, ?, ?, ?)`).run(
      progressionId,
      s.projectId,
      s.key?.tonic ?? null,
      s.key?.mode ?? null,
      s.chords ? JSON.stringify(s.chords) : null
    );
  }
  db.prepare(
    `INSERT INTO loop_sections (id, project_id, name, display_name, length_bars, time_signature, chord_progression_id, genre)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    s.sceneId,
    s.projectId,
    s.sceneId,
    s.name ?? null,
    s.bars ?? 4,
    s.timeSignature ?? '4/4',
    progressionId,
    s.genre ?? null
  );
}

export interface SeedTrack {
  projectId: string;
  sceneId: string;
  id: string;
  name: string;
  role?: string | null;
  pluginId?: string | null;
  engineTrackId?: string | null;
  instrumentName?: string | null;
  presetName?: string | null;
  notes?: Array<{ pitch: number; startTime: number }> | null;
  deleted?: boolean;
  index?: number;
}

export function seedTrack(db: Database.Database, t: SeedTrack): void {
  db.prepare(
    `INSERT INTO tracks (id, project_id, scene_id, engine_track_id, track_index, display_name, role, plugin_id, instrument_name,
                         preset_state, midi_data, binding_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    t.id,
    t.projectId,
    t.sceneId,
    t.engineTrackId ?? null,
    t.index ?? 0,
    t.name,
    t.role ?? null,
    t.pluginId ?? null,
    t.instrumentName ?? null,
    t.presetName ? JSON.stringify({ synth: { name: t.presetName } }) : null,
    t.notes ? JSON.stringify({ notes: t.notes.map((n) => ({ ...n, duration: 1, velocity: 100 })) }) : null,
    t.deleted ? 'deleted' : 'bound'
  );
}

export function seedProject(db: Database.Database, id: string, tempo: number | null): void {
  db.prepare(`INSERT INTO projects (id, name, tempo) VALUES (?, ?, ?)`).run(id, id, tempo);
}
