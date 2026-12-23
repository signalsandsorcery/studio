/**
 * Ableton Export Service — produces an "Export to Ableton" bundle for a scene
 * (or a whole project) that the `sas-ableton-extension` materializes as a
 * Session-view scene in Ableton Live.
 *
 * The bundle is a folder of WAV stems + Standard MIDI Files + a `scene.json`
 * manifest (see `shared/types/ableton-export.types.ts` for the on-disk shape).
 * The same layout is used for a single scene and a whole project — a single
 * scene is just a manifest with one `scenes[]` entry.
 *
 * REUSE (per the approved plan — this service is mostly orchestration):
 *  - Audio:  per-track WAV render via `LayerRenderService.renderSceneLayers`
 *            (drums/instruments/synths + loops). Stems (audio_tracks) are
 *            already audio on disk, so their file is copied directly.
 *  - MIDI:   `engine.getTrackMidiNotes(engine_track_id)` → `encodeTrackToSMF`
 *            (the same path `exportTracksAsMidiBundle` and the `.sasproj`
 *            exporter use).
 *
 * The core (`exportSceneToAbletonBundle` / `exportProjectToAbletonBundle`)
 * takes injected `AbletonExportDeps` so it is unit-testable WITHOUT Electron or
 * a live engine. `createDefaultAbletonExportDeps()` wires the real engine via
 * dynamic imports and is only used by the IPC handler.
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import type Database from 'better-sqlite3';

import type { SampleTrackRow } from '../../shared/types/sample-library.types';
import type { CuePoints } from '../../shared/types/audio-cue-points.types';
import type { LayerStem } from '../../shared/types/transition-plan.types';
import type {
  AbletonBusRecipe,
  AbletonExportManifest,
  AbletonExportResult,
  AbletonLayer,
  AbletonMix,
  AbletonNote,
  AbletonSceneEntry,
  AbletonTrackEntry,
} from '../../shared/types/ableton-export.types';
import { PANEL_BUS_KEY, type PanelBusBlob } from './plugin-host-mixins/bus';
import { LOOPS_PLUGIN_ID } from './panel-bus-route';
import { DEFAULT_TIME_SIGNATURE } from '../../shared/utils/time-signature';
import {
  encodeTrackToSMF,
  sanitizeFilename,
  type MidiClipInput,
} from '../utils/midi-file-writer';
import { folderName } from '../../shared/path-name';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

// The record shapes below came from the retired music DB's type module (#591); only this file names them.
/**
 * Project table row
 */
export interface ProjectRow {
  id: string;
  name: string;
  engine_project_id: string | null; // Migration 033: renamed from reaper_guid
  project_path: string | null; // Migration 033: renamed from reaper_path
  tempo: number;
  time_signature_num: number;
  time_signature_den: number;
  binding_status: 'bound' | 'unbound' | 'deleted';
  active_scene_id: string | null; // Migration 005: Active scene
  target_scene_id: string | null; // Migration 016: Target scene for right deck
  last_sync_at: string | null;
  created_at: string;
  updated_at: string;
  // Migration 011: Strict binding (Migration 033: renamed)
  bound_engine_project_id: string | null;
  bound_project_path: string | null;
  binding_locked: number; // SQLite boolean (0 or 1)
  // Migration 067: File-bound document model (.sasproj Save / Save As / Open)
  document_path: string | null; // abs path of the .sasproj this project is bound to (NULL = never saved as a file)
  document_id: string | null; // stable identity carried in the manifest, preserved across save/open
}

/**
 * Loop section (Scene) table row
 * Migration 005: Activated for multi-scene support
 * Migration 024: Generation status tracking
 * Migration 030: Engine item ID for stable references
 * Migration 037: Genre field
 * Migration 038: Extraction audit columns
 * Migration 073: Transition-as-scene (scene_type + from/to references)
 */
