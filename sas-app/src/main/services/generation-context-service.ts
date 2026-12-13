/**
 * Generation-context assembly — the ONE place scene context for LLM MIDI
 * generation is built from the DB.
 *
 * Two generation stacks consume it:
 *   - Path A (plugin host): `PluginHostImpl.getGenerationContext` /
 *     `getMusicalContext` delegate here, preserving the exact
 *     pre-extraction behavior panels and chat skill handlers rely on.
 *   - Path B (app tools): `generation-midi-tools.buildGenerationContextForTrack`
 *     assembles the same context for `dsl_generate_midi` / `add_instrument`,
 *     which previously generated blind (no sibling notes, no chords).
 *
 * Reference pinning (`pinTrackDbIds`) exempts explicitly-referenced tracks
 * from the note budget so "write in counterpoint against THESE tracks" can
 * never lose its reference material to automatic budget selection. Pinned
 * tracks are listed FIRST in `concurrentTracks` and flagged `pinned: true`
 * so formatters can render them as a distinct REFERENCE block.
 *
 * DB access is structural (`GenCtxDb`) so tests can drive it with real
 * in-memory sqlite or a prepare() stub. No engine RPC here — callers supply
 * engine-derived fallbacks (e.g. BPM).
 */

import type {
  MusicalContext,
  PluginChordSegment,
  PluginChordTiming,
  PluginConcurrentTrackInfo,
  PluginGenerationContext,
  PluginMidiNote,
} from '../../shared/types/plugin-sdk.types';
import {
  collapseChordTiming,
  expandStoredChordsToTiming,
  type StoredChordEntry,
} from './chord-timing';
import { tryParseTimeSignature } from '../../shared/utils/time-signature';
import {
  isGrooveLeaderPinEnabled,
  selectGrooveLeaders,
  selectTracksWithinBudget,
  type BudgetTrackInput,
} from './generation-context-priority';

/**
 * Maximum notes summed across all concurrent tracks. When the scene's tracks
 * would exceed this, WHOLE tracks (layers) are dropped by priority — pitched
 * before drums, interleaved so the groove survives — NEVER a track's length
 * (see generation-context-priority.ts). A track is included in full or not at
 * all; we never ship "the first few bars of every track". `truncatedTrackCount`
 * on `PluginGenerationContext` records how many whole tracks were dropped.
 * ~1000 notes ≈ 80 KB ≈ 20K tokens of MIDI.
 *
 * That 20K is deliberately a small fraction (~2%) of the BEST model's
 * ~1M-token window (see `GEMINI_PRO_CONTEXT_TOKENS` in
 * config/llm-models.ts) — the cap is bounded NOT by the context window
 * (we have huge headroom) but by musical coherence and the per-user daily
 * token quota (sas-gateway/app/constants.py). Raise with that quota, not
 * the window, in mind.
 *
 * PINNED tracks (`pinTrackDbIds`) are exempt: explicit references are user
 * intent and are always included whole; ambient tracks fill what remains.
 */
export const GEN_CTX_MAX_TOTAL_NOTES = 1000;

/**
 * Structural better-sqlite3 surface — matches the real Database and the
 * plugin-host test harness's prepare() stub.
 */
export interface GenCtxDb {
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
  };
}

// ---------------------------------------------------------------------------
// Scene musical core (project + scene + chord progression rows)
// ---------------------------------------------------------------------------

export interface SceneMusicalCore {
  key: string;
  mode: string;
  bars: number;
  genre: string | null;
  contractPrompt: string | null;
  /** Run-length-collapsed per-chord timing (see chord-timing.ts). */
  chordProgression: PluginChordTiming[];
  /** `projects.tempo` — may be 0/falsy; callers apply their own fallback. */
  tempo: number;
  timeSignature: string;
  /** The scene actually used (override ?? project.active_scene_id). */
  sceneId: string | null;
}

interface ProjectRow {
  tempo: number;
  time_signature_num: number;
  time_signature_den: number;
  active_scene_id: string | null;
}

interface SceneRow {
  length_bars: number;
  /** Migration 078: per-scene "N/D" meter (NOT NULL in DB; null-tolerant here for pre-migration reads). */
  time_signature: string | null;
  chord_progression_id: string | null;
  genre: string | null;
  contract_prompt: string | null;
}

interface ChordProgressionRow {
  key_tonic: string;
  key_mode: string;
  bars_per_chord: number;
  chords: string | null;
}

