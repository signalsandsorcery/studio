/**
 * S-311 (export phase C, Steve's D-130; D-131 "Notes, off by default") — the export's resolved `score`
 * block and its `scoreHash`. The contract resolves the score (`exportScore`: the timing maps, the bar
 * grid, the sections and every layer as it plays — spans, fades, gains, placed effects, silence); the
 * host supplies what only it knows:
 *   - each layer's ROLE: the track's role through the app's one normaliser (`normalizePluginRole`);
 *     no role (a loop, an audio layer, an unclassified track) = null, so its bucket is null too;
 *   - each layer's NOTES, only when the export asks for them (`options.scoreNotes`): `tracks.midi_data`
 *     parsed as stored — loop notes in quarter notes from the loop's start ({startTime, duration, pitch,
 *     velocity}). With notes off, midi_data is never read.
 *   - each scene's HARMONY (export 1.5.0): its key and chord plan from `chord_progressions`
 *     (one stored entry per meter slot), as loop quarter notes with each chord's type and pitch classes;
 *     a scene without a progression is given no key and no chords, so the contract writes it unknown.
 * Silence is the arranger's own row mute / solo (doc.trackStates, via the lowering) — Compose's mutes
 * are Compose's (S-210, D-090).
 */
import type Database from 'better-sqlite3';
import {
  exportHarmonyPayload,
  exportLyricsPayload,
  exportScore,
  exportScorePayload,
  type ExportScoreV1,
  type LoopNote,
  type LoweredArrangement,
  type SceneCatalog,
  type ScoreChordInput,
  type ScoreSceneHarmonyInput,
  type ScoreSectionInput,
  type ScoreTrackInput,
} from '@signalsandsorcery/arranger-contract';
import { resolveSectionLines } from '@signalsandsorcery/plugin-sdk/song-lyrics';
import type { SongLyrics } from '../../../shared/types/song-lyrics.types';

import { normalizePluginRole } from '../../../music-engine/constants/instrument-classification';
import { CHORD_TYPES, notePc, type ChordDef } from '../../../music-engine/music-theory-constants';
import { tryParseTimeSignature } from '../../../shared/utils/time-signature';
import { contractSha256 } from './arrangement-export-sidecar';

export interface ExportScoreBlock {
  score: ExportScoreV1;
  /** sha256(canonicalJson(exportScorePayload(score, timingHash))), as the other hashes. */
  scoreHash: string;
  /** S-409 (export 1.4.0): sha256(canonicalJson(exportLyricsPayload(score))) — only when the score carries words. */
  lyricsHash?: string;
  /** export 1.5.0: sha256(canonicalJson(exportHarmonyPayload(score))) — only when the score carries harmony. */
  harmonyHash?: string;
}

/** A stored chord type's canonical CHORD_TYPES entry: by its own symbol, or by a name older rows use. */
const QUALITY_ALIASES: Readonly<Record<string, string>> = {
  '': 'maj', major: 'maj', M: 'maj', minor: 'min', m: 'min', dom7: '7', dominant7: '7', major7: 'maj7', M7: 'maj7',
  minor7: 'min7', m7: 'min7', halfdim: 'm7b5', 'half-dim': 'm7b5', min7b5: 'm7b5', diminished: 'dim', augmented: 'aug',
  m9: 'min9', minor9: 'min9', major9: 'maj9', maj6: '6', min6: 'm6', minadd9: 'm(add9)',
};
const CHORD_BY_SYMBOL: ReadonlyMap<string, ChordDef> = new Map(Object.values(CHORD_TYPES).map((c: ChordDef): [string, ChordDef] => [c.symbol, c]));
/** The compact suffix a chord symbol carries (C, Cm, C7, Cmaj7 …); as chord-timing.ts spells chords for the app's prompts. */
const SYMBOL_SUFFIX: Readonly<Record<string, string>> = { maj: '', min: 'm', min7: 'm7', min9: 'm9' };

