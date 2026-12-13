/**
 * S-389: `midi-1` — the existing pure TS checks over a scene's STORED harmony, as one measurement:
 *   - `chordKey`: `detectKey(chords)` (music-engine/harmonic-rules-engine.ts) over the scene's
 *     contract progression;
 *   - `consistency`: `checkContractMidiConsistency` (music-engine/services/contract-midi-consistency.ts)
 *     — do the harmonic tracks' notes play the chords the contract shows, bar by bar.
 * No new music theory here; both checkers keep their own parameters. Structural evidence (stored
 * notes, not sound). Queries scoped `AND project_id = ?`.
 */

import type Database from 'better-sqlite3';

import type { Measurement, MeasurementValue, MeasurementValues } from '../../../shared/types/measurement.types';
import { DEFAULT_TIME_SIGNATURE, tryParseTimeSignature } from '../../../shared/utils/time-signature';
import { HARMONIC_INSTRUMENT_TYPES, type InstrumentType } from '../../../music-engine/constants/instrument-classification';
import { detectKey } from '../../../music-engine/harmonic-rules-engine';
import {
  checkContractMidiConsistency,
  type ConsistencyMidiNote,
  type HarmonicTrackMidi,
} from '../../../music-engine/services/contract-midi-consistency';
import { buildMeasurement, failedMeasurement, sha256OfFacts } from './measurement-envelope';

const PRODUCER = { tool: 'sas-app', command: 'midi-checkers' } as const;

export interface MidiScope {
  projectId: string;
  sceneId: string;
}

/** A stored chord slot (`"Root:quality"` or the DB `{root, quality}` object) as `"Root:quality"`. */
export function chordSlotToString(slot: unknown): string | null {
  if (typeof slot === 'string') return slot.includes(':') ? slot : null;
  if (slot !== null && typeof slot === 'object' && 'root' in slot) {
    const { root, quality } = slot as { root: unknown; quality?: unknown };
    if (typeof root !== 'string' || root === '') return null;
    return `${root}:${typeof quality === 'string' && quality !== '' ? quality : 'maj'}`;
  }
  return null;
}

function parseNotes(raw: Buffer | string | null): ConsistencyMidiNote[] {
  if (raw === null) return [];
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
  try {
    const parsed: unknown = JSON.parse(text);
    const list = Array.isArray(parsed)
      ? parsed
      : parsed !== null && typeof parsed === 'object' && Array.isArray((parsed as { notes?: unknown }).notes)
        ? (parsed as { notes: unknown[] }).notes
        : [];
    const notes: ConsistencyMidiNote[] = [];
    for (const n of list) {
      if (n === null || typeof n !== 'object') continue;
      const { pitch, startTime } = n as { pitch?: unknown; startTime?: unknown };
      if (typeof pitch === 'number' && typeof startTime === 'number') notes.push({ pitch, startTime });
    }
    return notes;
  } catch {
    return [];
  }
}

function isHarmonicRole(role: string | null): boolean {
  return role !== null && HARMONIC_INSTRUMENT_TYPES.has(role as InstrumentType);
}

/** Measure a scene's stored harmony. Never throws. */
export function measureMidi(db: Database.Database, scope: MidiScope): Measurement {
  const emptySubject = {
    kind: 'scene' as const,
    sha256: '',
    contentHash: null,
    recipe: null,
    grid: null,
    sceneId: scope.sceneId,
    trackId: null,
  };
  try {
    const scene = db
      .prepare(`SELECT length_bars, time_signature, chord_progression_id FROM loop_sections WHERE id = ? AND project_id = ?`)
      .get(scope.sceneId, scope.projectId) as
      | { length_bars: number; time_signature: string | null; chord_progression_id: string | null }
      | undefined;
    if (!scene) {
      return failedMeasurement('midi-1', emptySubject, PRODUCER, {}, 'error', `scene ${scope.sceneId} is not a scene of this project`);
    }
    const meter = tryParseTimeSignature(scene.time_signature || DEFAULT_TIME_SIGNATURE);
    const beatsPerBar = meter && Number.isInteger(meter.quarterNotesPerBar) ? meter.quarterNotesPerBar : null;
    const params: MeasurementValues = { beatsPerBar };

    let storedChords: unknown[] = [];
    if (scene.chord_progression_id) {
      const row = db
        .prepare(`SELECT chords FROM chord_progressions WHERE id = ? AND project_id = ?`)
        .get(scene.chord_progression_id, scope.projectId) as { chords: string | null } | undefined;
      if (row?.chords) {
        try {
          const parsed: unknown = JSON.parse(row.chords);
          if (Array.isArray(parsed)) storedChords = parsed;
        } catch {
          storedChords = [];
        }
      }
    }
    const chordStrings = storedChords.map(chordSlotToString).filter((c): c is string => c !== null);

    let chordKey: MeasurementValue = null;
    if (chordStrings.length > 0) {
      try {
        const key = detectKey(chordStrings);
        chordKey = key ? { tonic: key.tonic, mode: key.mode } : null;
      } catch {
        chordKey = null;
      }
    }

    const trackRows = db
      .prepare(
        `SELECT display_name, role, midi_data FROM tracks
         WHERE scene_id = ? AND project_id = ? AND binding_status != 'deleted'`
      )
      .all(scope.sceneId, scope.projectId) as Array<{ display_name: string; role: string | null; midi_data: Buffer | string | null }>;
    const harmonic: HarmonicTrackMidi[] = trackRows
      .filter((t) => isHarmonicRole(t.role))
      .map((t) => ({ trackName: t.display_name, ...(t.role ? { role: t.role } : {}), notes: parseNotes(t.midi_data) }))
      .filter((t) => t.notes.length > 0);

    let consistency: MeasurementValue = null;
    if (storedChords.length > 0 && harmonic.length > 0 && beatsPerBar !== null) {
      const result = checkContractMidiConsistency(storedChords, scene.length_bars, harmonic, { beatsPerBar });
      consistency = {
        consistent: result.consistent,
        judgedBars: result.judgedBars,
        mismatchBars: result.mismatches.map((m) => m.bar),
      };
    }

    const values: MeasurementValues = {
      chordKey,
      chords: chordStrings,
      chordCount: chordStrings.length,
      harmonicTrackCount: harmonic.length,
      consistency,
    };
    const nothing = chordStrings.length === 0 && harmonic.length === 0;
    return buildMeasurement({
      id: 'midi-1',
      subject: { ...emptySubject, sha256: sha256OfFacts({ sceneId: scope.sceneId, ...values }) },
      producedBy: PRODUCER,
      params,
      status: nothing ? 'insufficient_signal' : 'ok',
      values,
      ...(nothing ? { reason: 'the scene has no contract chords and no harmonic notes' } : {}),
    });
  } catch (err) {
    return failedMeasurement(
      'midi-1',
      emptySubject,
      PRODUCER,
      {},
      'error',
      `could not read the scene's harmony: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}
