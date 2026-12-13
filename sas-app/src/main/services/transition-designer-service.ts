/**
 * Transition Designer orchestration service (Phase T).
 *
 * Main-process twin of the per-panel Transition Designer flows (crossfade
 * pairs, orphan fades, loops audio transitions). The agent tools in
 * `src/main/tools/transition-designer-tools.ts` are thin wrappers over this
 * module so behavior can be unit-tested without the ToolRegistry.
 *
 * UI coherence: everything here writes the SAME artifacts the panels write —
 * `CrossfadeMeta` / `FadeMeta` plugin_data keys under the owning panel's
 * plugin id (shapes pinned by `src/shared/transition/__tests__/sdk-parity.
 * test.ts`), volume-automation curves from the shared builders, and layer
 * tracks whose rows/scene-data are faithful copies of their sources. The
 * panels reload on the automatic `mutations:tool-executed` broadcast and
 * group the new layers exactly as if a human had clicked Create.
 *
 * Reuse map (per the approved plan):
 *  - pools           → `loadImportCandidateRows` (plugin-host-mixins/scene-context.ts)
 *  - layer creation  → the proven `import_track_from_scene` engine-copy recipe
 *                      (copyTrackToScene → clearMidiClips → createMidiClip →
 *                      insertCopiedRow → copyTrackSceneData → setTrackName)
 *  - LLM             → `getLLMService().generate` + a self-built
 *                      "Musical Context:" prefix for the TRANSITION scene
 *  - curves          → DIRECT `engine.setTrackVolumeAutomation` RPC (never
 *                      through PluginHostImpl — assertOwned rightly rejects
 *                      non-plugin callers)
 *  - loops           → `fitSampleToBars` + extracted `createSampleTrackInScene`
 *                      / `renderSampleEffectToLibrary` (delay = offline echo)
 *
 * FX preservation: MIDI layers inherit the source's FULL FX chain via the
 * engine tree copy + externalFx blob copy, hardened by a post-copy
 * `ensureTrackExternalFx` raw-state replay (createMidiLayerFromSource). The
 * LOOPS path creates fresh sample tracks and copies no FX — deliberate v1
 * scope, matching the loops panel's own behavior.
 *
 * BASS is deliberately absent from FAMILY_PLUGIN_IDS: basslines are voice
 * GROUPS (1..N tracks), and the bass panel's transitions are verbatim GROUP
 * fades (SDK panel-core `handleCreateVerbatimGroupFade`) — panel-only for
 * now. Adding agent parity means a 'bass' family whose fade expands the whole
 * voice group; until then the transition_* tools neither create nor list
 * bass group fades.
 */

import { v4 as uuidv4 } from 'uuid';
import type DatabaseType from 'better-sqlite3';
import { getSharedEngine } from '../../audio-engine/engine-client';
import type { PluginMidiNote } from '../../shared/types/plugin-sdk.types';
import { LLM_PROMPT_ROLES } from '../../music-engine/constants/instrument-classification';
import { MidiProcessor } from '../../services/midi/post-processing/midi-processor';
import type { ProcessingOptions } from '../../services/midi/post-processing/midi-processor';
import type { ClipSpec as ServicesClipSpec, Note } from '../../services/midi/schemas/clip-spec.schema';
import { sliderToDb } from '../../shared/utils/volume-conversion';
import { barsToSeconds, tryParseTimeSignature } from '../../shared/utils/time-signature';
import { collapseChordTiming, expandStoredChordsToTiming, type StoredChordEntry } from './chord-timing';
import { getLLMService } from './llm-service';
import { PluginDataService } from './plugin-data-service';
import { readTrackSound } from './track-sound-read';
import { matchEngineTrackByAppId } from './engine-track-match';
import { scheduleProjectSave } from './debounced-project-save';
import {
  loadImportCandidateRows,
  type ImportCandidateRow,
} from './plugin-host-mixins/scene-context';
import {
  insertCopiedRow,
  copyTrackSceneData,
  uniqueDisplayName,
  nextTrackIndex,
  type DbRow,
} from './track-row-copy';
import {
  buildCrossfadeVolumeCurves,
  parseCrossfadePairs,
  type CrossfadeMeta,
  type CrossfadePairMeta,
} from '../../shared/transition/crossfade-meta';
import { buildFadeVolumeCurve, parseFades, type FadeDirection, type FadeEntry, type FadeGesture, type FadeMeta } from '../../shared/transition/fade-meta';
import { buildCrossfadeInpaintPrompt } from '../../shared/transition/crossfade-inpaint';

// ---------------------------------------------------------------------------
// Families
// ---------------------------------------------------------------------------

/** The four Transition Designer panel families. */
export type TransitionFamily = 'synth' | 'drum' | 'instrument' | 'loops';

/** Owning panel plugin id per family — the plugin_id metas are written under. */
export const FAMILY_PLUGIN_IDS: Record<TransitionFamily, string> = {
  synth: '@signalsandsorcery/synth-generator',
  drum: '@signalsandsorcery/drum-generator',
  instrument: '@signalsandsorcery/instrument-generator',
  loops: '@signalsandsorcery/loops',
};

export const TRANSITION_FAMILIES: readonly TransitionFamily[] = ['synth', 'drum', 'instrument', 'loops'];

/** Per-panel track ceiling (mirrors the panels' MAX_TRACKS). */
export const MAX_TRACKS_PER_FAMILY = 16;

type Db = DatabaseType.Database;

