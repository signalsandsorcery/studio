/**
 * MIDI Generation DSL Tools
 *
 * Exposes MIDI generation capabilities through DSL tools.
 * Integrates with the MIDI generation service for AI-powered clip creation.
 *
 * Migrated from src/mcp-server/dsl/tools/generation-midi-tools.ts
 * Rewritten to use EngineClient instead of callLua/midi-bridge.
 */

import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import {
  barsToQn,
  barsToSeconds,
  DEFAULT_TIME_SIGNATURE,
  tryParseTimeSignature,
} from '../../shared/utils/time-signature';
import { refusalOf } from '../services/ai-refusal';
import { startAsyncJob } from '../services/async-job-helper';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import type {
  ClipSpec,
  Role,
  Key,
  Mode,
  GenerationRequest,
  GenerationResult,
  Note
} from '../../shared/types/midi-types';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { isEngineSaveSuppressed } from '../services/engine-save-guard';
import { getPluginIndexSafe } from '../../audio-engine/plugin-utils';
import {
  CHAIN_UNREADABLE,
  ChainUnreadableError,
  chainUnreadableMessage,
  chainUnreadableRemediation,
  lookupNamedPluginSlot,
} from '../services/instrument-slot-read';
import { requireActiveScene, findTrackBySelector } from './lib/prerequisites';
import { mkRemediation } from '../services/next-steps-engine';
import type { PluginGenerationContext } from '../../shared/types/plugin-sdk.types';
import { midiQuality } from '../services/midi-quality-signals';
import type { InstrumentType } from '../../music-engine/constants/instrument-classification';
import { validateAndRepairClipSpec, extractClipSpecFromResponse } from './midi-validation';
import { getLLMService } from '../services/llm-service';
import { midiGenerationTracker } from '../tracking/midi-generation-tracker';

/**
 * Fire anonymous generation analytics without pulling `electron-store` (a
 * transitive dep of analytics.ts) into this module's load graph — a top-level
 * import breaks the many tool/registry test suites that don't mock it, since
 * `atomically` fails to initialise under jsdom at import time. Lazy-require +
 * swallow; telemetry must never affect generation.
 */
function fireAnalytics(call: (a: typeof import('../services/analytics')) => void): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    call(require('../services/analytics') as typeof import('../services/analytics'));
  } catch {
    // best-effort
  }
}
import { enginePresetService } from '../../music-engine/services/engine-preset-service';
import { buildPresetCategory } from '../../music-engine/services/note-range-analyzer';
import { DESCRIBE_AGAIN, NO_NOTES_LEFT, noNotes } from './lib/no-notes';
import { MidiProcessor } from '../../services/midi/post-processing/midi-processor';
import type { ClipSpec as ServiceClipSpec } from '../../services/midi/schemas/clip-spec.schema';
import type { ProcessingOptions } from '../../services/midi/post-processing/midi-processor';

/** Categories that must never be presented to the LLM */
const EXCLUDED_PRESET_CATEGORIES = new Set<string>();

// Generation context types
export interface ChordSegment {
  chord: string;
  chordRangeQn: [number, number];
  notes: Note[];
}

export interface ConcurrentTrackInfo {
  trackId: string;
  role: string;
  presetCategory: string | null;
  notesByChord: ChordSegment[];
  /** Track display name — prompt context only, never an identifier. */
  name?: string;
  /** Stable DB row id (`tracks.id`). */
  dbId?: string;
  /** True when this track is pinned REFERENCE material (see referenceTracks). */
  pinned?: boolean;
}

export interface GenerationContext {
  concurrentTracks: ConcurrentTrackInfo[];
  chordProgression: {
    key: { tonic: string; mode: string };
    chordsWithTiming: Array<{
      symbol: string;
      startQn: number;
      endQn: number;
    }>;
    genre?: string | null;
  };
  /**
   * The scene's meter "N/D" (Migration 078), from SceneMusicalCore. Absent
   * on caller-supplied contexts that predate the field → treated as 4/4.
   */
  timeSignature?: string;
  /**
   * Rendered BAND GROOVE block (groove-digest.ts): the scene's shared
   * accents/rests, derived fresh from sibling MIDI. Bias-only prompt
   * context; absent when the scene has fewer than two sounding siblings or
   * SAS_GROOVE_DIGEST=0.
   */
  grooveDigest?: string;
}

// Deduplication cache for MIDI generation requests
const activeGenerations = new Map<string, {
  startTime: number;
  promise: Promise<OperationResult>;
}>();
const GENERATION_DEDUP_WINDOW = 5000;

/**
 * Test-only helper: clear the dedup cache so each test starts cold.
 * NOT for production use — exported solely for jest beforeEach.
 */
export function _resetActiveGenerationsForTests(): void {
  activeGenerations.clear();
}

/**
 * Select preset category using LLM based on description
 */
