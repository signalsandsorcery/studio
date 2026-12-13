/**
 * S-389: `structural-1` — a PURE DB reader of what a scene (or one of its tracks) IS, as stored:
 * geometry (bars, meter, project tempo), the contract key, the stored genre, and every live track's
 * role, owning plugin, instrument, Surge preset name, notes yes/no, and for sample tracks the library
 * sample's category / tags / origin. No engine call, no audio, no inference.
 *
 * Structural facts say what was INTENDED; the verifier treats them as structural evidence (a tempo or
 * key clause cannot be satisfied by them alone unless the clause says `structural_only_ok`).
 *
 * Every query on tracks / sample_tracks / audio_tracks is scoped `AND project_id = ?` (CLAUDE.md).
 */

import type Database from 'better-sqlite3';

import type { Measurement, MeasurementValue, MeasurementValues } from '../../../shared/types/measurement.types';
import { DEFAULT_TIME_SIGNATURE, tryParseTimeSignature } from '../../../shared/utils/time-signature';
import { sampleStemRoleFamily } from '../arranger/stem-rhythm';
import { midiNotesVerdict } from '../midi-notes-verdict';
import { buildMeasurement, failedMeasurement, sha256OfFacts } from './measurement-envelope';

interface SceneRow {
  id: string;
  name: string;
  display_name: string | null;
  length_bars: number;
  time_signature: string | null;
  chord_progression_id: string | null;
  genre: string | null;
  scene_type: string | null;
}

interface SynthTrackRow {
  id: string;
  display_name: string;
  role: string | null;
  plugin_id: string | null;
  instrument_plugin_id: string | null;
  instrument_name: string | null;
  preset_state: string | null;
  muted: number | null;
  volume: number | null;
  pan: number | null;
  midi_data: Buffer | string | null;
}

interface SampleTrackRow {
  id: string;
  display_name: string;
  sample_id: string | null;
  muted: number | null;
  volume: number | null;
  pan: number | null;
}

interface SampleRow {
  filename: string | null;
  original_path: string | null;
  category: string | null;
  tags: string | null;
  origin: string | null;
}

interface AudioTrackRow {
  id: string;
  display_name: string;
  plugin_id: string | null;
  muted: number | null;
  volume: number | null;
}

export interface StructuralScope {
  projectId: string;
  /** The scene's DB id (loop_sections.id). */
  sceneId: string;
  /** A DB track id (tracks / sample_tracks / audio_tracks) to narrow to one track; null = the scene. */
  trackId: string | null;
}

const PRODUCER = { tool: 'sas-app', command: 'structural-reader' } as const;

function presetNameOf(presetState: string | null): string | null {
  if (!presetState) return null;
  try {
    const parsed = JSON.parse(presetState) as { synth?: { name?: unknown } };
    return typeof parsed?.synth?.name === 'string' && parsed.synth.name !== '' ? parsed.synth.name : null;
  } catch {
    return null;
  }
}