/** A stored chord (`{root, quality}`) as the export names it: canonical type, symbol and pitch classes (null for a type the app doesn't know). */
export function exportChordOf(root: string, quality: string | null | undefined): { root: string; quality: string; symbol: string; pitchClasses: number[] | null } {
  const raw = (quality ?? '').trim();
  const canonical = CHORD_BY_SYMBOL.has(raw) ? raw : QUALITY_ALIASES[raw] ?? QUALITY_ALIASES[raw.toLowerCase()] ?? raw;
  const def = CHORD_BY_SYMBOL.get(canonical);
  const rootName = root.trim();
  let pitchClasses: number[] | null = null;
  if (def) {
    try {
      const rootPc = notePc(rootName);
      pitchClasses = [...new Set(def.intervals.map((iv: number): number => (rootPc + (iv % 12)) % 12))];
    } catch {
      pitchClasses = null; // a root the theory tables don't spell
    }
  }
  const suffix = def ? SYMBOL_SUFFIX[canonical] ?? canonical : raw;
  return { root: rootName, quality: canonical, symbol: `${rootName}${suffix}`, pitchClasses };
}

interface StoredChord {
  root?: unknown;
  quality?: unknown;
  position?: unknown;
}

/**
 * A scene's stored progression as the export's harmony input. `chords` is the JSON column: one entry per SLOT
 * (`position` = slot index; a slot is one denominator beat of the scene's meter), so each entry spans `qnPerSlot`
 * quarter notes (chord-timing.ts; never scaled by bars_per_chord). Unreadable entries are skipped.
 */
export function sceneHarmonyFromStored(row: { key_tonic: string | null; key_mode: string | null; chords: string | null; time_signature: string | null }): ScoreSceneHarmonyInput {
  const key = row.key_tonic && row.key_mode ? { tonic: row.key_tonic, mode: row.key_mode } : null;
  let stored: unknown = [];
  try {
    stored = row.chords ? JSON.parse(row.chords) : [];
  } catch {
    stored = [];
  }
  const qnPerSlot = tryParseTimeSignature(row.time_signature ?? '4/4')?.qnPerSlot ?? 1;
  const chords: ScoreChordInput[] = [];
  for (const entry of Array.isArray(stored) ? (stored as StoredChord[]) : []) {
    if (entry === null || typeof entry !== 'object') continue;
    const { root, quality, position } = entry;
    if (typeof root !== 'string' || root.trim() === '' || typeof position !== 'number' || !Number.isInteger(position) || position < 0) continue;
    const chord = exportChordOf(root, typeof quality === 'string' ? quality : '');
    chords.push({ startQn: position * qnPerSlot, endQn: (position + 1) * qnPerSlot, ...chord });
  }
  chords.sort((a: ScoreChordInput, b: ScoreChordInput): number => a.startQn - b.startQn);
  return { key, chords };
}

/** Every scene's key and chord plan (project-scoped); a scene without a progression has neither. */
export function readSceneHarmony(db: Database.Database, projectId: string): Record<string, ScoreSceneHarmonyInput> {
  const rows = db
    .prepare(
      `SELECT ls.id AS id, ls.time_signature AS time_signature, cp.key_tonic AS key_tonic, cp.key_mode AS key_mode, cp.chords AS chords
         FROM loop_sections ls
         LEFT JOIN chord_progressions cp ON cp.id = ls.chord_progression_id
        WHERE ls.project_id = ?`
    )
    .all(projectId) as Array<{ id: string; time_signature: string | null; key_tonic: string | null; key_mode: string | null; chords: string | null }>;
  const out: Record<string, ScoreSceneHarmonyInput> = {};
  for (const row of rows) out[row.id] = sceneHarmonyFromStored(row);
  return out;
}

/**
 * S-406 / S-409 (export 1.4.0): each placement's role and words from the bound arrangement's song lyric document —
 * `sameAs` resolved into literal lines (a repeated chorus carries its words in full), spare verses left out (no
 * placement). The contract decides the rest: when ANY section has words every section carries `lyrics` (an
 * instrumental one `[]`), when none has words no section does; `role` is trimmed and lower-cased there.
 */
export function scoreSectionInputs(doc: SongLyrics | null | undefined): Record<string, ScoreSectionInput> {
  const out: Record<string, ScoreSectionInput> = {};
  if (!doc) return out;
  for (const [instanceId, section] of Object.entries(doc.sections)) {
    out[instanceId] = { ...(section.role ? { role: section.role } : {}), lyrics: resolveSectionLines(doc, instanceId) };
  }
  return out;
}