export interface LoopSectionRow {
  id: string;
  project_id: string;
  name: string;
  display_name: string | null; // Migration 017: User-editable display name
  position: number;
  start_bar: number;
  length_bars: number;
  chord_progression_id: string | null;
  chord_progression: string | null; // Migration 007: embedded JSON progression (chord_progression_id is the legacy FK)
  color: string; // Migration 005: UI color
  engine_folder_id: string | null; // Migration 033: renamed from reaper_folder_guid
  collapsed: number; // Migration 005: Folder state (0 or 1)
  // Migration 024: Generation status tracking
  generation_status: 'success' | 'failed' | 'in_progress' | null;
  generation_error: string | null;
  generation_attempted_at: string | null;
  generation_completed_at: string | null;
  // Migration 030: Engine item ID for stable references
  engine_item_id: string | null; // The legacy engine's stable itemID
  // Migration 037: Genre field
  genre: string | null; // Genre extracted from contract prompt
  // Migration 038: Extraction audit columns
  extracted_key: string | null; // Raw LLM key response (e.g., "G major")
  extracted_progression: string | null; // Raw LLM progression response (e.g., "I7-IV7-V7-I7")
  extracted_bpm: string | null; // Raw LLM BPM response (e.g., "72")
  // Migration 043: Contract prompt
  contract_prompt: string | null; // Original user prompt text (e.g., "slow dark jazz")
  // Migration 073: Transition-as-scene
  scene_type: string; // 'scene' | 'transition' (NOT NULL, defaults to 'scene')
  transition_from_scene_id: string | null; // soft FK → loop_sections(id), transition source
  transition_to_scene_id: string | null; // soft FK → loop_sections(id), transition target
  // Migration 078: Per-scene time signature ("N/D", NOT NULL, defaults to '4/4')
  time_signature: string;
  created_at: string;
}

/**
 * Track table row
 */
export interface TrackRow {
  id: string;
  project_id: string;
  scene_id: string | null; // Migration 005: Scene membership
  transition_id: string | null; // Migration 013: Transition membership
  engine_track_id: string | null; // Migration 033: renamed from reaper_guid
  track_index: number | null; // Migration 033: renamed from reaper_index
  display_name: string;
  prompt: string | null;
  role: string | null;
  content_type: string | null;
  binding_status: 'bound' | 'orphaned' | 'deleted';
  generation_version: number | null;
  seed: number | null;
  midi_hash: string | null;
  bars: number | null;
  plugin_type: string | null;
  plugin_piid: number | null;
  plugin_params: string | null;
  rfxchain_path: string | null;
  color: string | null;
  // Track UI state — persisted as the user's explicit intent and re-applied to
  // the engine on load (same path as volume/pan). Migration 070 re-added
  // muted/soloed after 032 dropped them; the engine derives effective mute from
  // these, so what we persist is intent, not the solo-folded effective mute.
  volume: number | null;
  pan: number | null;
  // Optional: present (0/1) on every row post-Migration-070, but typed optional
  // so fixtures/rows built before the column existed still satisfy the type.
  muted?: number; // SQLite boolean (0 or 1) — Migration 070: user-mute intent
  soloed?: number; // SQLite boolean (0 or 1) — Migration 070: solo state
  locked: number; // SQLite boolean (0 or 1)
  preset_state: string | null; // JSON: saved Surge XT preset state for persistence
  // Migration 042: FX preset data
  fx_preset_data: string | null; // JSON: saved FX chain preset data
  // Migration 021: Error tracking
  error_message: string | null; // Error message if track generation/loading failed
  error_at: string | null; // Timestamp when error occurred
  // Migration 030: Engine item ID for stable references
  engine_item_id: string | null; // The legacy engine's stable itemID
  // Migration 041: Transition track metadata
  transition_layer_id: string | null;
  source_scene: string | null;
  // Migration 039: Plugin SDK ownership
  plugin_id: string | null;
  // Migration 050: Custom instrument plugin
  instrument_plugin_id: string | null; // Stable plugin ID (VST3 TUID or AU component ID)
  instrument_name: string | null; // Display name for UI (needed when plugin is missing)
  // Migration 052: Plugin runtime requirement — if 1, track needs the owning
  // plugin loaded to produce sound; host auto-mutes on project open when missing.
  plugin_requires_runtime: number; // SQLite boolean (0 or 1)
  // Migration 080: alt-track group membership. Opaque group UUID + rotation
  // order; both NULL = not grouped. Membership is scene-scoped (group =
  // alt_group_id + scene_id + project_id). Optional so fixtures/rows built
  // before the column existed still satisfy the type.
  alt_group_id?: string | null;
  alt_group_order?: number | null;
  created_at: string;
  updated_at: string;
}