/**
 * Load the scene's musical ground truth (key/mode/bars/genre/contract +
 * collapsed chord timing) straight from the DB. Returns null when the
 * project row is missing. Throws on DB errors — callers own the fallback
 * policy (the plugin host warns + falls back to engine-only context).
 */
export function loadSceneMusicalCore(
  db: GenCtxDb,
  projectId: string,
  sceneIdOverride?: string | null
): SceneMusicalCore | null {
  const project = db
    .prepare('SELECT tempo, time_signature_num, time_signature_den, active_scene_id FROM projects WHERE id = ?')
    .get(projectId) as ProjectRow | undefined;
  if (!project) return null;

  const sceneId = sceneIdOverride ?? project.active_scene_id;
  let key = 'C';
  let mode = 'major';
  let bars = 4;
  let genre: string | null = null;
  let contractPrompt: string | null = null;
  // Migration 078: the SCENE's meter is authoritative; the project pair
  // (old-DAW import metadata) is only the no-scene fallback.
  let timeSignature = `${project.time_signature_num}/${project.time_signature_den}`;
  const chordProgression: PluginChordTiming[] = [];

  if (sceneId) {
    // Scene info (contract_prompt comes from migration 043)
    const scene = db
      .prepare('SELECT length_bars, time_signature, chord_progression_id, genre, contract_prompt FROM loop_sections WHERE id = ?')
      .get(sceneId) as SceneRow | undefined;

    if (scene) {
      bars = scene.length_bars;
      timeSignature = scene.time_signature ?? '4/4';
      genre = scene.genre ?? null;
      contractPrompt = scene.contract_prompt ?? null;

      if (scene.chord_progression_id) {
        const cp = db
          .prepare('SELECT key_tonic, key_mode, bars_per_chord, chords FROM chord_progressions WHERE id = ?')
          .get(scene.chord_progression_id) as ChordProgressionRow | undefined;

        if (cp) {
          key = cp.key_tonic;
          mode = cp.key_mode;

          // Chords live in the JSON column (the legacy `chords` table was
          // dropped in migration 040). The array is stored ONE ENTRY PER SLOT
          // (`position` is the slot index — one slot per denominator beat of
          // the scene's meter), so each entry expands to a one-slot segment
          // (qnPerSlot quarter notes; ×1 in 4/4) that collapseChordTiming()
          // merges back into per-chord segments. `bars_per_chord` is
          // intentionally NOT applied — see expandStoredChordsToTiming in
          // chord-timing.ts (multiplying position by it stretched the
          // progression 4× and only the first quarter reached MIDI
          // generation; the uniform qnPerSlot unit conversion is NOT that).
          const chords = cp.chords
            ? JSON.parse(cp.chords) as StoredChordEntry[]
            : [];
          const qnPerSlot = tryParseTimeSignature(timeSignature)?.qnPerSlot ?? 1;
          chordProgression.push(...expandStoredChordsToTiming(chords, qnPerSlot));
        }
      }
    }
  }

  return {
    key,
    mode,
    bars,
    genre,
    contractPrompt,
    // Run-length-collapse repeated per-bar chords so the LLM prompt carries
    // the harmonic shape compactly (see chord-timing.ts).
    chordProgression: collapseChordTiming(chordProgression),
    tempo: project.tempo,
    timeSignature,
    sceneId,
  };
}

// ---------------------------------------------------------------------------
// Concurrent-track candidates (tracks table)
// ---------------------------------------------------------------------------

export interface ConcurrentTrackCandidate extends BudgetTrackInput {
  /** Stable DB row id — correlates with `pinTrackDbIds`. */
  dbId?: string;
  /** Display name — context only, never an identifier. */
  name?: string;
  prompt: string | null;
  /** FULL parsed note list (never truncated). */
  notes: PluginMidiNote[];
}

interface TrackRow {
  id: string | null;
  engine_track_id: string | null;
  display_name: string | null;
  role: string | null;
  prompt: string | null;
  plugin_id: string | null;
  midi_data: string | null;
}

/**
 * Load every note-bearing track in the scene as a full-length candidate.
 * Cross-plugin by design: no `plugin_id` filter — drum generation sees synth
 * tracks and vice versa. Throws on DB errors (callers own fallback policy).
 */