export async function selectPresetCategoryWithLLM(
  description: string | undefined,
  role: string | undefined,
  context?: string
): Promise<string> {
  const llmService = getLLMService();
  midiGenerationTracker.setLLMAvailable(llmService.isAvailable());

  if (!llmService.isAvailable()) {
    throw new Error('[Preset Selection] LLM service not available');
  }

  try {
    const rawCategories = await enginePresetService.getCategories();

    if (rawCategories.length === 0) {
      throw new Error('[Preset Selection] No preset categories available');
    }

    // Strip -Hi/-Low register suffixes so the LLM only sees base instrument types.
    // The register suffix is appended later by buildPresetCategory() based on MIDI note analysis.
    const availableCategories = [
      ...new Set(
        rawCategories.map((cat: string) =>
          cat.replace(/-(Hi|Low)$/i, '')
        )
      )
    ]
      .filter((cat: string) => !EXCLUDED_PRESET_CATEGORIES.has(cat))
      .sort();

    const descriptions: Record<string, string> = {
      'Atmospheres': 'for atmospheric, ambient, cinematic sounds',
      'Basses': 'for bass lines, low frequencies, sub bass',
      'Bells': 'for bell-like sounds, chimes, metallic tones',
      'Brass': 'for brass instruments, horns, trumpets',
      'Drones': 'for sustained, continuous tones',
      'FX': 'for special effects, sweeps, risers, impacts',
      'Guitars': 'for guitar-like sounds, plucks',
      'Keys': 'for electric piano, rhodes, clavinet (not acoustic pianos, not organs)',
      'Mallets': 'for marimba, vibraphone, xylophone sounds',
      'Organs': 'for organ sounds, hammond, church organ',
      'Pads': 'for warm, lush, atmospheric background sounds',
      'Percussion': 'for percussive, rhythmic sounds (not full drum kits)',
      'Pianos': 'for acoustic piano, grand piano, upright piano sounds',
      'Plucks': 'for plucked strings, sharp attacks, pizzicato',
      'Rhythms': 'for rhythmic patterns and grooves',
      'Soundscapes': 'for textural, environmental sounds',
      'Strings': 'for orchestral strings, violin, cello',
      'Synths': 'for general synthesizer sounds',
      'Vocals': 'for vocal sounds, choirs, voice synthesis',
      'Winds': 'for woodwind instruments, flutes, clarinet, saxophone',
      'Kicks': 'for kick drum patterns, bass drum rhythms',
      'Snares': 'for snare drum patterns, backbeats',
      'Hats': 'for hi-hat patterns, closed hats, open hats',
      '808s': 'for 808 kick drums, TR-808 kicks, boomy 808 hits',
      // Note: Claps, Rides, Crashes removed — no preset files exist for these
    };

    const categoryDescriptions = availableCategories.map((cat: string) => {
      const desc = descriptions[cat] || 'for various sounds';
      return `- ${cat} (${desc})`;
    }).join('\n');

    const systemPrompt = `Your ONLY job is to return one category name from the list below. No other output is allowed.

Available categories:
${categoryDescriptions}

RULES:
1. Return EXACTLY one category name from this list: ${availableCategories.join(', ')}
2. Use the EXACT capitalization shown above
3. Return ONLY the category name — no quotes, no punctuation, no explanation
4. If uncertain, pick the closest match from the list
5. For acoustic piano sounds, use "Pianos". For electric piano, rhodes, clavinet use "Keys"
6. For bass sounds, use "Basses" (not "Bass")
7. For 808 or TR-808 sounds, use "808s" (not "Kicks" or "Basses")`;

    const userPrompt = `Select the best Surge XT preset category for this music: ${description || role || 'general music'}${context ? '. Context: ' + context : ''}`;

    console.error(`[Preset Selection] Asking LLM to select from ${availableCategories.length} categories for: "${description || role}"`);

    const response = await llmService.generate({
      system: systemPrompt,
      user: userPrompt
    });

    const category = response.trim();

    if (availableCategories.includes(category)) {
      console.error(`[Preset Selection] LLM selected category: ${category}`);
      return category;
    }

    const matchedCategory = availableCategories.find((cat: string) =>
      cat.toLowerCase() === category.toLowerCase()
    );
    if (matchedCategory) {
      console.error(`[Preset Selection] LLM selected category (case-corrected): ${matchedCategory}`);
      return matchedCategory;
    }

    throw new Error(`[Preset Selection] LLM returned invalid category: "${category}". Valid categories: ${availableCategories.join(', ')}`);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('[Preset Selection]')) {
      throw error;
    }
    throw new Error(`[Preset Selection] Error using LLM for preset selection: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Result of preset selection and application
 */
interface PresetResult {
  loaded: boolean;
  category: string;
  name: string;
  state: string | null;
}

/**
 * Select and apply a synth preset to a track.
 *
 * Pipeline (matches the UI path in loop-project-service):
 *   1. selectPresetCategoryWithLLM() → instrument genre (e.g. "Kicks", "Basses")
 *   2. buildPresetCategory(genre, midiNotes) → full category with -Hi/-Low suffix
 *      (inspects actual MIDI note pitches to decide register; non-split roles
 *       like kicks/snares/hats skip the suffix)
 *   3. enginePresetService.getRandomPreset(category) → base64 plugin state
 *   4. engine.setPluginState() → apply to Surge XT on the track
 *
 * Returns null on any failure (caller should treat as non-fatal).
 */
async function selectAndApplyPreset(
  trackGuid: string,
  description: string | undefined,
  role: string | undefined,
  midiNotes: number[]
): Promise<PresetResult | null> {
  try {
    // 1. Use LLM to classify the instrument genre (e.g. "Kicks", "Basses", "Synths")
    // Throws on failure — caller should catch and return error to user
    const instrumentGenre = await selectPresetCategoryWithLLM(description, role);

    // 2. Use note-range analysis to determine -Hi/-Low suffix
    //    buildPresetCategory maps the genre to a role (e.g. "Basses" → "basses")
    //    then inspects MIDI pitches to pick "basses-low" vs "basses-hi".
    //    Non-split roles like "kicks" stay as-is.
    const fullCategory = buildPresetCategory(instrumentGenre, midiNotes);
    console.error(`[Preset Apply] Genre "${instrumentGenre}" + ${midiNotes.length} notes → category "${fullCategory}"`);

    // 3. Get a random preset with base64 state from EnginePresetService.
    // Throw with the SPECIFIC reason instead of returning null so the caller
    // surfaces the actual failure (LLM-derived genre, mapped category, count
    // available) rather than the generic "no category could be determined" lie.
    const preset = await enginePresetService.getRandomPreset(fullCategory);
    if (!preset) {
      throw new Error(
        `No presets installed for category "${fullCategory}" (LLM picked genre "${instrumentGenre}", ${midiNotes.length} notes). Complete sound preset installation in the Setup Wizard, or choose a different role.`
      );
    }

    console.error(`[Preset Apply] Selected preset: "${preset.name}" from category "${preset.category}"`);

    // 3. Find Surge XT plugin on the track
    const engine = await getSharedEngine();
    // S-040: a FAILED read is not "no Surge XT" (loadPlugin always inserts, so
    // loading on it stacked a second synth). Refuse with the typed error.
    const slot = await lookupNamedPluginSlot(engine, trackGuid, 'Surge XT');
    if (slot.kind === 'unreadable') {
      throw new ChainUnreadableError(chainUnreadableMessage(`track ${trackGuid}`, 'Surge XT', slot.error));
    }
    let pluginSearch = slot.search;

    // If Surge XT not found, load it first
    if (slot.kind === 'absent') {
      console.error('[Preset Apply] Surge XT not found on track, loading it...');
      const loadResult = await engine.loadPlugin(trackGuid, 'Surge XT');
      if (!loadResult.ok) {
        throw new Error(
          `Failed to load Surge XT plugin onto track "${trackGuid}": ${loadResult.error ?? 'unknown'}. Confirm Surge XT is installed and indexed.`
        );
      }

      pluginSearch = await getPluginIndexSafe(engine, trackGuid, 'Surge XT');
      if (!pluginSearch.found) {
        throw new Error(
          `Surge XT not found on track "${trackGuid}" after loadPlugin succeeded: ${pluginSearch.error ?? 'unknown'}. The plugin may be in a different slot than expected.`
        );
      }
    }

    // 4. Apply the preset state
    console.error(`[Preset Apply] Applying preset state to plugin index ${pluginSearch.pluginIndex}...`);
    // the new patch moves every value — drop any latched relative-write origin
    const { invalidateParamCache } = await import('../services/plugin-host-mixins/instrument');
    invalidateParamCache(trackGuid);
    const result = await engine.setPluginState(trackGuid, pluginSearch.pluginIndex, preset.state);
    if (!result.ok) {
      throw new Error(
        `Failed to apply preset "${preset.name}" (${preset.category}) to plugin slot ${pluginSearch.pluginIndex}: ${result.error ?? 'unknown'}`
      );
    }

    console.error(`[Preset Apply] Successfully applied preset "${preset.name}" (${preset.category})`);
    return {
      loaded: true,
      category: preset.category,
      name: preset.name,
      state: preset.state
    };
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[Preset Apply] Error selecting/applying preset: ${msg}`);
    throw error;
  }
}

/**
 * Insert MIDI clip to track via EngineClient
 */
async function insertClipToTrack(
  clip: ClipSpec,
  trackId: string,
  trackIndex: number,
  startTime: number = 0,
  requestedBars?: number,
  trackName?: string,
  timeSignature?: string
): Promise<OperationResult> {
  console.error(`[MIDI Insertion] Starting MIDI insertion`);
  console.error(`[MIDI Insertion] Track ID: ${trackId}, name: ${trackName}, index: ${trackIndex}, Start time: ${startTime}`);
  console.error(`[MIDI Insertion] Clip has ${clip.notes.length} notes, ${clip.meta.bars} bars`);

  try {
    const engine = await getSharedEngine();

    // Clear existing MIDI clips from the track
    console.error('[MIDI Insertion] Clearing existing MIDI clips from track...');
    const clearResult = await engine.clearMidiClips(trackId);
    if (!clearResult.ok) {
      console.error(`[MIDI Insertion] Warning: Failed to clear MIDI clips: ${clearResult.error}`);
    }

    // Get current tempo
    const tempoResult = await engine.transportGetBPM();
    const tempo = tempoResult.ok && tempoResult.data ? tempoResult.data : 120;
    console.error(`[MIDI Insertion] Using tempo: ${tempo} BPM`);

    // Calculate item timing
    let itemStartTime: number;
    if (startTime > 0) {
      itemStartTime = startTime;
    } else {
      itemStartTime = 0;
    }

    const barsToUse = requestedBars || clip.meta.bars;
    // Container length = bars × the SCENE meter's qn-per-bar (Migration 078;
    // absent/unparseable → 4/4, the legacy math).
    const clipMeter = tryParseTimeSignature(timeSignature ?? '')
      ? (timeSignature as string)
      : DEFAULT_TIME_SIGNATURE;
    const itemLengthQN = barsToQn(barsToUse, clipMeter);
    const itemLengthSeconds = (itemLengthQN * 60) / tempo;
    const itemEndTime = itemStartTime + itemLengthSeconds;

    console.error(`[MIDI Insertion] Creating MIDI clip:`, {
      trackId,
      startTime: itemStartTime,
      endTime: itemEndTime,
      bars: barsToUse,
      tempo,
      noteCount: clip.notes.length
    });

    // Format notes for the engine: { pitch, startBeat, durationBeats, velocity, channel }
    const notesForEngine = clip.notes.map((note: Note) => ({
      pitch: note.pitch,
      startBeat: note.start_qn,
      durationBeats: note.dur_qn,
      velocity: note.vel,
      channel: note.chan || 0
    }));

    // Create MIDI clip via EngineClient
    const result = await engine.createMidiClip(
      trackId,
      itemStartTime,
      itemEndTime,
      tempo,
      notesForEngine
    );

    if (!result.ok) {
      midiGenerationTracker.trackInsertion({
        method: 'tracktion_engine',
        trackIndex,
        trackName,
        notesInserted: 0,
        success: false,
        error: result.error || 'Failed to create MIDI clip'
      });

      return {
        success: false,
        action: 'insert_midi_clip',
        message: 'Failed to insert MIDI clip',
        error: result.error || 'Failed to create MIDI clip'
      };
    }

    const insertedCount = typeof result.data === 'number' ? result.data : clip.notes.length;
    console.error(`[MIDI Insertion] SUCCESS: Inserted ${insertedCount} notes via EngineClient`);

    midiGenerationTracker.trackInsertion({
      method: 'tracktion_engine',
      trackIndex,
      trackName,
      notesInserted: insertedCount,
      success: true
    });

    // Save the project to persist (defensive: skip while a degraded load is
    // active so we don't overwrite the preserved engine working file).
    try {
      if (isEngineSaveSuppressed()) {
        console.error('[MIDI Insertion] Skipping save: engine load degraded, preserving working file');
      } else {
        // S-154: a debounced save (not an immediate one) — deferred past the plugin quiet period
        // when an instrument was just (re)created (its first state may still be applying).
        const { scheduleProjectSave } = await import('../services/debounced-project-save');
        scheduleProjectSave(engine);
        console.error('[MIDI Insertion] Project save scheduled');
      }
    } catch (saveError) {
      console.error('[MIDI Insertion] Warning: Save failed after MIDI insertion:', saveError);
    }

    return {
      success: true,
      action: 'insert_midi_clip',
      message: `Inserted MIDI clip with ${insertedCount} notes`,
      changes: {
        notes_inserted: insertedCount,
        bars: barsToUse,
        track: trackIndex,
        method: 'tracktion_engine'
      }
    };
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);

    midiGenerationTracker.trackInsertion({
      method: 'tracktion_engine',
      trackIndex,
      trackName,
      notesInserted: 0,
      success: false,
      error: msg
    });

    return {
      success: false,
      action: 'insert_midi_clip',
      message: 'Failed to insert MIDI clip',
      error: msg
    };
  }
}