/**
 * Audio track table row
 * Migration 009: Audio tracks for generated audio textures
 * Migration 030: Engine item ID for stable references
 * Migration 060: Per-clip offset + cue points (Lyria manual alignment)
 */
export interface AudioTrackRow {
  id: string;
  project_id: string;
  scene_id: string | null;
  transition_id: string | null; // Migration 013: Transition membership
  engine_track_id: string | null; // Migration 033: renamed from reaper_guid
  track_index: number | null; // Migration 033: renamed from reaper_index
  display_name: string;
  description: string | null;
  binding_status: 'bound' | 'orphaned' | 'deleted';
  parent_folder_guid: string | null;
  raw_file_path: string | null;
  processed_file_path: string | null;
  file_name: string | null;
  color: string | null;
  volume: number | null; // Kept for content hash calculation
  // Migration 070: user-mute intent + solo state (optional; see TrackRow note).
  muted?: number; // SQLite boolean (0 or 1)
  soloed?: number; // SQLite boolean (0 or 1)
  // Migration 021: Error tracking
  error_message: string | null; // Error message if track generation/loading failed
  error_at: string | null; // Timestamp when error occurred
  // Migration 030: Engine item ID for stable references
  engine_item_id: string | null; // The legacy engine's stable itemID
  // Migration 052: Plugin runtime requirement flag (see TrackRow.plugin_requires_runtime)
  plugin_requires_runtime: number; // SQLite boolean (0 or 1)
  // Migration 060: Manual alignment for Lyria-generated audio
  offset_samples: number; // Signed sample offset; positive = later in timeline
  cue_points_json: string | null; // CuePoints sidecar (see audio-cue-points.types.ts)
  created_at: string;
  updated_at: string;
}

/** Ableton-side sample rate — friendly default for most Live projects. */
const EXPORT_SAMPLE_RATE = 44100;

/**
 * `tracks.plugin_id` → Ableton layer. Only the MIDI-bearing generator
 * plugins live in the `tracks` table; loops live in `sample_tracks` and stems
 * in `audio_tracks` (mapped without this table). Mirrors
 * `PLUGIN_ID_TO_PROVENANCE` in instrument-classification.ts but keeps
 * the harmonic panels distinct (provenance collapses them to 'harmonic').
 * Keep it in sync with the generator panels that create `tracks` rows.
 */
const PLUGIN_ID_TO_ABLETON_LAYER: Readonly<Record<string, AbletonLayer>> = {
  '@signalsandsorcery/drum-generator': 'drums',
  '@signalsandsorcery/instrument-generator': 'instruments',
  '@signalsandsorcery/synth-generator': 'synths',
  '@signalsandsorcery/bass-generator': 'bass',
  '@signalsandsorcery/ensemble-generator': 'ensemble',
  '@signalsandsorcery/arp-generator': 'arps',
  '@signalsandsorcery/pad-generator': 'pads',
};

/**
 * Panels whose mix-bus recipe is exported (readBusRecipesFromDb iterates
 * this map): every `tracks`-row generator above, plus the loops panel (S-027),
 * whose bus sums the scene's `sample_tracks` loops. Kept separate so the
 * loops entry never types a `tracks` row as a loop.
 */
const BUS_RECIPE_PLUGIN_LAYERS: Readonly<Record<string, AbletonLayer>> = {
  ...PLUGIN_ID_TO_ABLETON_LAYER,
  [LOOPS_PLUGIN_ID]: 'loops',
};

/**
 * Injected dependencies — keeps Electron/engine wiring out of the testable
 * core. Tests pass an in-memory DB plus fakes for render + MIDI read.
 */