// ---------------------------------------------------------------------------
// Transition scene context
// ---------------------------------------------------------------------------

export interface TransitionSceneRow {
  dbSceneId: string;
  /** User-facing label (display_name, falling back to the internal name). */
  name: string;
  sceneType: 'scene' | 'transition';
  fromSceneId: string | null;
  toSceneId: string | null;
  bars: number;
  /** Migration 078: the scene's "N/D" meter ('4/4' fallback). */
  timeSignature: string;
}

/** Read one scene row, project-scoped. Null when it doesn't exist in the project. */
export function readSceneRow(db: Db, projectId: string, dbSceneId: string): TransitionSceneRow | null {
  const row = db
    .prepare(
      `SELECT id, name, display_name, scene_type, transition_from_scene_id, transition_to_scene_id, length_bars, time_signature
         FROM loop_sections WHERE id = ? AND project_id = ?`,
    )
    .get(dbSceneId, projectId) as
    | {
        id: string;
        name: string;
        display_name: string | null;
        scene_type: string | null;
        transition_from_scene_id: string | null;
        transition_to_scene_id: string | null;
        length_bars: number | null;
        time_signature: string | null;
      }
    | undefined;
  if (!row) return null;
  return {
    dbSceneId: row.id,
    name: row.display_name ?? row.name,
    sceneType: row.scene_type === 'transition' ? 'transition' : 'scene',
    fromSceneId: row.transition_from_scene_id,
    toSceneId: row.transition_to_scene_id,
    bars: typeof row.length_bars === 'number' && row.length_bars > 0 ? row.length_bars : 4,
    timeSignature: row.time_signature ?? '4/4',
  };
}

/** List every transition scene in the project (for the "which transition?" resolution). */
export function listTransitionScenes(db: Db, projectId: string): TransitionSceneRow[] {
  const rows = db
    .prepare(
      `SELECT id FROM loop_sections
        WHERE project_id = ? AND scene_type = 'transition'
        ORDER BY position ASC, name ASC`,
    )
    .all(projectId) as Array<{ id: string }>;
  return rows
    .map((r) => readSceneRow(db, projectId, r.id))
    .filter((r): r is TransitionSceneRow => r !== null);
}

// ---------------------------------------------------------------------------
// Pools + metas
// ---------------------------------------------------------------------------

export interface TransitionPoolTrack {
  dbId: string;
  engineTrackId: string | null;
  name: string;
  role: string | null;
  family: TransitionFamily;
  /** Owning panel plugin id (meta write target). */
  pluginId: string;
  /** True when a crossfade/fade in this transition already consumed this source. */
  used: boolean;
}

export interface TransitionMetas {
  pairs: Array<CrossfadePairMeta & { family: TransitionFamily }>;
  fades: Array<FadeEntry & { family: TransitionFamily }>;
  /** Source dbIds already consumed by any pair/fade (the "used once" set). */
  usedSourceDbIds: Set<string>;
}

/**
 * Read all crossfade/fade metas persisted in a transition scene across the
 * four panel plugin ids, via the SAME defensive parsers the panels use.
 */
export function readTransitionMetas(db: Db, projectId: string, transitionDbSceneId: string): TransitionMetas {
  const pairs: TransitionMetas['pairs'] = [];
  const fades: TransitionMetas['fades'] = [];
  const usedSourceDbIds = new Set<string>();

  for (const family of TRANSITION_FAMILIES) {
    const pluginId = FAMILY_PLUGIN_IDS[family];
    const pds = new PluginDataService(pluginId, projectId);
    const sceneData = pds.getAll('scene', transitionDbSceneId);
    for (const pair of parseCrossfadePairs(sceneData)) {
      pairs.push({ ...pair, family });
      if (pair.originSourceDbId) usedSourceDbIds.add(pair.originSourceDbId);
      if (pair.targetSourceDbId) usedSourceDbIds.add(pair.targetSourceDbId);
    }
    for (const fade of parseFades(sceneData)) {
      fades.push({ ...fade, family });
      if (fade.meta.sourceTrackDbId) usedSourceDbIds.add(fade.meta.sourceTrackDbId);
    }
  }
  return { pairs, fades, usedSourceDbIds };
}

function rowToPoolTrack(row: ImportCandidateRow, family: TransitionFamily, used: Set<string>): TransitionPoolTrack {
  return {
    dbId: row.id,
    engineTrackId: row.engine_track_id,
    name: row.display_name,
    role: row.role,
    family,
    pluginId: FAMILY_PLUGIN_IDS[family],
    used: used.has(row.id),
  };
}

/**
 * Load the from/to pairing pools for one scene, across all four families,
 * with the SAME family + panel-ownership narrowing the panel pickers use
 * (`loadImportCandidateRows`). `usedSourceDbIds` marks (does not hide)
 * already-consumed sources so callers can produce the specific "used once"
 * envelope instead of a generic not-found.
 */
export function loadScenePool(
  db: Db,
  projectId: string,
  sceneDbId: string,
  usedSourceDbIds: Set<string>,
): TransitionPoolTrack[] {
  const out: TransitionPoolTrack[] = [];
  for (const family of TRANSITION_FAMILIES) {
    const rows = loadImportCandidateRows(
      db,
      sceneDbId,
      projectId,
      family === 'loops' ? 'sample' : 'midi',
      FAMILY_PLUGIN_IDS[family],
    );
    for (const row of rows) out.push(rowToPoolTrack(row, family, usedSourceDbIds));
  }
  return out;
}