// NOTE: the prompt-context rendering for this pipeline lives in
// src/main/services/midi-prompt-context.ts (buildMidiContextSection), applied
// inside llm-service.generateMIDI. A local formatGenerationContext copy used
// to live here but its output never reached the prompt (dead `contextPrompt`);
// it was removed when the REFERENCE-pinning renderer landed.

/**
 * Map the shared (plugin-host-shaped) generation context onto Path B's local
 * GenerationContext: identical structure, but notes carry ClipSpec field
 * names (start_qn/dur_qn/vel) and role is non-optional.
 */
export function toPathBGenerationContext(ctx: PluginGenerationContext): GenerationContext {
  return {
    chordProgression: {
      key: { tonic: ctx.chordProgression.key.tonic, mode: ctx.chordProgression.key.mode },
      chordsWithTiming: ctx.chordProgression.chordsWithTiming.map(c => ({
        symbol: c.symbol,
        startQn: c.startQn,
        endQn: c.endQn,
      })),
      genre: ctx.chordProgression.genre,
    },
    concurrentTracks: ctx.concurrentTracks.map(t => ({
      trackId: t.trackId,
      role: t.role ?? 'unknown',
      presetCategory: t.presetCategory,
      name: t.name,
      dbId: t.dbId,
      ...(t.pinned ? { pinned: true as const } : {}),
      notesByChord: t.notesByChord.map(seg => ({
        chord: seg.chord,
        chordRangeQn: seg.chordRangeQn,
        notes: seg.notes.map(n => ({
          start_qn: n.startBeat,
          dur_qn: n.durationBeats,
          pitch: n.pitch,
          vel: n.velocity,
          chan: n.channel ?? 0,
        })),
      })),
    })),
  };
}

/**
 * Build the Path B generation context for a track straight from the DB —
 * scene chords + budget-selected sibling notes, with optional pinned
 * references. Historically `dsl_generate_midi`/`add_instrument` generated
 * blind (no caller ever populated params.generationContext); this gives the
 * tools path the same scene awareness plugin panels get from
 * host.getGenerationContext(). Best-effort: returns undefined (never throws)
 * when no project is bound or the track has no DB row.
 */
export async function buildGenerationContextForTrack(
  _engineTrackGuid: string,
  _opts?: { pinTrackDbIds?: readonly string[] }
): Promise<GenerationContext | undefined> {
  const project = projectBindingService.getCurrentProject();
  if (!project?.id) return undefined;
  // The track's scene and siblings were the retired music DB's (D-672), whose read threw into "continue without".
  // dsl_generate_midi is core-routed on a core project, where the document gives the context.
  return undefined;
}

/**
 * Resolve the SCENE meter for a track (tracks.scene_id →
 * loop_sections.time_signature). Best-effort: '4/4' when anything is
 * missing. Used to resolve the `timeSignature: 'from_project'` /
 * omitted-param cases before the generation context is assembled.
 */
async function resolveSceneTimeSignatureForTrack(_engineTrackGuid: string): Promise<string> {
  // The scene's meter was the retired music DB's (D-672), whose read threw into the default.
  return DEFAULT_TIME_SIGNATURE;
}

/**
 * Resolve reference-track selectors to pinned DB ids. Selector ambiguity
 * propagates the resolver's clarification envelope; a reference without
 * saved MIDI is a hard error — silently generating "against" nothing would
 * be worse than failing.
 */
async function resolveReferencePins(
  selectors: readonly string[],
  excludeEngineTrackId: string
): Promise<
  | { ok: true; pins: string[]; names: string[] }
  | { ok: false; errorResult: OperationResult }
> {
  const project = projectBindingService.getCurrentProject();
  if (!project?.id) {
    return {
      ok: false,
      errorResult: {
        success: false,
        action: 'generate_midi',
        message: 'referenceTracks requires a bound project',
        error: 'No project bound',
        remediation: mkRemediation('no_project_bound'),
      },
    };
  }
  // The reference tracks' rows were the retired music DB's (D-672): thrown inside generateMidiImpl's try, so its caught
  // envelope is unchanged.
  throw new LegacyDatabaseRetiredError(`generate_midi: references ${selectors.join(', ')} (excluding ${excludeEngineTrackId})`);
}

/**
 * Generate MIDI using LLM with validation and retry
 */