export interface AbletonExportDeps {
  db: Database.Database;
  /** App version string for the manifest `generator` field. */
  appVersion: string;
  /**
   * Optional progress sink. Called with a stage + human-readable detail (e.g.
   * `'rendering'`, `'track 3/8'`). The IPC handler wires this to the render
   * lock's `reportProgress` so the UI's existing render-progress channel shows it.
   */
  onProgress?: (stage: string, detail?: string) => void;
  /**
   * Render every renderable track in a scene to its own WAV stem, returning a
   * LayerStem per track (keyed by `trackId` = the DB row id of a `tracks` or
   * `sample_tracks` row). Default impl is `LayerRenderService.renderSceneLayers`.
   * `onTrack` is invoked once per track as rendering proceeds.
   */
  renderSceneAudio: (
    projectId: string,
    sceneId: string,
    params: { bpm: number; bars: number; sampleRate: number; timeSignature: string },
    onTrack?: (done: number, total: number, name: string) => void
  ) => Promise<LayerStem[]>;
  /**
   * Read a track's MIDI clips by ENGINE track id. Returns null (or empty) when
   * the track has no MIDI. Default impl wraps `engine.getTrackMidiNotes`.
   */
  readMidiNotes: (engineTrackId: string) => Promise<MidiClipInput[] | null>;
  /**
   * Read a track's mixer state (volume 0-1, pan -1..1) by ENGINE track id.
   * READ-ONLY — must never mutate the project. Returns null when unavailable
   * (unbound track / engine miss). Default impl wraps `engine.getTrackInfo`.
   */
  readMix: (engineTrackId: string) => Promise<AbletonMix | null>;
  /**
   * Read the scene's panel mix-bus RECIPES (docs/panel-bus.md §12) — one per
   * panel that engaged a bus. READ-ONLY, like `readMix`. Optional for
   * backwards compat; the default impl reads the `panelBus` plugin_data
   * blobs (`readBusRecipesFromDb`). Stems are rendered dry of the bus
   * regardless — the recipe is metadata (`bakedIntoStems: false`).
   */
  readBusRecipe?: (projectId: string, sceneId: string) => Promise<AbletonBusRecipe[]>;
}