function parseTags(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

function flag(value: number | null): boolean {
  return value !== null && value !== 0;
}

/** Read the scene's (or one track's) stored facts. Never throws: an unreadable scope is an `error` measurement. */
export function measureStructural(db: Database.Database, scope: StructuralScope): Measurement {
  const params: MeasurementValues = { scope: scope.trackId === null ? 'scene' : 'track' };
  const emptySubject = {
    kind: scope.trackId === null ? ('scene' as const) : ('track' as const),
    sha256: '',
    contentHash: null,
    recipe: null,
    grid: null,
    sceneId: scope.sceneId,
    trackId: scope.trackId,
  };
  try {
    const facts = readStructuralFacts(db, scope);
    if (typeof facts === 'string') return failedMeasurement('structural-1', emptySubject, PRODUCER, params, 'error', facts);
    const grid = {
      bpm: typeof facts.bpm === 'number' ? facts.bpm : Number.NaN,
      bars: typeof facts.bars === 'number' ? facts.bars : Number.NaN,
      timeSignature: typeof facts.timeSignature === 'string' ? facts.timeSignature : DEFAULT_TIME_SIGNATURE,
    };
    return buildMeasurement({
      id: 'structural-1',
      subject: { ...emptySubject, sha256: sha256OfFacts(facts), grid: Number.isFinite(grid.bpm) ? grid : null },
      producedBy: PRODUCER,
      params,
      status: 'ok',
      values: facts,
    });
  } catch (err) {
    return failedMeasurement(
      'structural-1',
      emptySubject,
      PRODUCER,
      params,
      'error',
      `could not read the scene: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** The facts, or a reason string when the scope does not exist. */
export function readStructuralFacts(db: Database.Database, scope: StructuralScope): MeasurementValues | string {
  const scene = db
    .prepare(
      `SELECT id, name, display_name, length_bars, time_signature, chord_progression_id, genre, scene_type
       FROM loop_sections WHERE id = ? AND project_id = ?`
    )
    .get(scope.sceneId, scope.projectId) as SceneRow | undefined;
  if (!scene) return `scene ${scope.sceneId} is not a scene of this project`;

  const project = db.prepare(`SELECT tempo FROM projects WHERE id = ?`).get(scope.projectId) as { tempo: number | null } | undefined;
  const timeSignature = scene.time_signature || DEFAULT_TIME_SIGNATURE;
  const meter = tryParseTimeSignature(timeSignature);

  let key: MeasurementValue = null;
  let chords: MeasurementValue = null;
  if (scene.chord_progression_id) {
    const progression = db
      .prepare(`SELECT key_tonic, key_mode, chords FROM chord_progressions WHERE id = ? AND project_id = ?`)
      .get(scene.chord_progression_id, scope.projectId) as
      | { key_tonic: string | null; key_mode: string | null; chords: string | null }
      | undefined;
    if (progression?.key_tonic) key = { tonic: progression.key_tonic, mode: progression.key_mode ?? null };
    if (progression?.chords) {
      try {
        chords = JSON.parse(progression.chords) as MeasurementValue;
      } catch {
        chords = null;
      }
    }
  }

  const tracks = readTracks(db, scope);
  if (scope.trackId !== null && tracks.length === 0) {
    return `track ${scope.trackId} is not a track of scene ${scope.sceneId}`;
  }
  const roles = [...new Set(tracks.map((t) => t.role).filter((r): r is string => typeof r === 'string' && r !== ''))].sort();

  return {
    sceneId: scene.id,
    sceneName: scene.display_name || scene.name,
    sceneType: scene.scene_type || 'scene',
    bars: scene.length_bars,
    timeSignature,
    meterNumerator: meter ? meter.num : null,
    meterDenominator: meter ? meter.den : null,
    bpm: project?.tempo ?? null,
    key,
    chords,
    genre: scene.genre,
    roles,
    trackCount: tracks.length,
    tracks: tracks.map((t): MeasurementValue => ({ ...t })),
  };
}

interface TrackFacts {
  [key: string]: MeasurementValue;
  id: string;
  kind: 'synth' | 'sample' | 'audio';
  name: string;
  role: string | null;
}

function readTracks(db: Database.Database, scope: StructuralScope): TrackFacts[] {
  const onlyTrack = scope.trackId !== null;
  const trackFilter = onlyTrack ? ' AND id = ?' : '';
  const args: string[] = onlyTrack ? [scope.sceneId, scope.projectId, scope.trackId as string] : [scope.sceneId, scope.projectId];

  const synth = db
    .prepare(
      `SELECT id, display_name, role, plugin_id, instrument_plugin_id, instrument_name, preset_state, muted, volume, pan, midi_data
       FROM tracks WHERE scene_id = ? AND project_id = ? AND binding_status != 'deleted'${trackFilter}
       ORDER BY track_index, created_at`
    )
    .all(...args) as SynthTrackRow[];
  const out: TrackFacts[] = synth.map((row) => ({
    id: row.id,
    kind: 'synth',
    name: row.display_name,
    role: row.role,
    pluginId: row.plugin_id,
    instrumentPluginId: row.instrument_plugin_id,
    instrumentName: row.instrument_name,
    presetName: presetNameOf(row.preset_state),
    hasNotes: midiNotesVerdict(row.midi_data) === 'notes',
    muted: flag(row.muted),
    volume: row.volume,
    pan: row.pan,
  }));

  let samples: SampleTrackRow[] = [];
  try {
    samples = db
      .prepare(
        `SELECT id, display_name, sample_id, muted, volume, pan
         FROM sample_tracks WHERE scene_id = ? AND project_id = ? AND binding_status != 'deleted'${trackFilter}
         ORDER BY created_at`
      )
      .all(...args) as SampleTrackRow[];
  } catch {
    samples = []; // no sample_tracks table (minimal schemas)
  }
  for (const row of samples) {
    let sample: SampleRow | undefined;
    if (row.sample_id) {
      try {
        sample = db
          .prepare(`SELECT filename, original_path, category, tags, origin FROM samples WHERE id = ?`)
          .get(row.sample_id) as SampleRow | undefined;
      } catch {
        sample = undefined;
      }
    }
    const { role } = sampleStemRoleFamily(sample ?? null);
    out.push({
      id: row.id,
      kind: 'sample',
      name: row.display_name,
      role,
      pluginId: null,
      sampleId: row.sample_id,
      sampleFilename: sample?.filename ?? null,
      sampleCategory: sample?.category ?? null,
      sampleTags: parseTags(sample?.tags ?? null),
      sampleOrigin: sample?.origin ?? null,
      muted: flag(row.muted),
      volume: row.volume,
      pan: row.pan,
    });
  }

  let audio: AudioTrackRow[] = [];
  try {
    audio = db
      .prepare(
        `SELECT id, display_name, plugin_id, muted, volume
         FROM audio_tracks WHERE scene_id = ? AND project_id = ? AND binding_status != 'deleted'${trackFilter}
         ORDER BY created_at`
      )
      .all(...args) as AudioTrackRow[];
  } catch {
    audio = []; // no audio_tracks table (minimal schemas)
  }
  for (const row of audio) {
    out.push({
      id: row.id,
      kind: 'audio',
      name: row.display_name,
      role: null,
      pluginId: row.plugin_id,
      muted: flag(row.muted),
      volume: row.volume,
    });
  }
  return out;
}