/** A layer's role for the score: the normalised role, or null (none / unclassified). */
export function scoreRoleOf(raw: string | null | undefined): string | null {
  const role = normalizePluginRole(raw);
  return role === 'unclassified' ? null : role;
}

function isLoopNote(value: unknown): value is LoopNote {
  if (value === null || typeof value !== 'object') return false;
  const n = value as Record<string, unknown>;
  return ['startTime', 'duration', 'pitch', 'velocity'].every((k: string) => typeof n[k] === 'number' && Number.isFinite(n[k]));
}

/**
 * A track's stored part (`tracks.midi_data`) as loop notes: the bare array the panels store, or
 * `{ notes: [...] }`. Unreadable → null (the layer gets no notes); malformed notes are skipped.
 */
export function parseLoopNotes(raw: Buffer | string | null | undefined): LoopNote[] | null {
  if (raw === null || raw === undefined) return null;
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
  if (text.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const list: unknown = Array.isArray(parsed)
    ? parsed
    : parsed !== null && typeof parsed === 'object'
      ? (parsed as { notes?: unknown }).notes
      : null;
  if (!Array.isArray(list)) return null;
  return list.filter(isLoopNote).map((n: LoopNote): LoopNote => ({ startTime: n.startTime, duration: n.duration, pitch: n.pitch, velocity: n.velocity }));
}

/** The project's MIDI parts by track id (project-scoped; only `tracks` carries MIDI). */
export function readLoopNotes(db: Database.Database, projectId: string): Record<string, LoopNote[]> {
  const rows = db
    .prepare(`SELECT id, midi_data FROM tracks WHERE project_id = ? AND midi_data IS NOT NULL`)
    .all(projectId) as Array<{ id: string; midi_data: Buffer | string | null }>;
  const out: Record<string, LoopNote[]> = {};
  for (const row of rows) {
    const notes = parseLoopNotes(row.midi_data);
    if (notes) out[row.id] = notes;
  }
  return out;
}

/** The score's per-layer input: every catalog track's role, plus its notes when they are asked for. */
export function scoreTrackInputs(catalog: SceneCatalog, notes: Readonly<Record<string, readonly LoopNote[]>> | null): Record<string, ScoreTrackInput> {
  const out: Record<string, ScoreTrackInput> = {};
  for (const track of catalog.tracks) {
    const id = String(track.id);
    const loop = notes ? notes[id] : undefined;
    out[id] = { role: scoreRoleOf(track.role), ...(loop ? { notes: loop } : {}) };
  }
  return out;
}

/**
 * The score block of an export: the SAME lowering, bpm and sample rate as its timing / arrangement
 * hashes (so the bars and sections line up with them), and the scoreHash over the score's payload.
 * `notes` null = the export leaves notes out (and midi_data was never read).
 */
export function buildExportScore(input: {
  lowered: LoweredArrangement;
  catalog: SceneCatalog;
  bpm: number;
  sampleRate: number;
  timingHash: string;
  notes: Readonly<Record<string, readonly LoopNote[]>> | null;
  /** S-406: the arrangement's song lyric document (null / absent = no words, no roles: a 1.3-shaped score). */
  lyrics?: SongLyrics | null;
  /** export 1.5.0: every scene's key and chord plan; absent = no harmony (a 1.4-shaped score). */
  scenes?: Record<string, ScoreSceneHarmonyInput> | null;
}): ExportScoreBlock {
  const score = exportScore({
    lowered: input.lowered,
    catalog: input.catalog,
    bpm: input.bpm,
    sampleRate: input.sampleRate,
    tracks: scoreTrackInputs(input.catalog, input.notes),
    notes: input.notes !== null,
    sections: scoreSectionInputs(input.lyrics),
    ...(input.scenes ? { scenes: input.scenes } : {}),
  });
  const lyricsPayload = exportLyricsPayload(score);
  const harmonyPayload = exportHarmonyPayload(score);
  return {
    score,
    scoreHash: contractSha256(exportScorePayload(score, input.timingHash)),
    ...(lyricsPayload !== null ? { lyricsHash: contractSha256(lyricsPayload) } : {}),
    ...(harmonyPayload !== null ? { harmonyHash: contractSha256(harmonyPayload) } : {}),
  };
}