export async function generateClipWithLLM(
  request: GenerationRequest,
  maxRetries: number = 3,
  generationContext?: GenerationContext
): Promise<GenerationResult> {
  const llmService = getLLMService();
  midiGenerationTracker.setLLMAvailable(llmService.isAvailable());

  if (!llmService.isAvailable()) {
    console.error('[MIDI Generation] LLM service not available');
    return {
      success: false,
      spec: undefined,
      plan: 'Failed: LLM service not available',
      errors: ['MIDI generation requires login. Please log in to use AI features.'],
      refused: 'SIGNED_OUT',
    };
  }

  const bars = request.bars || 4;
  const roleDescription = request.role === 'inferred'
    ? `pattern based on this description: "${request.style || request.context || 'music'}"`
    : `${request.role} pattern`;

  const generationId = `gen_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;

  let lastError: string | undefined;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const retryContext = attempt > 1 ?
        `\n\nPrevious attempt failed: ${lastError}\nPlease fix the issue and generate valid MIDI data.` : '';

      const hasContext = generationContext && generationContext.concurrentTracks.length > 0;
      if (hasContext) {
        midiGenerationTracker.trackGenerationContext({
          concurrentTrackCount: generationContext!.concurrentTracks.length,
          concurrentTrackRoles: generationContext!.concurrentTracks.map((t: ConcurrentTrackInfo) => t.role)
        });
      }

      const contextInfo = hasContext
        ? ` WITH CONTEXT: ${generationContext!.concurrentTracks.length} concurrent tracks`
        : ' (no context)';
      const prompt = `Generate: ${request.style || request.context || roleDescription}${contextInfo}`;
      midiGenerationTracker.trackLLMRequest(prompt, attempt, maxRetries);

      console.error(`[MIDI Generation] Calling LLM service (attempt ${attempt}/${maxRetries})...`);

      const genre = generationContext?.chordProgression?.genre || null;

      // Build chord progression log data
      let chordProgressionForLog: { chordsPerBeat: string[]; key?: string; mode?: string; genre?: string | null } | undefined;
      if (generationContext?.chordProgression) {
        const chordsPerBeat: string[] = [];
        for (const chordTiming of generationContext.chordProgression.chordsWithTiming) {
          const symbol = chordTiming.symbol;
          if (!symbol) continue;
          const beatCount = Math.round(chordTiming.endQn - chordTiming.startQn);
          for (let i = 0; i < beatCount; i++) {
            chordsPerBeat.push(typeof symbol === 'string' ? symbol : String(symbol));
          }
        }
        chordProgressionForLog = {
          chordsPerBeat,
          key: `${generationContext.chordProgression.key.tonic} ${generationContext.chordProgression.key.mode}`,
          mode: generationContext.chordProgression.key.mode,
          genre: generationContext.chordProgression.genre || null
        };
      }

      const concurrentTracksForLog = generationContext?.concurrentTracks.map((t: ConcurrentTrackInfo) => ({
        role: t.role,
        category: t.presetCategory || undefined,
        trackId: t.trackId,
        // Prompt-context extras: display name (never an identifier) and the
        // REFERENCE flag — buildMidiContextSection renders pinned tracks as
        // a distinct counterpoint block with full notes.
        name: t.name,
        pinned: t.pinned,
        noteCount: t.notesByChord.reduce((sum: number, seg: ChordSegment) => sum + seg.notes.length, 0),
        notesByChord: t.notesByChord.map((seg: ChordSegment) => {
          const chordStr = !seg.chord ? 'unknown' : typeof seg.chord === 'string' ? seg.chord : String(seg.chord);
          return {
            chord: chordStr,
            startQn: seg.chordRangeQn[0],
            endQn: seg.chordRangeQn[1],
            notes: seg.notes.map((n: Note) => ({
              start_qn: n.start_qn,
              dur_qn: n.dur_qn,
              pitch: n.pitch,
              vel: n.vel,
              chan: n.chan ?? 0
            }))
          };
        })
      }));

      const midiData = await llmService.generateMIDI({
        description: request.style || request.context || roleDescription,
        bars: bars,
        key: request.key,
        mode: request.mode,
        style: request.style,
        context: retryContext || request.context,
        role: request.role,
        trackName: `${request.role || 'unknown'}_track`,
        genre,
        // Scene meter (Migration 078): the prompt builder swaps meter-idiom
        // sentences + all bar arithmetic on this; absent/'4/4' → the
        // byte-identical legacy prompt.
        timeSignature: request.timeSignature ?? generationContext?.timeSignature,
        grooveDigest: generationContext?.grooveDigest,
        chordProgressionForLog,
        concurrentTracks: concurrentTracksForLog,
        generationId,
        attemptNumber: attempt,
        maxAttempts: maxRetries
      });

      const responseText = JSON.stringify(midiData);
      midiGenerationTracker.trackLLMResponse(responseText, midiData as Record<string, unknown>);

      console.error(`[MIDI Generation] Raw LLM response notes count: ${Array.isArray((midiData as Record<string, unknown>).notes) ? ((midiData as Record<string, unknown>).notes as unknown[]).length : 0}`);

      const spec = extractClipSpecFromResponse(responseText);

      if (spec) {
        const validation = validateAndRepairClipSpec(spec);

        midiGenerationTracker.trackValidation({
          passed: !!validation.repaired && validation.repaired.notes.length > 0,
          warnings: validation.warnings,
          errors: validation.errors,
          repaired: !!validation.repaired,
          noteCount: validation.repaired?.notes?.length || 0
        });

        if (validation.repaired && validation.repaired.notes.length > 0) {
          return {
            success: true,
            spec: validation.repaired,
            plan: `Generated using LLM (attempt ${attempt}${validation.warnings.length > 0 ? ', with repairs' : ''})`,
            repairAttempts: attempt - 1,
            errors: validation.warnings
          };
        } else {
          lastError = validation.errors.join(', ');
        }
      } else {
        lastError = 'No valid ClipSpec found in response';
        midiGenerationTracker.trackLLMResponse(responseText, undefined, lastError);
      }
    } catch (error) {
      lastError = String(error);
      console.error(`[MIDI Generation] Attempt ${attempt} failed:`, error);
      midiGenerationTracker.trackLLMResponse('', undefined, lastError);
      // Asking again does not sign anybody in, and does not bring a used-up quota back.
      const refused = refusalOf(error);
      if (refused) {
        const words = (error as Error).message;
        return { success: false, spec: undefined, plan: `Failed: ${words}`, errors: [words], repairAttempts: attempt - 1, refused };
      }
    }
  }

  console.error('[MIDI Generation] All LLM attempts failed');
  return {
    success: false,
    spec: undefined,
    plan: `Failed: LLM generation failed after ${maxRetries} attempts`,
    errors: [lastError || 'LLM failed to generate valid MIDI data'],
    repairAttempts: maxRetries
  };
}

/**
 * Resolve a track to `{ index, guid, name }` for MIDI generation.
 *
 * Routes through the centralized `findTrackBySelector` (Phase 8 resolver)
 * so attribute-based references like "the synth lead" produce a
 * clarification envelope instead of silently picking the first
 * partial-name match. See `sas-app/CLAUDE.md` § "Reference Resolver".
 *
 * Three legacy paths remain in place because the resolver doesn't handle
 * them:
 *   1. Numeric index — EngineClient indices are local positions, not
 *      a resolver dimension. Tried first so `track=0` still works.
 *   2. trackGuid short-circuit — when the caller provides an engine id
 *      explicitly, skip the resolver and go straight to id match. The
 *      caller already paid the cost of knowing the id; honor it.
 *
 * Returns a discriminated union so the caller propagates the resolver's
 * clarification envelope on ambiguity instead of throwing.
 */
async function resolveTrack(
  trackSelector: string | number,
  trackGuid?: string,
  action: string = 'dsl_generate_midi'
): Promise<
  | { ok: true; index: number; guid: string; name: string }
  | { ok: false; errorResult: OperationResult }
> {
  const engine = await getSharedEngine();
  const listResult = await engine.getTrackList();

  if (!listResult.ok || !listResult.data) {
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: 'Failed to get track list from engine',
        error: listResult.error || 'Engine unreachable',
      },
    };
  }

  const tracks = listResult.data as Array<{ id: string; name: string; index: number }>;

  // GUID short-circuit — explicit engine id from caller, skip the resolver.
  if (trackGuid) {
    const byGuid = tracks.find((t) => t.id === trackGuid);
    if (byGuid) {
      return { ok: true, index: byGuid.index, guid: byGuid.id, name: byGuid.name };
    }
    console.error(`[MIDI Generation] GUID lookup failed for "${trackGuid}", falling back to selector resolution`);
  }

  // Numeric index path — preserved because the resolver doesn't model
  // engine-local indices. `track=0` still works.
  const selector = String(trackSelector);
  const numIndex = Number(selector);
  if (!isNaN(numIndex) && /^-?\d+$/.test(selector)) {
    const byIndex = tracks.find((t) => t.index === numIndex);
    if (byIndex) {
      return { ok: true, index: byIndex.index, guid: byIndex.id, name: byIndex.name };
    }
  }

  // Everything else routes through the centralized resolver. On ambiguity
  // the caller gets the clarification envelope; on miss it gets the
  // standard track_not_found remediation.
  const gate = await findTrackBySelector(selector, action);
  if (!gate.ok) {
    return { ok: false, errorResult: gate.errorResult };
  }
  // Resolver returned the engine track id. Look up the index from the
  // already-loaded list — no extra engine RPC.
  const resolved = tracks.find((t) => t.id === gate.trackId);
  if (!resolved) {
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: `Track ${gate.trackName} resolved but disappeared from engine list`,
        error: 'Track id resolved but no longer in engine track list',
      },
    };
  }
  return { ok: true, index: resolved.index, guid: resolved.id, name: resolved.name };
}

/**
 * Public entry point for MIDI generation.
 *
 * Thin wrapper that reports anonymous generation analytics (generation_started
 * / _completed / _failed) around the real handler, so the dsl/agent/workflow
 * MIDI path lands in GA4 the same way the plugin-panel path does
 * (host-services.ts `generateWithLLM`). Fire-and-forget telemetry: it never
 * alters the result and re-throws any underlying error unchanged.
 */
export async function generateMidi(
  params: Parameters<typeof generateMidiImpl>[0]
): Promise<OperationResult> {
  const startedAt = Date.now();
  const genType = params.role ?? 'midi';
  fireAnalytics((a) => a.trackGenerationStarted(genType));
  try {
    const result = await generateMidiImpl(params);
    if (result.success) {
      fireAnalytics((a) => a.trackGenerationCompleted(genType, Date.now() - startedAt));
    } else {
      fireAnalytics((a) =>
        a.trackGenerationFailed(genType, result.remediation?.category ?? result.error ?? 'failed')
      );
    }
    return result;
  } catch (err: unknown) {
    fireAnalytics((a) =>
      a.trackGenerationFailed(genType, err instanceof Error ? err.name : 'exception')
    );
    throw err;
  }
}

/** Shared post-processing for the legacy and core generation backends (retains the 808 request-register default). */
export function postProcessGeneratedMidi(spec: ClipSpec, request: GenerationRequest): ClipSpec {
  // Post-process MIDI through the MidiProcessor pipeline
  const inferredRole = spec?.meta?.role;
  const isDrumRole = inferredRole === 'drums' || inferredRole === 'perc'
    || inferredRole === 'kicks' || inferredRole === 'snares' || inferredRole === 'hats'
    || inferredRole === '808s' || inferredRole === 'cymbals';
  // Default 808 register to C2-C4 (MIDI 36-72) if not explicitly set
  const is808Content = /\b808\b/i.test(request.style || '');
  if (is808Content && !request.register) {
    request.register = [36, 72];
  }
  const postProcessOptions: ProcessingOptions = {
    quantize: true,
    quantizeGrid: request.quantizeGrid || '1/16',
    quantizeStrength: 75,
    swing: request.swing || 0,
    humanize: isDrumRole ? 0 : Math.min(request.humanize ?? 0, 15),
    enforceScale: !isDrumRole,
    clampRegister: !!(request.register),
    removeOverlaps: true,
    normalizeVelocity: false
  };

  const specForProcessing = {
    meta: {
      role: spec.meta.role,
      key: spec.meta.key,
      mode: spec.meta.mode,
      bars: spec.meta.bars,
      time_signature: 'from_project' as const,
      swing: spec.meta.swing ?? (request.swing || 0)
    },
    constraints: {
      register: request.register ?? spec.constraints?.register,
      density: spec.constraints?.density ?? 3,
      allow_nondiatonic: request.allowNondiatonic ?? spec.constraints?.allow_nondiatonic ?? false,
      quantize_grid: (request.quantizeGrid || spec.constraints?.quantize_grid || '1/16') as '1/16',
      humanize: spec.constraints?.humanize ?? 10
    },
    notes: spec.notes.map((n: Note) => ({
      start_qn: n.start_qn,
      dur_qn: n.dur_qn,
      pitch: n.pitch,
      vel: n.vel,
      chan: n.chan ?? 0
    }))
  } as ServiceClipSpec;

  const processedSpec = MidiProcessor.processClipSpec(specForProcessing, postProcessOptions);
  const sortedSpec = MidiProcessor.sortNotes(processedSpec);

  const finalSpec: ClipSpec = {
    ...spec,
    notes: sortedSpec.notes.map((n): Note => ({
      start_qn: n.start_qn,
      dur_qn: n.dur_qn,
      pitch: n.pitch,
      vel: n.vel,
      chan: n.chan
    }))
  };
  return finalSpec;
}

/**
 * Main MIDI generation handler
 */
async function generateMidiImpl(params: {
  track: string | number;
  trackGuid?: string;
  role?: string;
  key?: string;
  mode?: string;
  bars?: number;
  density?: number;
  register?: [number, number];
  swing?: number;
  quantize?: string;
  humanize?: number;
  style?: string;
  context?: string;
  description?: string;
  chordProgression?: string;
  timeSignature?: string;
  otherTracks?: {
    bass?: string;
    drums?: string;
    chords?: string;
    melody?: string;
  };
  allowNondiatonic?: boolean;
  position?: number | string;
  generationContext?: GenerationContext;
  skipPresetSelection?: boolean;
  /**
   * Selectors ("the synth lead", a track name, an engine id) of tracks to
   * write AGAINST. Resolved via findTrackBySelector (clarification envelope
   * on ambiguity), pinned into the generation context whole (exempt from the
   * note budget), and rendered as a distinct REFERENCE block in the prompt.
   */
  referenceTracks?: string[];
}): Promise<OperationResult> {
  console.error(`[GENERATE_MIDI] FUNCTION CALLED - track: ${params.track}, description: ${params.description}`);

  midiGenerationTracker.startGeneration({
    track: String(params.track),
    description: params.style || params.context || params.role || 'unknown pattern',
    bars: params.bars || 4,
    key: params.key,
    mode: params.mode
  });

  try {
    // Resolve track — routes through findTrackBySelector / EntityResolver
    // so attribute-based references like "the synth lead" produce a
    // clarification envelope on ambiguity instead of silently picking
    // the first partial-name match.
    let trackRef: { index: number; guid: string; name: string };
    const resolution = await resolveTrack(params.track, params.trackGuid, 'generate_midi');
    if (!resolution.ok) {
      const msg = resolution.errorResult.error ?? resolution.errorResult.message;
      console.error(`[MIDI Generation] Track resolution failed:`, msg);
      midiGenerationTracker.completeGeneration({
        success: false,
        error: msg ?? 'Track resolution failed',
      });
      // resolution.errorResult already carries the resolver's
      // remediation + clarification envelope; propagate verbatim so
      // the agent / chat-plugin sees the structured options. We only
      // override the action name + add the legacy fields the caller
      // already consumes for back-compat.
      return {
        ...resolution.errorResult,
        action: 'generate_midi',
        needsTrackType: 'unknown',
      };
    }
    trackRef = { index: resolution.index, guid: resolution.guid, name: resolution.name };
    console.error(`[MIDI Generation] Resolved to track index ${trackRef.index}, GUID: "${trackRef.guid}", name: "${trackRef.name}"`);

    const trackIndex = trackRef.index;
    const trackName = trackRef.name || `Track ${trackIndex + 1}`;

    // Parse position parameter
    let startTimeSeconds = 0;
    if (params.position !== undefined) {
      const engine = await getSharedEngine();
      const tempoResult = await engine.transportGetBPM();
      const tempo = tempoResult.ok && tempoResult.data ? tempoResult.data : 120;

      let positionBars = 0;
      if (typeof params.position === 'number') {
        positionBars = Math.max(0, params.position - 1);
      } else if (typeof params.position === 'string') {
        const match = params.position.match(/(\d+)/);
        if (match) {
          positionBars = Math.max(0, parseInt(match[1]) - 1);
        }
      }

      startTimeSeconds = barsToSeconds(positionBars, tempo);
      console.error(`[MIDI Generation] Position: ${positionBars} bars = ${startTimeSeconds}s at ${tempo} BPM`);
    }

    // Build musical context
    let musicalContext = params.context || '';
    if (params.chordProgression) {
      musicalContext = `Chord progression: ${params.chordProgression}. ${musicalContext}`;
    }

    // Meter resolution (Migration 078 — the timeSignature param is REAL now):
    //   - explicit parse-legal "N/D" → wins over the scene value;
    //   - 'from_project' / omitted   → the target scene's stored meter;
    //   - anything else              → structured refusal (no silent 4/4).
    const rawTimeSignature = params.timeSignature;
    let timeSignature: string;
    if (
      rawTimeSignature !== undefined &&
      rawTimeSignature !== null &&
      String(rawTimeSignature) !== '' &&
      String(rawTimeSignature) !== 'from_project'
    ) {
      if (!tryParseTimeSignature(String(rawTimeSignature))) {
        const remediation = mkRemediation('unsupported_value', {
          reason: `timeSignature '${String(rawTimeSignature)}' is not a valid "N/D" time signature.`,
          fix: 'Pass timeSignature as "N/D" (e.g. "3/4", "6/8", "7/8"), pass "from_project" to use the scene\'s meter, or omit it.',
        });
        midiGenerationTracker.completeGeneration({
          success: false,
          error: `Invalid timeSignature '${String(rawTimeSignature)}'`,
        });
        return {
          success: false,
          action: 'generate_midi',
          message: `Invalid timeSignature '${String(rawTimeSignature)}'`,
          error: 'unsupported_value',
          remediation,
        };
      }
      timeSignature = String(rawTimeSignature);
    } else {
      timeSignature = await resolveSceneTimeSignatureForTrack(trackRef.guid);
    }
    musicalContext = `Time signature: ${timeSignature}. ${musicalContext}`;

    if (params.otherTracks) {
      const trackInfo: string[] = [];
      if (params.otherTracks.bass) trackInfo.push(`Bass: ${params.otherTracks.bass}`);
      if (params.otherTracks.drums) trackInfo.push(`Drums: ${params.otherTracks.drums}`);
      if (params.otherTracks.chords) trackInfo.push(`Chords: ${params.otherTracks.chords}`);
      if (params.otherTracks.melody) trackInfo.push(`Melody: ${params.otherTracks.melody}`);
      if (trackInfo.length > 0) {
        musicalContext = `${musicalContext} Other tracks: ${trackInfo.join('. ')}.`;
      }
    }

    const request: GenerationRequest = {
      role: (params.role as Role) || 'lead',
      key: (params.key as Key) || 'C',
      mode: (params.mode as Mode) || 'major',
      bars: params.bars || 4,
      density: params.density,
      register: params.register,
      swing: params.swing || 0,
      quantizeGrid: params.quantize || '1/16',
      humanize: params.humanize || 10,
      allowNondiatonic: params.allowNondiatonic || false,
      style: params.style || params.description,
      context: musicalContext,
      timeSignature
    };

    // Reference pins: explicit "write against THESE tracks" selectors.
    let pinTrackDbIds: string[] | undefined;
    let referenceTrackNames: string[] | undefined;
    if (params.referenceTracks && params.referenceTracks.length > 0) {
      const pinResult = await resolveReferencePins(params.referenceTracks, trackRef.guid);
      if (!pinResult.ok) {
        midiGenerationTracker.completeGeneration({
          success: false,
          error: pinResult.errorResult.error ?? 'Reference track resolution failed',
        });
        return pinResult.errorResult;
      }
      pinTrackDbIds = pinResult.pins;
      referenceTrackNames = pinResult.names;
      console.error(`[MIDI Generation] Reference tracks pinned: ${referenceTrackNames.join(', ')}`);
    }

    // Get generation context — the caller's, or build one from the scene
    // (chords + sibling notes) so the tools path generates sighted, not blind.
    let generationContext: GenerationContext | undefined =
      params.generationContext || undefined;
    if (!generationContext) {
      generationContext = await buildGenerationContextForTrack(trackRef.guid, { pinTrackDbIds });
    }

    if (generationContext) {
      console.error(`[MIDI Generation] Using generation context with ${generationContext.concurrentTracks.length} concurrent tracks`);
    }

    // Generate MIDI clip using LLM
    console.error(`[MIDI Generation] Starting LLM generation...`);
    const result: GenerationResult = await generateClipWithLLM(request, 3, generationContext);

    if (!result.success) {
      midiGenerationTracker.completeGeneration({
        success: false,
        error: result.errors?.join(' '),
        plan: result.plan
      });

      return {
        success: false,
        action: 'generate_midi',
        message: 'MIDI generation failed',
        error: result.errors?.join(' '),
        ...(result.refused && { errorDetails: { refused: result.refused } }),
      };
    }

    if (result.spec) {
      const finalSpec = postProcessGeneratedMidi(result.spec, request);

      console.error(`[MIDI Generation] Post-processing applied. Notes: ${result.spec.notes.length} input -> ${finalSpec.notes.length} output`);

      if (finalSpec.notes.length === 0) {
        midiGenerationTracker.completeGeneration({ success: false, error: 'no_notes', plan: result.plan });
        return noNotes('generate_midi', NO_NOTES_LEFT, DESCRIBE_AGAIN);
      }

      // Re-resolve track by name to pick up any engine-id change
      // during the LLM round-trip. Best-effort — failures fall through
      // to the original trackRef.
      const freshResolution = await resolveTrack(trackRef.name, undefined, 'generate_midi');
      if (freshResolution.ok) {
        if (freshResolution.guid !== trackRef.guid) {
          console.error(`[MIDI Generation] Track ID changed during generation: ${trackRef.guid} -> ${freshResolution.guid}`);
        }
        trackRef = {
          index: freshResolution.index,
          guid: freshResolution.guid,
          name: freshResolution.name,
        };
      } else {
        // Re-resolve became ambiguous or missing — log but continue with
        // the original ref. The original engine id may still be valid.
        console.error(
          `[MIDI Generation] Failed to re-resolve track "${trackRef.name}", continuing with original id:`,
          freshResolution.errorResult.error,
        );
      }

      // Select and apply a synth preset BEFORE inserting MIDI
      // Skip when preset was already applied (e.g., transition tracks with preserved presets)
      const midiPitches: number[] = finalSpec.notes.map((n: Note) => n.pitch);
      let presetResult: PresetResult | null;

      if (params.skipPresetSelection) {
        console.error('[MIDI Generation] Skipping preset selection (skipPresetSelection=true)');
        presetResult = { loaded: false, category: 'skipped', name: 'preset-preserved', state: null };
      } else {
        try {
          presetResult = await selectAndApplyPreset(
            trackRef.guid,
            params.style || params.description,
            params.role,
            midiPitches
          );
        } catch (presetError: unknown) {
          const presetMsg = presetError instanceof Error ? presetError.message : String(presetError);
          midiGenerationTracker.completeGeneration({
            success: false,
            error: `Preset selection failed: ${presetMsg}`,
            plan: result.plan
          });

          // S-040: the track's chain could not be read, so no synth was loaded
          // (it may already have one); typed, retryable once the engine answers.
          if (presetError instanceof ChainUnreadableError) {
            return {
              success: false,
              action: 'generate_midi',
              error: CHAIN_UNREADABLE,
              message: presetMsg,
              remediation: chainUnreadableRemediation(presetMsg),
            };
          }
          return {
            success: false,
            action: 'generate_midi',
            error: `Preset selection failed: ${presetMsg}`,
            message: 'Failed to select a synth preset for this track'
          };
        }

        if (!presetResult) {
          // Defensive: selectAndApplyPreset now throws with a specific reason on
          // every failure path, so this branch is unreachable. Keep it for type
          // safety, but make the error reflect that we got an unexpected null.
          const unexpectedNullError = 'Preset selection returned null without throwing — this is a bug in selectAndApplyPreset';
          midiGenerationTracker.completeGeneration({
            success: false,
            error: unexpectedNullError,
            plan: result.plan
          });

          return {
            success: false,
            action: 'generate_midi',
            error: unexpectedNullError,
            message: 'Failed to select a synth preset for this track'
          };
        }
      }

      // Insert clip to track via EngineClient (MIDI now plays with correct preset)
      const insertResult = await insertClipToTrack(finalSpec, trackRef.guid, trackRef.index, startTimeSeconds, request.bars, trackRef.name, request.timeSignature);

      if (!insertResult.success) {
        // MIDI insertion failed after preset was already applied.
        // Clear any partial MIDI clips to leave the track in a clean state
        // (preset applied but no notes — silence rather than corrupted audio).
        try {
          const cleanupEngine = await getSharedEngine();
          await cleanupEngine.clearMidiClips(trackRef.guid);
          console.warn('[MIDI Generation] Cleared MIDI clips after failed insertion for track:', trackRef.name);
        } catch (cleanupError) {
          console.error('[MIDI Generation] Failed to clean up MIDI clips after insertion failure:', cleanupError);
        }

        midiGenerationTracker.completeGeneration({
          success: false,
          error: insertResult.error,
          plan: result.plan
        });

        return insertResult;
      }

      // Persist MIDI + preset to DB (non-fatal)
      try {
        const { saveTrackMidiToDb } = await import('../services/track-service');
        const midiPersistResult: OperationResult = {
          success: true,
          action: 'generate_midi',
          message: 'MIDI generated',
          changes: {
            notes: result.spec.notes,
            preset_state: presetResult?.state ?? null,
            preset_category: presetResult?.category ?? null,
            preset_name: presetResult?.name ?? null,
          },
        };
        await saveTrackMidiToDb(trackRef.guid, midiPersistResult, params.role || '');
      } catch (dbErr) {
        console.warn('[generateMidi] DB persistence failed (non-fatal):', dbErr);
      }

      const trackingLog = midiGenerationTracker.completeGeneration({
        success: true,
        plan: result.plan
      });

      return {
        success: true,
        action: 'generate_midi',
        message: `Generated ${params.role || 'MIDI'} on "${trackName}"`,
        targets: [{
          index: trackIndex,
          name: trackName
        }],
        changes: {
          role: params.role,
          key: params.key,
          mode: params.mode,
          bars: params.bars,
          notes_generated: result.spec.notes.length,
          plan: result.plan,
          repair_attempts: result.repairAttempts,
          preset_loaded: presetResult?.loaded ?? false,
          preset_category: presetResult?.category ?? 'None',
          preset_name: presetResult?.name ?? null,
          preset_state: presetResult?.state ?? null,
          notes: result.spec.notes,
          // Phase 5 envelope addition: per-track quality signals so an
          // agent can decide whether to iterate without listening.
          quality: midiQuality({
            notes: result.spec.notes,
            bars: (params.bars as number) || 4,
            role: ((params.role as string) || 'unclassified') as InstrumentType,
            repairAttempts: result.repairAttempts ?? 0,
          }),
        },
        tracking: trackingLog ? {
          hasGenerationContext: trackingLog.generationContext?.hasConcurrentTracks || false,
          concurrentTracks: trackingLog.generationContext?.concurrentTrackCount || 0,
          concurrentTrackRoles: trackingLog.generationContext?.concurrentTrackRoles || [],
          llmAvailable: trackingLog.llmAvailable,
          llmResponseReceived: !!trackingLog.llmResponse,
          validationPassed: trackingLog.validation?.passed,
          noteCount: trackingLog.validation?.noteCount || 0,
          insertionMethod: trackingLog.insertion?.method,
          notesInserted: trackingLog.insertion?.notesInserted || 0,
          duration: trackingLog.result.totalDuration
        } : undefined,
        events: trackRef.guid
          ? [
              makeDomainEvent('track:midi-written', {
                trackId: trackRef.guid,
                noteCount: result.spec.notes.length,
              }),
              ...(presetResult?.loaded && presetResult.name
                ? [
                    makeDomainEvent('preset:loaded', {
                      trackId: trackRef.guid,
                      presetName: presetResult.name,
                    }),
                  ]
                : []),
            ]
          : undefined,
      };
    }

    midiGenerationTracker.completeGeneration({
      success: false,
      error: 'Generation produced no output',
      plan: result.plan
    });

    return {
      success: false,
      action: 'generate_midi',
      message: 'No MIDI clip was generated',
      error: 'Generation produced no output'
    };
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);

    midiGenerationTracker.completeGeneration({
      success: false,
      error: msg
    });

    return {
      success: false,
      action: 'generate_midi',
      message: 'Failed to generate MIDI',
      error: msg
    };
  }
}

/**
 * DSL tool definitions
 */
export const dsl_generate_midi: ToolDefinition = {
  name: 'dsl_generate_midi',
  cli: {
    command: 'generate midi',
    examples: [
      'sas generate midi --track-id Bass --description "walking bass in Am"',
      'sas run dsl_generate_midi -p trackId=Bass -p description="walking bass in Am"',
    ],
  },
  description: `Generate MIDI for an existing track using AI, inheriting the scene's musical context (key, BPM, chords). The track must already exist — this tool writes MIDI into it.

WHEN TO USE: User wants an instrument part generated or regenerated ("generate a bassline", "make the melody more interesting", "give me a walking bass in Am", "simplify the bass"). Also use right after dsl_track_create to populate the new track.
WHEN NOT TO USE: To create both the track AND the MIDI in one call, use add_instrument. For drum patterns specifically, use dsl_generate_drums (different prompting + quantization). Do NOT use to regenerate for a different track context — the scene's key/BPM/chords are injected automatically.
INPUTS: track="Bass" (name or engine id, required), description="funky walking bassline, A minor" (string, required), bars=4 (number, 1-32), key="A" (optional, overrides scene), mode="minor" (optional), position=3 (bar number, optional), chordProgression="Am - F - C - G" (optional), trackGuid="..." (direct engine id for reliable lookup), referenceTracks=["synth lead", "Cello II"] (optional — tracks to write in counterpoint AGAINST; their full notes are pinned into the prompt).
OUTPUTS: success → { changes: { role, notes_generated, preset_name }, tracking } and emits track:midi-written (+ preset:loaded if a preset was also applied). Failure → { suggestion, changes.availableTracks } if the track didn't resolve.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        aliases: ['trackId'],
        description: 'Target track for MIDI generation (accepts name, partial name, or engine id; also accepts `trackId` from `sas track list` output)'
      },
      description: {
        type: 'string',
        description: 'Natural language description of what to generate'
      },
      bars: {
        type: 'number',
        description: 'Number of bars to generate (1-32)'
      },
      key: {
        type: 'string',
        description: 'Musical key (C, D, E, F, G, A, B with # or b)'
      },
      mode: {
        type: 'string',
        description: 'Musical mode or scale'
      },
      position: {
        description: 'Starting position for the MIDI clip (bar number or string like "bar 3")'
      },
      context: {
        type: 'string',
        description: 'Musical context including chord progression'
      },
      chordProgression: {
        type: 'string',
        description: 'Explicit chord progression for this section'
      },
      timeSignature: {
        type: 'string',
        description: 'Time signature "N/D" (e.g. "3/4", "6/8"). Omitted or "from_project" → the target scene\'s stored meter. A value that is not a valid "N/D" pair is refused with unsupported_value.'
      },
      trackGuid: {
        type: 'string',
        description: 'Direct engine track GUID for reliable track lookup (used when caller specifically wants GUID-only resolution; for general use, prefer `track` which accepts name OR GUID)'
      },
      referenceTracks: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Tracks to write in counterpoint AGAINST (each a name, partial name, or engine id — resolved like `track`, asking for clarification on ambiguity). Their full notes are always included in the prompt as REFERENCE material, exempt from the context budget. Use when the user names the parts to play against ("a cello line against the synth lead"). Each reference must already have MIDI.',
      },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this generation depends on. The job queues until every dependency completes; on any failure the job cascade-fails.',
      },
    },
    required: ['track']
  },
  // IMMEDIATE return is an async-job envelope: { jobId, status, operation }.
  // The fields below describe the COMPLETION payload surfaced by wait_for_job
  // (under changes.result.changes).
  outputSchema: {
    type: 'object',
    properties: {
      jobId:           { type: 'string',  description: 'Async job id — pass to wait_for_job to block until completed.' },
      status:          { type: 'string',  description: "'running' (immediately) or 'queued' (when dependsOn unresolved)." },
      operation:       { type: 'string',  description: "Always 'dsl_generate_midi'." },
      role:            { type: 'string',  description: 'Role passed through (in completion payload).' },
      key:             { type: 'string',  description: 'Key as used for generation (in completion payload).' },
      mode:            { type: 'string',  description: 'Mode as used (in completion payload).' },
      bars:            { type: 'number',  description: 'Bar count generated (in completion payload).' },
      notes_generated: { type: 'number',  description: 'Number of notes written (in completion payload).' },
      preset_loaded:   { type: 'boolean', description: 'true when a Surge XT preset was applied (in completion payload).' },
      preset_category: { type: 'string',  description: 'Preset category selected (in completion payload).' },
      preset_name:     { type: 'string',  description: 'Preset display name (in completion payload).' },
      quality:         { type: 'object',  description: 'Per-track quality signals (in completion payload).' },
    },
    required: ['jobId', 'status', 'operation'],
  },
  async handler(params): Promise<OperationResult> {
    const requestTime = Date.now();
    const generationId = (params.generationId as string) || `gen-${requestTime}`;

    // (1) Sync prereq gates — surface the full prerequisite chain in remediation
    // (project_bound, scene_active, track_exists) when the agent calls cold.
    const sceneCheck = requireActiveScene('dsl_generate_midi');
    if (!sceneCheck.ok) return sceneCheck.errorResult;
    const trackSelector = (params.trackGuid as string | undefined) ?? (params.track as string | undefined);
    if (trackSelector) {
      const trackCheck = await findTrackBySelector(trackSelector, 'dsl_generate_midi');
      if (!trackCheck.ok) return trackCheck.errorResult;
    }
    // Sync meter validation so a bad value refuses BEFORE a job is queued
    // ('from_project' and omitted resolve to the scene meter inside the job).
    const tsParam = params.timeSignature as string | undefined;
    if (tsParam !== undefined && tsParam !== '' && tsParam !== 'from_project' && !tryParseTimeSignature(tsParam)) {
      const remediation = mkRemediation('unsupported_value', {
        reason: `timeSignature '${tsParam}' is not a valid "N/D" time signature.`,
        fix: 'Pass timeSignature as "N/D" (e.g. "3/4", "6/8"), pass "from_project" for the scene\'s meter, or omit it.',
      });
      return {
        success: false,
        action: 'generate_midi',
        message: `Invalid timeSignature '${tsParam}'`,
        error: 'unsupported_value',
        remediation,
      };
    }

    // (2) Sync dedup gate — reject early if the same track has an active
    // generation. Honored as a sync return so the agent doesn't get a jobId
    // for work that won't start.
    const dedupKey = `${params.track}`;
    const existingGeneration = activeGenerations.get(dedupKey);
    if (existingGeneration) {
      const age = Date.now() - existingGeneration.startTime;
      if (age < GENERATION_DEDUP_WINDOW) {
        console.error(`[MIDI Generation] Generation already in progress for track ${params.track} (${age}ms ago)`);
        return {
          success: false,
          action: 'generate_midi',
          message: 'Generation already in progress for this track. Please wait for it to complete.',
          error: 'Generation already in progress for this track. Please wait for it to complete.',
        };
      }
      activeGenerations.delete(dedupKey);
    }

    console.error(`[MIDI Generation] DSL HANDLER INVOKED at ${new Date(requestTime).toISOString()}`);
    console.error(`[MIDI Generation] Generation ID: ${generationId}`);

    const description = (params.description as string) || (params.pattern as string) || (params.style as string) || 'musical pattern';

    let bars = 4;
    if (params.bars) {
      bars = params.bars as number;
    } else if (params.length_bars) {
      bars = params.length_bars as number;
    } else if (params.length) {
      const match = String(params.length).match(/(\d+)\s*bar/i);
      if (match) {
        bars = parseInt(match[1]);
      }
    }

    let position = params.position;
    if (params.start_bar) position = params.start_bar;
    else if (params.start_position) position = params.start_position;
    else if (params.starting_at) position = params.starting_at;
    else if (params.at) position = params.at;
    else if (params.from_bar) position = params.from_bar;
    else if (params.begin_at) position = params.begin_at;

    // (3) Queue the async work.
    const project = projectBindingService.getCurrentProject();
    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
      ? (depsRaw as string[])
      : undefined;

    return startAsyncJob(
      {
        toolName: 'dsl_generate_midi',
        metadata: {
          projectId: project?.id,
          track: params.track,
          bars,
          generationId,
        },
        etaSeconds: { min: 5, max: 45 },
        blockingDownstream: ['play_scene'],
        resultLabel: 'MIDI clip',
        dependsOn,
      },
      async (reportProgress) => {
        reportProgress(10, `Generating MIDI for "${params.track}"…`);

        const generationPromise = generateMidi({
          track: params.track as string,
          trackGuid: params.trackGuid as string | undefined,
          bars,
          key: params.key as string | undefined,
          mode: params.mode as string | undefined,
          position: position as number | string | undefined,
          role: 'inferred',
          style: description,
          context: description,
          timeSignature: params.timeSignature as string | undefined,
          generationContext: params.generationContext as GenerationContext | undefined,
          skipPresetSelection: params.skipPresetSelection as boolean | undefined,
          referenceTracks: Array.isArray(params.referenceTracks)
            ? (params.referenceTracks as unknown[]).map(String)
            : undefined,
        });

        activeGenerations.set(dedupKey, {
          startTime: requestTime,
          promise: generationPromise,
        });

        generationPromise.finally(() => {
          setTimeout(() => {
            activeGenerations.delete(dedupKey);
          }, GENERATION_DEDUP_WINDOW);
        });

        try {
          const result = await generationPromise;
          reportProgress(95, 'MIDI written');
          return result.success
            ? { ok: true, data: result }
            : {
                ok: false,
                error: result.error ?? result.message ?? 'MIDI generation failed',
                // S-040: an unread plugin chain keeps its typed retry guidance.
                ...(result.error === CHAIN_UNREADABLE && result.remediation ? { remediation: result.remediation } : {}),
              };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: `MIDI generation error: ${msg}` };
        }
      },
    );
  },
};