export function loadConcurrentTrackCandidates(
  db: GenCtxDb,
  projectId: string,
  sceneId: string,
  excludeEngineTrackId?: string
): ConcurrentTrackCandidate[] {
  const rows = db.prepare(
    `SELECT id, engine_track_id, display_name, role, prompt, plugin_id, midi_data
       FROM tracks
      WHERE project_id = ? AND scene_id = ?
      ORDER BY track_index ASC, created_at ASC`
  ).all(projectId, sceneId) as TrackRow[];

  // Parse every candidate track to its FULL note list — never truncate a
  // track's length. Scene order is preserved here so the priority selector
  // can use it as a stable tie-break.
  const candidates: ConcurrentTrackCandidate[] = [];
  for (const row of rows) {
    const engineId = row.engine_track_id;
    if (!engineId) continue;
    if (excludeEngineTrackId && engineId === excludeEngineTrackId) continue;
    if (!row.midi_data) continue;

    // Parse the stored MIDI; bail on a single bad row instead of poisoning the whole context
    let rawNotes: Array<{ startTime: number; duration: number; pitch: number; velocity: number }>;
    try {
      const parsed: unknown = JSON.parse(row.midi_data);
      if (!Array.isArray(parsed)) continue;
      rawNotes = parsed as typeof rawNotes;
    } catch {
      continue;
    }

    const notes: PluginMidiNote[] = rawNotes
      .filter(n => typeof n?.startTime === 'number' && typeof n?.duration === 'number'
                && typeof n?.pitch === 'number' && typeof n?.velocity === 'number')
      .sort((a, b) => a.startTime - b.startTime)
      .map(n => ({
        pitch: n.pitch,
        startBeat: n.startTime,
        durationBeats: n.duration,
        velocity: n.velocity,
      }));

    candidates.push({
      trackId: engineId,
      role: row.role,
      pluginId: row.plugin_id,
      noteCount: notes.length,
      prompt: row.prompt,
      notes,
      dbId: row.id ?? undefined,
      name: row.display_name ?? undefined,
    });
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// Chord segmentation
// ---------------------------------------------------------------------------

/**
 * Bucket per-track notes into chord segments, mirroring
 * GenerationContextBuilder.segmentNotesByChords (music-engine/services).
 * Pure function — extracted so both generation stacks bucket identically.
 */
export function segmentNotesByChords(
  notes: PluginMidiNote[],
  chordProgression: readonly PluginChordTiming[],
): PluginChordSegment[] {
  if (chordProgression.length === 0) {
    // Without chord timing we can't bucket — return all notes under a
    // synthetic 'no-chord' segment so the LLM still sees them rather
    // than silently dropping the track's content.
    if (notes.length === 0) return [];
    const lastBeat = notes.reduce(
      (m, n) => Math.max(m, n.startBeat + n.durationBeats),
      0,
    );
    return [{ chord: 'none', chordRangeQn: [0, lastBeat], notes: [...notes] }];
  }
  return chordProgression.map(chord => ({
    chord: chord.symbol,
    chordRangeQn: [chord.startQn, chord.endQn] as [number, number],
    notes: notes.filter(
      n => n.startBeat >= chord.startQn && n.startBeat < chord.endQn,
    ),
  }));
}

// ---------------------------------------------------------------------------
// Full context assembly (shared by Path A + Path B)
// ---------------------------------------------------------------------------

export interface BuildGenerationContextOptions {
  /** Engine track id being (re)generated — excluded from candidates. */
  excludeTrackId?: string;
  /** DB row ids always included whole, exempt from the note budget. */
  pinTrackDbIds?: readonly string[];
  /** Prefix for console diagnostics, e.g. `PluginHost:@scope/synth`. */
  logTag?: string;
}

/**
 * Assemble the full generation context: chord head + budget-selected
 * concurrent tracks, with pinned references always included whole and
 * listed first. Returns an empty-track context when project/scene/db are
 * missing or the track query fails (matching the plugin host's historical
 * graceful degradation).
 */
export function buildPluginGenerationContext(
  db: GenCtxDb | null,
  projectId: string | null,
  sceneId: string | null,
  musical: Pick<MusicalContext, 'key' | 'mode' | 'genre' | 'chordProgression'>,
  opts: BuildGenerationContextOptions = {},
): PluginGenerationContext {
  const tag = opts.logTag ?? 'GenerationContext';
  const chordProgression: PluginGenerationContext['chordProgression'] = {
    key: { tonic: musical.key, mode: musical.mode },
    chordsWithTiming: musical.chordProgression,
    genre: musical.genre,
  };

  const emptyResult: PluginGenerationContext = {
    chordProgression,
    concurrentTracks: [],
  };

  if (!db || !projectId || !sceneId) {
    return emptyResult;
  }

  let candidates: ConcurrentTrackCandidate[];
  try {
    candidates = loadConcurrentTrackCandidates(db, projectId, sceneId, opts.excludeTrackId);
  } catch (error: unknown) {
    console.warn(`[${tag}] getGenerationContext: DB query failed:`, error);
    return emptyResult;
  }

  return assembleGenerationContext(candidates, musical, opts);
}

/**
 * The context from candidates already read (the music DB's rows on a legacy-engine project; the core document's tracks
 * on a core project, core-plugin-hosting.ts): the chord head plus the budget-selected concurrent tracks, pinned
 * references always included whole and listed first. `opts.excludeTrackId` is the reader's to apply.
 */
export function assembleGenerationContext(
  candidates: ConcurrentTrackCandidate[],
  musical: Pick<MusicalContext, 'key' | 'mode' | 'genre' | 'chordProgression'>,
  opts: BuildGenerationContextOptions = {},
): PluginGenerationContext {
  const tag = opts.logTag ?? 'GenerationContext';
  const chordProgression: PluginGenerationContext['chordProgression'] = {
    key: { tonic: musical.key, mode: musical.mode },
    chordsWithTiming: musical.chordProgression,
    genre: musical.genre,
  };

  // Pinned references are user intent — always included whole, never subject
  // to budget selection. Ambient tracks compete for the remaining budget.
  // With NO explicit pins, the groove leaders (kick/bass anchors) are
  // auto-pinned so every generation writes against the rhythm section's full
  // onsets (SAS_GROOVE_LEADER_PIN=0 disables). Explicit pins fully suppress
  // auto-pinning — callers like the drum panel curate their own pin sets.
  const explicitPins = opts.pinTrackDbIds ?? [];
  const pinSet =
    explicitPins.length > 0
      ? new Set(explicitPins)
      : isGrooveLeaderPinEnabled()
        ? new Set(selectGrooveLeaders(candidates))
        : new Set<string>();
  const pinned = pinSet.size > 0
    ? candidates.filter(c => c.dbId !== undefined && pinSet.has(c.dbId))
    : [];
  const ambient = pinSet.size > 0
    ? candidates.filter(c => !(c.dbId !== undefined && pinSet.has(c.dbId)))
    : candidates;
  const pinnedNoteCount = pinned.reduce((sum, c) => sum + c.noteCount, 0);

  // Drop WHOLE tracks (never lengths) to fit the budget — pitched layers
  // first, drums interleaved 2:1 so the groove survives. The user prompt and
  // musical context (key/BPM/chords/contract) are NOT part of this budget and
  // are always sent in full.
  const { included, dropped } = selectTracksWithinBudget(
    ambient,
    Math.max(0, GEN_CTX_MAX_TOTAL_NOTES - pinnedNoteCount),
  );
  if (dropped.length > 0) {
    console.warn(
      `[${tag}] getGenerationContext: kept ${included.length} of ` +
      `${ambient.length} concurrent tracks within the ${GEN_CTX_MAX_TOTAL_NOTES}-note ` +
      `budget; dropped ${dropped.length} whole lower-priority track(s): ` +
      `${dropped.map(d => d.role ?? d.trackId).join(', ')}`
    );
  }

  const toInfo = (track: ConcurrentTrackCandidate, isPinned: boolean): PluginConcurrentTrackInfo => ({
    trackId: track.trackId,
    role: track.role ?? undefined,
    presetCategory: null,
    notesByChord: segmentNotesByChords(track.notes, musical.chordProgression),
    prompt: track.prompt ?? undefined,
    originalNoteCount: track.noteCount,
    name: track.name,
    dbId: track.dbId,
    ...(isPinned ? { pinned: true as const } : {}),
  });

  const concurrentTracks: PluginConcurrentTrackInfo[] = [
    ...pinned.map(t => toInfo(t, true)),
    ...included.map(t => toInfo(t, false)),
  ];
  const truncatedTrackCount = dropped.length;

  return {
    chordProgression,
    concurrentTracks,
    ...(truncatedTrackCount > 0 ? { truncatedTrackCount } : {}),
  };
}