/** Count a family's member tracks already living IN the transition scene (MAX_TRACKS gate). */
export function countFamilyMembers(
  db: Db,
  projectId: string,
  transitionDbSceneId: string,
  family: TransitionFamily,
): number {
  return loadImportCandidateRows(
    db,
    transitionDbSceneId,
    projectId,
    family === 'loops' ? 'sample' : 'midi',
    FAMILY_PLUGIN_IDS[family],
  ).length;
}

// ---------------------------------------------------------------------------
// Musical context for the (possibly non-active) transition scene
// ---------------------------------------------------------------------------

export interface TransitionMusicalContext {
  key: string;
  mode: string;
  bpm: number;
  bars: number;
  genre: string | null;
  timeSignature: string;
  contractPrompt: string | null;
  /** The "Musical Context:" prefix block generateWithLLM would prepend. */
  block: string;
}

/**
 * Build the SAME "Musical Context:" prefix `host.generateWithLLM` prepends,
 * but for an explicit scene (the transition scene is usually not the active
 * one). Mirrors `PluginHostImplCore.getMusicalContext` (incl. the quality→
 * symbol mapping and `collapseChordTiming`) + the prefix assembly in
 * `plugin-host-mixins/host-services.ts`.
 */
export function buildTransitionMusicalContext(db: Db, projectId: string, dbSceneId: string): TransitionMusicalContext {
  const project = db
    .prepare('SELECT tempo, time_signature_num, time_signature_den FROM projects WHERE id = ?')
    .get(projectId) as
    | { tempo: number; time_signature_num: number; time_signature_den: number }
    | undefined;
  const tempo = project?.tempo && project.tempo > 0 ? project.tempo : 120;
  const tsNum = project?.time_signature_num ?? 4;
  const tsDen = project?.time_signature_den ?? 4;

  let key = 'C';
  let mode = 'major';
  let bars = 4;
  let genre: string | null = null;
  let contractPrompt: string | null = null;
  // The SCENE's meter (Migration 078) is authoritative; the project pair
  // (old-DAW import metadata) is only the no-scene fallback — the
  // same precedence loadSceneMusicalCore uses. This is what fixes the old
  // contradiction of printing the project meter beside 4/4 bar math.
  let timeSignature = `${tsNum}/${tsDen}`;
  const chordProgression: Array<{ symbol: string; startQn: number; endQn: number }> = [];

  const scene = db
    .prepare('SELECT length_bars, time_signature, chord_progression_id, genre, contract_prompt FROM loop_sections WHERE id = ? AND project_id = ?')
    .get(dbSceneId, projectId) as
    | { length_bars: number; time_signature: string | null; chord_progression_id: string | null; genre: string | null; contract_prompt: string | null }
    | undefined;

  if (scene) {
    bars = scene.length_bars || 4;
    genre = scene.genre ?? null;
    contractPrompt = scene.contract_prompt ?? null;
    timeSignature = scene.time_signature ?? '4/4';

    if (scene.chord_progression_id) {
      const cp = db
        .prepare('SELECT key_tonic, key_mode, bars_per_chord, chords FROM chord_progressions WHERE id = ?')
        .get(scene.chord_progression_id) as
        | { key_tonic: string; key_mode: string; bars_per_chord: number; chords: string | null }
        | undefined;
      if (cp) {
        key = cp.key_tonic;
        mode = cp.key_mode;
        // Per-slot chord array → one-slot timing segments (collapsed below),
        // scaled by the SCENE's qnPerSlot (×1 for every /4 meter incl. 4/4).
        // See expandStoredChordsToTiming in chord-timing.ts: `position` is a
        // slot index and must NOT be scaled by bars_per_chord (that stretched
        // the progression 4× so only the first quarter reached MIDI
        // generation); the uniform qnPerSlot unit conversion is NOT that.
        const chords = cp.chords
          ? (JSON.parse(cp.chords) as StoredChordEntry[])
          : [];
        const qnPerSlot =
          tryParseTimeSignature(scene.time_signature ?? '4/4')?.qnPerSlot ?? 1;
        chordProgression.push(...expandStoredChordsToTiming(chords, qnPerSlot));
      }
    }
  }

  const collapsed = collapseChordTiming(chordProgression);
  const chordSummary =
    collapsed.length > 0
      ? collapsed.map((c) => `${c.symbol} (beat ${c.startQn}-${c.endQn})`).join(', ')
      : 'none';

  // Total qn = bars × the SCENE meter's qn-per-bar (fractional-safe; the
  // legacy `bars * 4` contradicted any non-4/4 label on this same line).
  const totalQn = bars * (tryParseTimeSignature(timeSignature)?.quarterNotesPerBar ?? 4);
  const contextLines = [
    `Musical Context:`,
    `- Key: ${key} ${mode}`,
    `- BPM: ${tempo}`,
    `- Time Signature: ${timeSignature}`,
    `- Bars: ${bars}`,
    `- Genre: ${genre ?? 'unspecified'}`,
    `- Chord Progression: ${chordSummary}`,
    `- Total clip length: ${totalQn} quarter-note beats (${bars} bars of ${timeSignature})`,
  ];
  if (contractPrompt && contractPrompt.trim().length > 0) {
    contextLines.push(`- Scene Contract: ${contractPrompt.trim()}`);
  }
  contextLines.push(``);

  return {
    key,
    mode,
    bpm: tempo,
    bars,
    genre,
    timeSignature,
    contractPrompt,
    block: contextLines.join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Bridge MIDI generation
// ---------------------------------------------------------------------------

/**
 * JSON note-schema system prompt — mirrors the panels' `buildMidiSystemPrompt`
 * (the output schema is shared across all three MIDI panels; the drum panel's
 * flatten step happens AFTER parsing, so one system prompt serves all).
 */
export function buildBridgeSystemPrompt(validRoles: readonly string[] = LLM_PROMPT_ROLES): string {
  return `You are a MIDI composition AI. Given a musical context and text description, generate MIDI notes.

Respond with ONLY a JSON object in this format:
{
  "notes": [
    { "pitch": 60, "startBeat": 0, "durationBeats": 1, "velocity": 100 }
  ],
  "role": "bass"
}

Rules:
- pitch: MIDI note number 0-127
- startBeat: position in quarter-note beats from start of clip (0-based)
- durationBeats: duration in quarter-note beats
- velocity: 1-127
- Keep notes within the key and scale provided
- Match the style described in the prompt
- role: instrument role — MUST be one of: ${validRoles.join(', ')}`;
}

/** Parse the LLM JSON response and extract valid MIDI notes (panel-identical validation). */
export function parseBridgeNoteResponse(content: string): PluginMidiNote[] | null {
  try {
    let jsonStr = content.trim();
    const fenceMatch = jsonStr.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
    if (fenceMatch) {
      jsonStr = fenceMatch[1].trim();
    }
    const parsed: unknown = JSON.parse(jsonStr);
    if (typeof parsed !== 'object' || parsed === null || !('notes' in parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj.notes)) return null;

    const validNotes: PluginMidiNote[] = [];
    for (const raw of obj.notes) {
      if (typeof raw !== 'object' || raw === null) continue;
      const note = raw as Record<string, unknown>;
      const pitch = typeof note.pitch === 'number' ? note.pitch : NaN;
      const startBeat = typeof note.startBeat === 'number' ? note.startBeat : NaN;
      const durationBeats = typeof note.durationBeats === 'number' ? note.durationBeats : NaN;
      const velocity = typeof note.velocity === 'number' ? note.velocity : NaN;
      if (
        !isNaN(pitch) && pitch >= 0 && pitch <= 127 &&
        !isNaN(startBeat) && startBeat >= 0 &&
        !isNaN(durationBeats) && durationBeats > 0 &&
        !isNaN(velocity) && velocity >= 1 && velocity <= 127
      ) {
        validNotes.push({
          pitch: Math.round(pitch),
          startBeat,
          durationBeats,
          velocity: Math.round(velocity),
          channel: 0,
        });
      }
    }
    return validNotes;
  } catch {
    return null;
  }
}

/**
 * Family-faithful post-processing — replicates the PluginHost `postProcessMidi`
 * mapping onto `MidiProcessor.processClipSpec` (no host instance in main tools):
 *   - synth      → quantize + removeOverlaps (SynthGeneratorPanel semantics)
 *   - drum       → flatten pitch→60 FIRST (caller), then removeOverlaps only,
 *                  never quantize (DrumGeneratorPanel semantics)
 *   - instrument → neither (polyphonic; InstrumentGeneratorPanel semantics)
 */
export function postProcessBridgeNotes(notes: PluginMidiNote[], family: TransitionFamily): PluginMidiNote[] {
  if (family === 'loops') return notes;
  const options: ProcessingOptions = {
    quantize: family === 'synth',
    removeOverlaps: family !== 'instrument',
  };
  const internalNotes: Note[] = notes.map((n): Note => ({
    start_qn: n.startBeat,
    dur_qn: n.durationBeats,
    pitch: n.pitch,
    vel: n.velocity,
    chan: n.channel ?? 0,
  }));
  const spec: ServicesClipSpec = {
    meta: {
      role: 'lead' as const,
      key: 'C' as const,
      mode: 'major' as const,
      bars: 4,
      time_signature: 'from_project' as const,
      swing: 0,
    },
    constraints: {
      density: 3,
      allow_nondiatonic: false,
      quantize_grid: '1/16' as const,
      humanize: 10,
    },
    notes: internalNotes,
  };
  const processed = MidiProcessor.processClipSpec(spec, options);
  return processed.notes.map((n: Note): PluginMidiNote => ({
    pitch: n.pitch,
    startBeat: n.start_qn,
    durationBeats: n.dur_qn,
    velocity: n.vel,
    channel: n.chan ?? 0,
  }));
}

export interface BridgeMidiInput {
  family: Exclude<TransitionFamily, 'loops'>;
  role: string;
  bars: number;
  contextBlock: string;
  originName: string;
  targetName: string;
  originKey: string | null;
  targetKey: string | null;
  originNotes: PluginMidiNote[];
  targetNotes: PluginMidiNote[];
}

/**
 * Generate the bridge clip via MIDI INPAINTING — same prompt builder + output
 * schema + per-family post-processing as the panels. Throws on LLM
 * unavailability or an unusable response.
 */
export async function generateBridgeMidi(input: BridgeMidiInput): Promise<PluginMidiNote[]> {
  const llm = getLLMService();
  if (!llm.isAvailable()) {
    throw new Error('LLM service is not available — bridge generation requires login.');
  }
  const userPrompt =
    input.contextBlock +
    buildCrossfadeInpaintPrompt({
      role: input.role,
      bars: input.bars,
      originName: input.originName,
      targetName: input.targetName,
      originKey: input.originKey,
      targetKey: input.targetKey,
      originNotes: input.originNotes,
      targetNotes: input.targetNotes,
      percussive: input.family === 'drum',
    });
  const content = await llm.generate({ system: buildBridgeSystemPrompt(), user: userPrompt });
  const parsed = parseBridgeNoteResponse(content);
  if (!parsed || parsed.length === 0) {
    throw new Error('The bridge generator returned no notes.');
  }
  // Drum sampler is one-sample-per-track keyed at 60 — flatten so the sample
  // plays at native pitch (mirrors the drum panel), then family post-process.
  const flattened = input.family === 'drum' ? parsed.map((n) => ({ ...n, pitch: 60 })) : parsed;
  return postProcessBridgeNotes(flattened, input.family);
}

// ---------------------------------------------------------------------------
// Layer creation (MIDI families) — the import_track_from_scene recipe
// ---------------------------------------------------------------------------

export interface CreatedLayer {
  dbId: string;
  engineTrackId: string;
  name: string;
  soundLabel: string;
}

interface MidiLayerInput {
  db: Db;
  projectId: string;
  transition: { dbSceneId: string; engineSceneId: string; bars: number; bpm: number };
  source: TransitionPoolTrack;
  sourceSceneDbId: string;
  bridgeNotes: PluginMidiNote[];
  layerName: string;
  /** LIFO rollback registry — callee pushes engine/DB undo steps. */
  rollback: Array<() => Promise<void>>;
}

/**
 * Create ONE crossfade/fade layer by deep-copying the SOURCE track into the
 * transition scene (engine `track.copyToScene` carries the full plugin graph
 * incl. Surge state + sampler sounds), then re-clipping the bridge MIDI.
 * Layer volume is normalized to the panel default BEFORE any automation curve
 * is applied (double-attenuation guard — the copy inherits the source's
 * volume). Self-heals a stale source `engine_track_id` via
 * `matchEngineTrackByAppId`.
 */
export async function createMidiLayerFromSource(input: MidiLayerInput): Promise<CreatedLayer> {
  const { db, projectId, transition, source, rollback } = input;
  const engine = await getSharedEngine();

  const sourceRow = db
    .prepare("SELECT * FROM tracks WHERE id = ? AND project_id = ? AND binding_status != 'deleted'")
    .get(source.dbId, projectId) as DbRow | undefined;
  if (!sourceRow) {
    throw new Error(`Source track no longer exists: ${source.name} (${source.dbId})`);
  }

  // Resolve the source's LIVE engine id — stored ids go stale on reopen.
  let srcEngineId = typeof sourceRow.engine_track_id === 'string' ? sourceRow.engine_track_id : null;
  const heal = async (): Promise<string | null> => {
    const listResult = await engine.getTrackList();
    if (!listResult.ok || !listResult.data) return null;
    return matchEngineTrackByAppId(listResult.data, source.dbId);
  };
  if (!srcEngineId) srcEngineId = await heal();
  if (!srcEngineId) {
    throw new Error(`Source track '${source.name}' has no live engine track to copy.`);
  }

  const newDbId = uuidv4();
  let copyRes = await engine.copyTrackToScene(srcEngineId, transition.engineSceneId, newDbId);
  if ((!copyRes.ok || !copyRes.data?.trackId) && /not found/i.test(copyRes.error ?? '')) {
    const fresh = await heal();
    if (fresh && fresh !== srcEngineId) {
      srcEngineId = fresh;
      copyRes = await engine.copyTrackToScene(srcEngineId, transition.engineSceneId, newDbId);
    }
  }
  if (!copyRes.ok || !copyRes.data?.trackId) {
    throw new Error(`The audio engine could not copy '${source.name}': ${copyRes.error ?? 'copyTrackToScene failed'}`);
  }
  const newEngineTrackId = copyRes.data.trackId;
  rollback.push(async () => {
    try { await engine.deleteTrack(newEngineTrackId); } catch { /* best effort */ }
  });

  // Replace the copied MIDI with the bridge clip.
  try { await engine.clearMidiClips(newEngineTrackId); } catch { /* clip may not exist */ }
  if (input.bridgeNotes.length > 0) {
    const endTime = barsToSeconds(transition.bars, transition.bpm); // SECONDS
    const engineNotes = input.bridgeNotes.map((n) => ({
      pitch: n.pitch,
      startBeat: n.startBeat,
      durationBeats: n.durationBeats,
      velocity: n.velocity,
      channel: n.channel ?? 0,
    }));
    const clipRes = await engine.createMidiClip(newEngineTrackId, 0, endTime, transition.bpm, engineNotes);
    if (!clipRes.ok) {
      throw new Error(`Failed to write the bridge MIDI clip: ${clipRes.error ?? 'unknown'}`);
    }
  }

  // Normalize the layer's volume to the panel default BEFORE curves — the
  // engine copy inherits the SOURCE's volume; layering dB automation on an
  // already-attenuated copy would double-attenuate.
  try { await engine.setTrackVolume(newEngineTrackId, sliderToDb(0.75)); } catch { /* non-fatal */ }

  const uniqueName = uniqueDisplayName(db, 'tracks', input.layerName, transition.dbSceneId, projectId, 'alt');
  const now = new Date().toISOString();
  const dbNotes = input.bridgeNotes.map((n) => ({
    pitch: n.pitch,
    startTime: n.startBeat,
    duration: n.durationBeats,
    velocity: n.velocity,
    channel: n.channel ?? 0,
  }));
  const index = nextTrackIndex(db, 'tracks', transition.dbSceneId, projectId);
  db.transaction(() => {
    insertCopiedRow(db, 'tracks', sourceRow, {
      id: newDbId,
      imported_from_track_id: source.dbId,
      project_id: projectId,
      scene_id: transition.dbSceneId,
      transition_id: null,
      engine_track_id: newEngineTrackId,
      engine_item_id: null,
      parent_folder_guid: transition.engineSceneId,
      track_index: index,
      display_name: uniqueName,
      bars: transition.bars,
      midi_data: JSON.stringify(dbNotes),
      volume: 0.75,
      binding_status: 'bound',
      transition_layer_id: null,
      source_scene: null,
      error_message: null,
      error_at: null,
      plugin_id: source.pluginId,
      created_at: now,
      updated_at: now,
    });
    copyTrackSceneData(db, projectId, input.sourceSceneDbId, transition.dbSceneId, source.dbId, newDbId, now);
  })();
  rollback.push(async () => {
    try {
      db.prepare('DELETE FROM tracks WHERE id = ? AND project_id = ?').run(newDbId, projectId);
      deleteTrackTransitionData(db, projectId, transition.dbSceneId, newDbId);
    } catch { /* best effort */ }
  });

  try { await engine.setTrackName(newEngineTrackId, uniqueName); } catch { /* cosmetic */ }

  // The engine tree copy carried the FX chain and copyTrackSceneData carried
  // the externalFx blob under the NEW dbId — but the legacy engine's ValueTree copy
  // corrupts raw VST3 patches (the Diva/Serum lesson, apply-plugin-state.ts).
  // Replay the persisted raw states over the copied chain and re-capture.
  try {
    const { ensureTrackExternalFx } = await import('./track-external-fx-service');
    await ensureTrackExternalFx(newEngineTrackId);
  } catch (e) {
    console.warn(
      `[TransitionDesigner] external-FX raw-state replay failed for '${uniqueName}':`,
      e instanceof Error ? e.message : e
    );
  }

  // Caption label — same snapshot source the panels' copyPreset uses.
  const soundLabel = readTrackSound(db, source.dbId, projectId, source.pluginId)?.label ?? 'default';

  return { dbId: newDbId, engineTrackId: newEngineTrackId, name: uniqueName, soundLabel };
}

// ---------------------------------------------------------------------------
// Loop placement (loops family)
// ---------------------------------------------------------------------------

interface LoopLayerInput {
  db: Db;
  projectId: string;
  transition: { dbSceneId: string; bars: number; bpm: number };
  /** sample_tracks row id of the SOURCE loop (from/to scene). */
  sourceDbId: string;
  /** stutter/chopped/filter re-render the audio; delay adds an FX; fade = plain. */
  effect: 'fade' | 'stutter' | 'chopped' | 'delay' | 'filter' | 'tape-stop';
  /** filter effect only: which way the sweep travels (fade direction). */
  filterDirection?: 'in' | 'out';
  rollback: Array<() => Promise<void>>;
}

/**
 * Resolve a source loop → (optionally render stutter/chopped) → fit it to the
 * TRANSITION scene's bars/bpm → create a sample track in the transition scene.
 * Mirrors the loops panel's `placeLoop` / `handleCreateAudioTransition`.
 */
export async function placeLoopInTransition(input: LoopLayerInput): Promise<CreatedLayer> {
  const { getSampleLibraryService } = await import('./sample-library-service');
  const svc = getSampleLibraryService();

  const sourceTrack = svc.getSampleTrackById(input.sourceDbId);
  if (!sourceTrack || !sourceTrack.sampleId) {
    throw new Error('The source loop is no longer available.');
  }
  let sampleId = sourceTrack.sampleId;
  const sourceSample = svc.getSampleById(sampleId);
  const soundLabel = sourceSample?.filename ?? sourceTrack.displayName;

  // Stutter / chopped / filter re-render the loop's audio offline into a new
  // sample (out-of-process sas-audio-tool — deliberately no render lock).
  if (input.effect === 'stutter' || input.effect === 'chopped') {
    const { renderSampleEffectToLibrary } = await import('./sample-effect-render');
    const rendered = await renderSampleEffectToLibrary(sampleId, {
      effect: input.effect,
      bars: input.transition.bars,
      bpm: input.transition.bpm,
    });
    sampleId = rendered.id;
  } else if (input.effect === 'tape-stop') {
    // Varispeed ramp tied to the fade direction: an OUT-fade tape-STOPS over
    // the final bar; an IN-fade tape-STARTS across the first bar.
    const { renderSampleEffectToLibrary } = await import('./sample-effect-render');
    const rendered = await renderSampleEffectToLibrary(sampleId, {
      effect: 'tape-stop',
      bars: input.transition.bars,
      bpm: input.transition.bpm,
      tapeDirection: input.filterDirection === 'in' ? 'start' : 'stop',
      tapeSpanSeconds: (60 / input.transition.bpm) * 4, // one 4/4 bar
    });
    sampleId = rendered.id;
  } else if (input.effect === 'filter') {
    // Highpass sweep tied to the fade direction: an OUT-fade climbs 20 →
    // 2400 Hz (the loop drains out of the lows into the transition); an
    // IN-fade descends 2400 → 20 Hz (the loop fills back in). Log-frequency
    // interpolation, click-free (cmd_effects.cpp filter-sweep).
    const { renderSampleEffectToLibrary } = await import('./sample-effect-render');
    const sweepUp = input.filterDirection !== 'in';
    const rendered = await renderSampleEffectToLibrary(sampleId, {
      effect: 'filter',
      bars: input.transition.bars,
      bpm: input.transition.bpm,
      filterType: 'highpass',
      startHz: sweepUp ? 20 : 2400,
      endHz: sweepUp ? 2400 : 20,
    });
    sampleId = rendered.id;
  } else if (input.effect === 'delay') {
    // Delay-throw: bake a feedback echo with a rung-out tail (cmd_effects.cpp
    // echo). Replaces the old built-in delay preset path, which never
    // actually sounded — the delay plugin was never loaded on the fresh track.
    const { renderSampleEffectToLibrary } = await import('./sample-effect-render');
    const rendered = await renderSampleEffectToLibrary(sampleId, {
      effect: 'delay',
      bars: input.transition.bars,
      bpm: input.transition.bpm,
    });
    sampleId = rendered.id;
  }

  // Fit to the TRANSITION scene's loop (best-effort, like the panel).
  try {
    const toFit = svc.getSampleById(sampleId);
    if (toFit && [2, 4, 8, 16].includes(input.transition.bars)) {
      const { fitSampleToBars } = await import('./sample-bars-fit-service');
      const fit = await fitSampleToBars(toFit, input.transition.bpm, input.transition.bars as 2 | 4 | 8 | 16, {});
      if (fit.success && fit.sample) sampleId = fit.sample.id;
    }
  } catch { /* fit best-effort */ }

  const { createSampleTrackInScene } = await import('./sample-track-create');
  const created = await createSampleTrackInScene({
    projectId: input.projectId,
    sceneId: input.transition.dbSceneId,
    sampleId,
  });
  input.rollback.push(async () => {
    try {
      const engine = await getSharedEngine();
      await engine.deleteTrack(created.engineTrackId);
    } catch { /* best effort */ }
    try {
      svc.deleteSampleTrack(created.dbId);
      deleteTrackTransitionData(input.db, input.projectId, input.transition.dbSceneId, created.dbId);
    } catch { /* best effort */ }
  });

  return {
    dbId: created.dbId,
    engineTrackId: created.engineTrackId,
    name: created.displayName,
    soundLabel,
  };
}

// ---------------------------------------------------------------------------
// Curves + metas
// ---------------------------------------------------------------------------

/**
 * Set one layer's volume automation and READ the reply (S-468, L5 S0 R11). A refusal is a returned
 * {ok:false}, never a throw, so the old try/catch let a refused curve through and the meta was saved as
 * applied while the layer played at full volume. Throws on refusal: the workflows' rollback then removes
 * the layers, and no Crossfade/FadeMeta is written.
 */
async function setLayerVolumeCurve(
  engine: Awaited<ReturnType<typeof getSharedEngine>>,
  engineTrackId: string,
  points: Array<{ time: number; db: number }>,
  what: string,
): Promise<void> {
  const res = await engine.setTrackVolumeAutomation(engineTrackId, points);
  if (!res.ok) {
    console.warn(`[TransitionDesigner] ${what} volume automation refused on ${engineTrackId}: ${res.error ?? 'engine error'}`);
    throw new Error(`Could not apply the ${what} curve: ${res.error ?? 'the engine refused the volume automation'}`);
  }
}

/** Origin fades OUT, target fades IN — DIRECT engine RPC. Throws when the engine refuses a curve. */
export async function applyCrossfadeCurves(
  originEngineTrackId: string,
  targetEngineTrackId: string,
  bars: number,
  bpm: number,
  sliderPos: number,
): Promise<void> {
  const engine = await getSharedEngine();
  const curves = buildCrossfadeVolumeCurves(bars, bpm, sliderPos);
  await setLayerVolumeCurve(engine, originEngineTrackId, curves.origin, 'crossfade (origin)');
  await setLayerVolumeCurve(engine, targetEngineTrackId, curves.target, 'crossfade (target)');
}

/** One-sided fade curve — DIRECT engine RPC. Throws when the engine refuses the curve. */
export async function applyFadeCurve(
  engineTrackId: string,
  direction: FadeDirection,
  bars: number,
  bpm: number,
  sliderPos: number,
  gesture: FadeGesture,
): Promise<void> {
  const engine = await getSharedEngine();
  const points = buildFadeVolumeCurve(bars, bpm, direction, sliderPos, gesture);
  await setLayerVolumeCurve(engine, engineTrackId, points, 'fade');
}

/** Persist both members' CrossfadeMeta under the owning panel's plugin id. */
export function writeCrossfadeMetas(
  projectId: string,
  pluginId: string,
  transitionDbSceneId: string,
  origin: { layerDbId: string; meta: CrossfadeMeta },
  target: { layerDbId: string; meta: CrossfadeMeta },
): void {
  const pds = new PluginDataService(pluginId, projectId);
  pds.set('scene', transitionDbSceneId, `track:${origin.layerDbId}:crossfade`, origin.meta);
  pds.set('scene', transitionDbSceneId, `track:${target.layerDbId}:crossfade`, target.meta);
}

/** Persist a FadeMeta under the owning panel's plugin id. */
export function writeFadeMeta(
  projectId: string,
  pluginId: string,
  transitionDbSceneId: string,
  layerDbId: string,
  meta: FadeMeta,
): void {
  const pds = new PluginDataService(pluginId, projectId);
  pds.set('scene', transitionDbSceneId, `track:${layerDbId}:fade`, meta);
}

/**
 * Delete ALL of a layer track's scene-scoped plugin_data in the transition
 * scene (crossfade/fade meta + prompt + samplePath + soundHistory …), across
 * every plugin id. Leaving the meta keys behind would permanently exclude the
 * sources from the designer pool (`excludeSourceDbIds` derives from metas).
 */
export function deleteTrackTransitionData(
  db: Db,
  projectId: string,
  transitionDbSceneId: string,
  layerDbId: string,
): void {
  db.prepare(
    `DELETE FROM plugin_data
      WHERE scope = 'scene' AND scope_id = ? AND project_id = ? AND key LIKE ?`,
  ).run(transitionDbSceneId, projectId, `track:${layerDbId}:%`);
}

export interface CrossfadeWorkflowInput {
  db: Db;
  projectId: string;
  transition: TransitionSceneRow;
  origin: TransitionPoolTrack;
  target: TransitionPoolTrack;
  sliderPos: number;
  reportProgress?: (pct: number, message?: string) => void;
}

export interface CrossfadeWorkflowResult {
  groupId: string;
  family: TransitionFamily;
  sliderPos: number;
  originLayer: CreatedLayer;
  targetLayer: CreatedLayer;
  noteCount: number;
  transitionSceneId: string;
}

export interface FadeWorkflowInput {
  db: Db;
  projectId: string;
  transition: TransitionSceneRow;
  source: TransitionPoolTrack;
  direction: FadeDirection;
  /** 'auto' resolves via defaultFadeGesture(role); loops force 'volume'. */
  gesture: FadeGesture | 'auto';
  effect: 'fade' | 'stutter' | 'chopped' | 'delay' | 'filter' | 'tape-stop';
  sliderPos: number;
  reportProgress?: (pct: number, message?: string) => void;
}

export interface FadeWorkflowResult {
  family: TransitionFamily;
  direction: FadeDirection;
  gesture: FadeGesture;
  effect: 'fade' | 'stutter' | 'chopped' | 'delay' | 'filter' | 'tape-stop';
  sliderPos: number;
  layer: CreatedLayer;
  noteCount: number;
  transitionSceneId: string;
}

// ---------------------------------------------------------------------------
// Removal
// ---------------------------------------------------------------------------

export interface RemovalMember {
  dbId: string;
  table: 'tracks' | 'sample_tracks';
}

export interface RemovalResult {
  removedTrackDbIds: string[];
  freedSourceDbIds: string[];
}

/** Locate a member layer's table (project-scoped rows only). */
export function findMemberTable(db: Db, projectId: string, dbId: string): 'tracks' | 'sample_tracks' | null {
  const t = db.prepare('SELECT id FROM tracks WHERE id = ? AND project_id = ?').get(dbId, projectId);
  if (t) return 'tracks';
  const s = db.prepare('SELECT id FROM sample_tracks WHERE id = ? AND project_id = ?').get(dbId, projectId);
  if (s) return 'sample_tracks';
  return null;
}

/**
 * Delete crossfade/fade member tracks: engine track (self-healed id), the row
 * in its CORRECT table, and every `track:<dbId>:*` plugin_data key in the
 * transition scene. This is why `transition_remove` exists instead of
 * `dsl_track_delete` ×2 — loops layers live in `sample_tracks` (a tracks-only
 * delete would orphan them) and leftover meta keys would permanently exclude
 * the sources from the designer pool.
 */
export async function removeTransitionMembers(
  db: Db,
  projectId: string,
  transitionDbSceneId: string,
  members: RemovalMember[],
  freedSourceDbIds: string[],
): Promise<RemovalResult> {
  const engine = await getSharedEngine();
  const removed: string[] = [];

  for (const member of members) {
    const row = db
      .prepare(`SELECT id, engine_track_id, display_name FROM ${member.table} WHERE id = ? AND project_id = ?`)
      .get(member.dbId, projectId) as
      | { id: string; engine_track_id: string | null; display_name: string }
      | undefined;

    // Engine delete first (self-heal stale ids by sasTrackId), best-effort —
    // a dead engine track must not strand the DB/meta cleanup.
    let engineTrackId = row?.engine_track_id ?? null;
    try {
      if (!engineTrackId) {
        const list = await engine.getTrackList();
        engineTrackId = list.ok && list.data ? matchEngineTrackByAppId(list.data, member.dbId) : null;
      }
      if (engineTrackId) {
        let del = await engine.deleteTrack(engineTrackId);
        if (!del.ok && /not found/i.test(del.error ?? '')) {
          const list = await engine.getTrackList();
          const fresh = list.ok && list.data ? matchEngineTrackByAppId(list.data, member.dbId) : null;
          if (fresh && fresh !== engineTrackId) {
            engineTrackId = fresh;
            del = await engine.deleteTrack(engineTrackId);
          }
        }
        if (member.table === 'sample_tracks' && engineTrackId) {
          const { clearSingleSampleTrackIdMapping } = await import('../ipc');
          clearSingleSampleTrackIdMapping(engineTrackId);
        }
      }
    } catch (err) {
      console.warn(`[TransitionDesigner] engine delete failed for ${member.dbId}:`, err);
    }

    db.prepare(`DELETE FROM ${member.table} WHERE id = ? AND project_id = ?`).run(member.dbId, projectId);
    deleteTrackTransitionData(db, projectId, transitionDbSceneId, member.dbId);
    removed.push(member.dbId);
  }

  try {
    scheduleProjectSave(engine);
  } catch { /* save is best-effort */ }

  return { removedTrackDbIds: removed, freedSourceDbIds };
}