export const dsl_generate_drums: ToolDefinition = {
  name: 'dsl_generate_drums',
  deferLoading: true,
  cli: {
    command: 'generate drums',
    examples: [
      'sas generate drums --track-id Drums --style "boom bap"',
      'sas run dsl_generate_drums -p trackId=Drums -p style=trap',
    ],
  },
  description: `Generate drum/percussion MIDI specifically — applies drum-specific quantization and kit mapping on top of the normal MIDI generation pipeline.

WHEN TO USE: User asks for a drum pattern ("generate a rock beat", "create trap hi-hats", "add funk drums", "breakbeat at 160"). Always pass role="drums" tracks here; the output is optimized for drum kits, not melodic instruments.
WHEN NOT TO USE: For non-drum parts, use dsl_generate_midi. For a full scene including drums + other instruments, use compose_scene.
INPUTS: track="Drums" (name or id, required), style="lo-fi swung breakbeat" (string, required), bars=4 (optional), plus optional position, key, trackGuid (same as dsl_generate_midi).
OUTPUTS: success → { changes: { notes_generated, style }, events: [track:midi-written] }. Failure → { suggestion, changes.availableTracks } when the track doesn't resolve or LLM is unavailable.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        aliases: ['trackId', 'trackGuid'],
        description: 'Target track (accepts name, engine id, or `trackId` / `trackGuid` from `sas track list` output)'
      },
      style: {
        type: 'string',
        description: 'Drum style description'
      },
      bars: {
        type: 'number',
        description: 'Number of bars'
      },
      intensity: {
        type: 'number',
        description: 'Pattern intensity/complexity (1-5)'
      },
      swing: {
        type: 'number',
        description: 'Swing amount (0-100)'
      },
      context: {
        type: 'string',
        description: 'Musical context'
      },
      chordProgression: {
        type: 'string',
        description: 'Chord progression the drums should follow'
      },
      timeSignature: {
        type: 'string',
        description: 'Time signature "N/D". Omitted or "from_project" → the target scene\'s stored meter; a value that is not a valid "N/D" pair is refused.'
      },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this drum generation depends on. The job queues until every dependency completes; on any failure the job cascade-fails.',
      },
    },
    required: ['track']
  },
  // IMMEDIATE return is an async-job envelope: { jobId, status, operation }.
  // The fields below describe the COMPLETION payload surfaced by wait_for_job.
  outputSchema: {
    type: 'object',
    properties: {
      jobId:           { type: 'string',  description: 'Async job id — pass to wait_for_job to block until completed.' },
      status:          { type: 'string',  description: "'running' (immediately) or 'queued' (when dependsOn unresolved)." },
      operation:       { type: 'string',  description: "Always 'dsl_generate_drums'." },
      role:            { type: 'string',  description: 'Always "drums" (in completion payload).' },
      bars:            { type: 'number',  description: 'Bar count generated (in completion payload).' },
      notes_generated: { type: 'number',  description: 'Drum note count (in completion payload).' },
      preset_loaded:   { type: 'boolean', description: 'true when a drum-kit preset was applied (in completion payload).' },
      preset_category: { type: 'string',  description: 'Preset category selected (in completion payload).' },
      preset_name:     { type: 'string',  description: 'Preset display name (in completion payload).' },
      quality:         { type: 'object',  description: 'Per-track quality signals (in completion payload).' },
    },
    required: ['jobId', 'status', 'operation'],
  },
  async handler(params): Promise<OperationResult> {
    // (1) Sync prereq gates — same chain as dsl_generate_midi so failures
    // surface consistently to the agent.
    const sceneCheck = requireActiveScene('dsl_generate_drums');
    if (!sceneCheck.ok) return sceneCheck.errorResult;
    const trackSelector = (params.trackGuid as string | undefined) ?? (params.track as string | undefined);
    if (trackSelector) {
      const trackCheck = await findTrackBySelector(trackSelector, 'dsl_generate_drums');
      if (!trackCheck.ok) return trackCheck.errorResult;
    }
    // Sync meter validation (same contract as dsl_generate_midi).
    const drumTsParam = params.timeSignature as string | undefined;
    if (
      drumTsParam !== undefined &&
      drumTsParam !== '' &&
      drumTsParam !== 'from_project' &&
      !tryParseTimeSignature(drumTsParam)
    ) {
      const remediation = mkRemediation('unsupported_value', {
        reason: `timeSignature '${drumTsParam}' is not a valid "N/D" time signature.`,
        fix: 'Pass timeSignature as "N/D" (e.g. "3/4", "6/8"), pass "from_project" for the scene\'s meter, or omit it.',
      });
      return {
        success: false,
        action: 'generate_drums',
        message: `Invalid timeSignature '${drumTsParam}'`,
        error: 'unsupported_value',
        remediation,
      };
    }

    let drumContext = (params.context as string) || (params.style as string) || '';
    if (params.chordProgression) {
      drumContext = `Chord progression: ${params.chordProgression}. ${drumContext}`;
    }

    // (2) Queue the async work.
    const project = projectBindingService.getCurrentProject();
    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
      ? (depsRaw as string[])
      : undefined;

    return startAsyncJob(
      {
        toolName: 'dsl_generate_drums',
        metadata: {
          projectId: project?.id,
          track: params.track,
          bars: params.bars,
        },
        etaSeconds: { min: 5, max: 30 },
        blockingDownstream: ['play_scene'],
        resultLabel: 'drum MIDI',
        dependsOn,
      },
      async (reportProgress) => {
        reportProgress(10, `Generating drums for "${params.track}"…`);
        try {
          const result = await generateMidi({
            track: params.track as string,
            role: 'drums',
            register: [35, 81] as [number, number],
            density: (params.intensity as number) || 3,
            context: drumContext,
            style: params.style as string,
            bars: params.bars as number,
            swing: params.swing as number,
            timeSignature: params.timeSignature as string,
            key: params.key as string,
            mode: params.mode as string,
          });
          reportProgress(95, 'Drums written');
          return result.success
            ? { ok: true, data: result }
            : { ok: false, error: result.error ?? result.message ?? 'Drum MIDI generation failed' };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: `Drum MIDI generation error: ${msg}` };
        }
      },
    );
  },
};

export const midiGenerationTools: ToolDefinition[] = [
  dsl_generate_midi,
  dsl_generate_drums
];