interface PendingTrack {
  name: string;
  layer: AbletonLayer;
  role: string | null;
  /** Absolute path to the source WAV to copy, or null if none. */
  audioSrc: string | null;
  /** MIDI clips to encode, or null when there are none. */
  midiClips: MidiClipInput[] | null;
  /** Per-track mixer state (pan + volume), or null if unbound/unreadable. */
  mix: AbletonMix | null;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Export a single scene as an Ableton bundle into `outputDir`. */
export async function exportSceneToAbletonBundle(
  deps: AbletonExportDeps,
  args: { projectId: string; sceneId: string; outputDir: string }
): Promise<AbletonExportResult> {
  const warnings: string[] = [];
  try {
    const project = getProject(deps.db, args.projectId);
    if (!project) return { success: false, warnings, error: `Project not found: ${args.projectId}` };
    const scene = getScene(deps.db, args.projectId, args.sceneId);
    if (!scene) return { success: false, warnings, error: `Scene not found: ${args.sceneId}` };

    await freshDir(args.outputDir);
    const sceneEntry = await buildOneScene(deps, project, scene, args.outputDir, warnings);
    await writeManifest(args.outputDir, makeManifest(project, [sceneEntry], deps.appVersion));

    return {
      success: true,
      outputDir: args.outputDir,
      sceneCount: 1,
      trackCount: sceneEntry.tracks.length,
      warnings,
    };
  } catch (err: unknown) {
    return { success: false, warnings, error: errMsg(err) };
  }
}

/** Export every scene of a project as one Ableton bundle (one row per scene). */
export async function exportProjectToAbletonBundle(
  deps: AbletonExportDeps,
  args: { projectId: string; outputDir: string }
): Promise<AbletonExportResult> {
  const warnings: string[] = [];
  try {
    const project = getProject(deps.db, args.projectId);
    if (!project) return { success: false, warnings, error: `Project not found: ${args.projectId}` };

    const scenes = deps.db
      .prepare('SELECT * FROM loop_sections WHERE project_id = ? ORDER BY position ASC')
      .all(args.projectId) as LoopSectionRow[];
    if (scenes.length === 0) {
      return { success: false, warnings, error: 'Project has no scenes to export' };
    }

    await freshDir(args.outputDir);
    const sceneEntries: AbletonSceneEntry[] = [];
    let trackCount = 0;

    let sceneIdx = 0;
    for (const scene of scenes) {
      sceneIdx += 1;
      deps.onProgress?.('rendering', `scene ${sceneIdx}/${scenes.length}`);
      // One bad scene shouldn't sink the whole project export.
      try {
        const entry = await buildOneScene(deps, project, scene, args.outputDir, warnings);
        sceneEntries.push(entry);
        trackCount += entry.tracks.length;
      } catch (err: unknown) {
        warnings.push(`Scene "${sceneLabel(scene)}" failed to export: ${errMsg(err)}`);
      }
    }

    if (sceneEntries.length === 0) {
      return { success: false, warnings, error: 'No scenes could be exported' };
    }

    await writeManifest(args.outputDir, makeManifest(project, sceneEntries, deps.appVersion));
    return {
      success: true,
      outputDir: args.outputDir,
      sceneCount: sceneEntries.length,
      trackCount,
      warnings,
    };
  } catch (err: unknown) {
    return { success: false, warnings, error: errMsg(err) };
  }
}

// ---------------------------------------------------------------------------
// Per-scene assembly
// ---------------------------------------------------------------------------

async function buildOneScene(
  deps: AbletonExportDeps,
  project: ProjectRow,
  scene: LoopSectionRow,
  outputDir: string,
  warnings: string[]
): Promise<AbletonSceneEntry> {
  const db = deps.db;
  const sceneName = sceneLabel(scene);
  const bars = scene.length_bars > 0 ? scene.length_bars : 4;
  // S&S tempo is project-GLOBAL and OVERRIDES the per-scene `extracted_bpm` (a
  // stored MIR value that is NOT the playback tempo). The global must drive BOTH
  // the render (so stems come out at the tempo S&S actually plays) AND the
  // scene/MIDI labels. Mirrors makeManifest's manifest-level tempo. Falls back to
  // the per-scene value only if the project has no global tempo.
  const bpm = project.tempo && project.tempo > 0 ? project.tempo : (parseBpm(scene.extracted_bpm) ?? 120);
  // Meter is per-SCENE (loop_sections.time_signature is authoritative; Migration
  // 078 guarantees a canonical "N/D"). Drives the render length, the .mid FF 58
  // meta, and the manifest entry. The project-level `timeSig` pair below is kept
  // as-is for the extension's Set-level meter.
  const timeSignature = scene.time_signature || DEFAULT_TIME_SIGNATURE;

  // 1. Enumerate the scene's tracks across the three source tables. Exclude
  //    soft-deleted rows; scene_id filter drops transition-only rows.
  const midiTracks = db
    .prepare(
      "SELECT * FROM tracks WHERE project_id = ? AND scene_id = ? AND binding_status != 'deleted' ORDER BY track_index ASC, created_at ASC"
    )
    .all(project.id, scene.id) as TrackRow[];
  const loopTracks = db
    .prepare(
      "SELECT * FROM sample_tracks WHERE project_id = ? AND scene_id = ? AND binding_status != 'deleted' ORDER BY created_at ASC"
    )
    .all(project.id, scene.id) as SampleTrackRow[];
  const stemTracks = db
    .prepare(
      "SELECT * FROM audio_tracks WHERE project_id = ? AND scene_id = ? AND binding_status != 'deleted' ORDER BY track_index ASC, created_at ASC"
    )
    .all(project.id, scene.id) as AudioTrackRow[];

  // 2. Render per-track audio for the MIDI layers + loops (reuses the engine's
  //    per-track stem render). Keyed by DB track id.
  const stems = await deps.renderSceneAudio(
    project.id,
    scene.id,
    { bpm, bars, sampleRate: EXPORT_SAMPLE_RATE, timeSignature },
    (done, total) => deps.onProgress?.('rendering', `track ${done}/${total}`)
  );
  const audioByTrackId = new Map(stems.map((s) => [s.trackId, s.filePath]));

  // 3. Build pending tracks (drums/instruments/synths → audio + MIDI; loops →
  //    audio; stems → copy of the existing processed/raw file).
  const pending: PendingTrack[] = [];

  for (const t of midiTracks) {
    const layer = PLUGIN_ID_TO_ABLETON_LAYER[t.plugin_id ?? ''] ?? 'synths';
    const audioSrc = audioByTrackId.get(t.id) ?? null;
    if (!audioSrc) {
      warnings.push(`Scene "${sceneName}": "${t.display_name}" has no rendered audio (unbound or skipped); audio omitted.`);
    }

    let midiClips: MidiClipInput[] | null = null;
    if (t.engine_track_id) {
      const clips = await deps.readMidiNotes(t.engine_track_id);
      const nonEmpty = (clips ?? []).filter((c) => c.notes.length > 0);
      midiClips = nonEmpty.length > 0 ? nonEmpty : null;
    }
    if (!midiClips) {
      warnings.push(`Scene "${sceneName}": "${t.display_name}" has no MIDI notes; MIDI omitted.`);
    }

    const mix = t.engine_track_id ? await deps.readMix(t.engine_track_id) : null;
    pending.push({ name: t.display_name, layer, role: t.role, audioSrc, midiClips, mix });
  }

  for (const st of loopTracks) {
    const audioSrc = audioByTrackId.get(st.id) ?? null;
    if (!audioSrc) {
      warnings.push(`Scene "${sceneName}": loop "${st.display_name}" has no rendered audio (unbound); skipped.`);
    }
    const mix = st.engine_track_id ? await deps.readMix(st.engine_track_id) : null;
    pending.push({ name: st.display_name, layer: 'loops', role: null, audioSrc, midiClips: null, mix });
  }

  for (const at of stemTracks) {
    const audioSrc = at.processed_file_path || at.raw_file_path || null;
    const name = at.display_name?.trim() || stripExt(at.file_name) || 'Stem';
    if (!audioSrc) {
      warnings.push(`Scene "${sceneName}": stem "${name}" has no audio file on disk; skipped.`);
    }
    const mix = at.engine_track_id ? await deps.readMix(at.engine_track_id) : null;
    pending.push({ name, layer: 'stems', role: null, audioSrc, midiClips: null, mix });
  }

  // 4. Write files + build manifest entries. Collision-free base names cover
  //    both the WAV and MID for a track.
  const sceneFolder = folderName(`${String(scene.position + 1).padStart(2, '0')}-${sanitizeFilename(sceneName)}`);
  const bases = assignUniqueBases(pending.map((p) => p.name));
  const entries: AbletonTrackEntry[] = [];

  for (let i = 0; i < pending.length; i++) {
    const p = pending[i];
    const base = bases[i];
    const entry: AbletonTrackEntry = { name: p.name, layer: p.layer, role: p.role };
    if (p.mix) entry.mix = p.mix;

    if (p.audioSrc) {
      const rel = path.posix.join(sceneFolder, 'audio', `${base}.wav`);
      const abs = path.join(outputDir, sceneFolder, 'audio', `${base}.wav`);
      try {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.copyFile(p.audioSrc, abs);
        entry.audio = rel;
      } catch (err: unknown) {
        warnings.push(`Scene "${sceneName}": failed to copy audio for "${p.name}": ${errMsg(err)}`);
      }
    }

    if (p.midiClips) {
      const rel = path.posix.join(sceneFolder, 'midi', `${base}.mid`);
      const abs = path.join(outputDir, sceneFolder, 'midi', `${base}.mid`);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      const bytes = encodeTrackToSMF({ trackName: p.name, clips: p.midiClips, bpm, timeSignature });
      await fs.writeFile(abs, Buffer.from(bytes));
      entry.midi = rel;
      entry.notes = flattenNotes(p.midiClips);
    }

    // Skip tracks that produced nothing (unbound + no MIDI).
    if (entry.audio || entry.midi) entries.push(entry);
  }

  // Panel mix-bus recipes (read-only metadata; stems above are already dry
  // of any bus chain by the engine's render contract).
  let busRecipes: AbletonBusRecipe[] = [];
  if (deps.readBusRecipe) {
    try {
      busRecipes = await deps.readBusRecipe(project.id, scene.id);
    } catch (err: unknown) {
      warnings.push(`Scene "${sceneName}": failed to read panel-bus recipes: ${errMsg(err)}`);
    }
  }

  return {
    name: sceneName,
    bars,
    tempoBpm: bpm,
    timeSig: [project.time_signature_num || 4, project.time_signature_den || 4],
    timeSignature,
    key: scene.extracted_key?.trim() || null,
    tracks: entries,
    ...(busRecipes.length > 0 ? { bus: busRecipes } : {}),
  };
}

/**
 * Pure reader for the default `readBusRecipe` dep: one recipe per generator
 * panel whose scene-scoped `panelBus` blob says engaged. Exported so tests
 * seed `plugin_data` and assert the mapping without Electron.
 */
export function readBusRecipesFromDb(
  db: Database.Database,
  projectId: string,
  sceneId: string
): AbletonBusRecipe[] {
  const recipes: AbletonBusRecipe[] = [];
  for (const [pluginId, layer] of Object.entries(BUS_RECIPE_PLUGIN_LAYERS)) {
    const row = db
      .prepare(
        `SELECT value FROM plugin_data
          WHERE plugin_id = ? AND project_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`
      )
      .get(pluginId, projectId, sceneId, PANEL_BUS_KEY) as { value: string } | undefined;
    if (!row) continue;

    let blob: PanelBusBlob | null = null;
    try {
      blob = JSON.parse(row.value) as PanelBusBlob;
    } catch {
      continue; // malformed blob — skip rather than fail the export
    }
    if (!blob || blob.engaged !== true) continue;

    recipes.push({
      layer,
      volume: blob.volume,
      muted: blob.muted,
      soloed: blob.soloed,
      fx: blob.fx.map((f) => ({
        name: f.name,
        pluginId: f.pluginId,
        enabled: f.enabled,
        ...(f.rawState ? { state: f.rawState } : {}),
      })),
      bakedIntoStems: false,
    });
  }
  return recipes;
}

// ---------------------------------------------------------------------------
// Default (production) deps: their project and scene rows were the retired music DB's, so they refuse.
// ---------------------------------------------------------------------------

export async function createDefaultAbletonExportDeps(): Promise<AbletonExportDeps> {
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('ableton-export-service: the music DB rows');
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getProject(db: Database.Database, projectId: string): ProjectRow | null {
  return (db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as ProjectRow | undefined) ?? null;
}

function getScene(db: Database.Database, projectId: string, sceneId: string): LoopSectionRow | null {
  return (
    (db
      .prepare('SELECT * FROM loop_sections WHERE id = ? AND project_id = ?')
      .get(sceneId, projectId) as LoopSectionRow | undefined) ?? null
  );
}

function makeManifest(
  project: ProjectRow,
  scenes: AbletonSceneEntry[],
  appVersion: string
): AbletonExportManifest {
  return {
    schemaVersion: 1,
    generator: `${APP_DISPLAY_NAME} ${appVersion}`,
    exportedAt: new Date().toISOString(),
    project: project.name,
    tempoBpm: project.tempo > 0 ? project.tempo : scenes[0]?.tempoBpm ?? 120,
    scenes,
  };
}

async function writeManifest(outputDir: string, manifest: AbletonExportManifest): Promise<void> {
  await fs.writeFile(path.join(outputDir, 'scene.json'), JSON.stringify(manifest, null, 2), 'utf8');
}

/**
 * Recreate an empty bundle dir. Re-exporting the same scene reuses the same
 * deterministic folder, so we wipe it first — otherwise WAV/MIDI files for tracks
 * that were since renamed or removed would linger as orphans next to the fresh
 * scene.json. (The extension only imports what scene.json lists, so orphans were
 * harmless, just cruft — this keeps the handoff folder clean.)
 */
async function freshDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
}

/** Sanitized, collision-free base names (no extension); `_2`, `_3`, … on clash. */
function assignUniqueBases(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((raw) => {
    const base = sanitizeFilename(raw);
    let candidate = base;
    let n = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = `${base}_${n}`;
      n++;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

/**
 * Flatten engine MIDI clips into clip-relative notes for the manifest. Notes are
 * normalized so the earliest clip starts at beat 0 (Session clips start at 0),
 * while preserving the relative offset between multiple clips on one track.
 */
function flattenNotes(clips: MidiClipInput[]): AbletonNote[] {
  if (clips.length === 0) return [];
  const minStart = Math.min(...clips.map((c) => c.startTime));
  const out: AbletonNote[] = [];
  for (const c of clips) {
    const clipOffset = c.startTime - minStart;
    for (const n of c.notes) {
      out.push({
        pitch: n.pitch,
        startBeat: Math.max(0, clipOffset + n.startBeat),
        durationBeats: n.durationBeats,
        velocity: n.velocity,
      });
    }
  }
  return out;
}

function parseBpm(raw: string | null): number | null {
  if (!raw) return null;
  const n = parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function sceneLabel(scene: LoopSectionRow): string {
  return scene.display_name?.trim() || scene.name;
}

function stripExt(name: string | null): string | null {
  if (!name) return null;
  return name.replace(/\.[^.]+$/, '');
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ─────────────────────────────────────────────────────────────────────────────
// Locked-export glue (Phase 4.4) — shared by the `ableton:*` IPC handlers and
// the `ableton_export_*` agent tools so both surfaces run the IDENTICAL flow:
// stable sandbox handoff dir + stop-the-world render lock + progress wiring.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The sas-ableton-extension reads bundles from its sandboxed STORAGE directory
 * (`…/Ableton/Extensions Data/<author-slug>.<name>`) — extensions may not read
 * ~/Music etc. Must equal the extension's `environment.storageDirectory`,
 * which Live derives from its per-user app-data root on each OS:
 * macOS `~/Library/Application Support/Ableton`, Windows `%APPDATA%\Ableton`.
 * (Windows location awaits one-time confirmation on the release box — the
 * previous hardcoded ~/Library path silently exported into a directory Live
 * never reads there.)
 */
export function getAbletonExtensionsDataRoot(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  // Join with the TARGET platform's separator so simulating one OS from the
  // other (the win32-sim tests, and mac-sim on a Windows box) yields the
  // exact shape Live uses there.
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32') {
    const appData = env.APPDATA || p.join(homeDir, 'AppData', 'Roaming');
    return p.join(appData, 'Ableton', 'Extensions Data');
  }
  return p.join(homeDir, 'Library', 'Application Support', 'Ableton', 'Extensions Data');
}

export const ABLETON_EXPORT_ROOT = path.join(
  getAbletonExtensionsDataRoot(),
  'signals--sorcery.sas-ableton-extension',
);

/** A whole-project export of many ~45s renders can run minutes; the lock's
 *  5-minute default is too short. */
const EXPORT_LOCK_TIMEOUT_MS = 30 * 60 * 1000;

/** Bundle folder inside the extension's handoff dir (created if needed). */
export async function abletonBundlePath(name: string): Promise<string> {
  try {
    await fs.mkdir(ABLETON_EXPORT_ROOT, { recursive: true });
  } catch {
    /* non-fatal — the export surfaces a write error later if this failed */
  }
  return path.join(ABLETON_EXPORT_ROOT, sanitizeFilename(`${name} (Ableton)`));
}

/**
 * Run an export under the render lock (stop-the-world). The per-track offline
 * renders block the engine's single RPC socket for many seconds; without the
 * lock the health-check watchdog can't ping and SIGKILLs the engine
 * mid-export. The lock's `reportProgress` doubles as the UI progress channel
 * (`transition:render-lock-event`, kind 'ableton-export').
 */
export async function runLockedAbletonExport(
  run: (deps: AbletonExportDeps) => Promise<AbletonExportResult>,
): Promise<AbletonExportResult> {
  const { getTransitionRenderLock, ConcurrentTransitionRenderError } = await import(
    './transition-render-lock'
  );
  try {
    return await getTransitionRenderLock().withLock(
      async (ctx) => {
        const deps = await createDefaultAbletonExportDeps();
        deps.onProgress = (stage, detail) => ctx.reportProgress(stage, detail);
        return run(deps);
      },
      { kind: 'ableton-export', timeoutMs: EXPORT_LOCK_TIMEOUT_MS },
    );
  } catch (err: unknown) {
    if (err instanceof ConcurrentTransitionRenderError) {
      return {
        success: false,
        warnings: [],
        error: 'A render is already in progress — try again in a moment.',
      };
    }
    throw err;
  }
}
