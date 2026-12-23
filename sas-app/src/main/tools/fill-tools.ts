/**
 * Fill / stutter / reverse tools.
 *
 * Three MANUAL, agent/user-invoked musical gestures. Nothing here fires
 * automatically — each is an explicit tool call.
 *
 *   • dsl_generate_fill — pick a drum-fill family + params (deterministic,
 *     `fills/fill-decider`), realise it to MIDI (`fills/fill-patterns`), and
 *     write it onto a NEW SIBLING drum track in the active scene
 *     (non-destructive: existing tracks are untouched).
 *
 *   • dsl_midi_stutter — read a track's MIDI, ratchet each beat-window N
 *     times (`fills/midi-stutter:stutterNotes`), write it back. Recorded to
 *     the per-track sound history so it's undoable.
 *
 *   • dsl_midi_reverse — read a track's MIDI, mirror note start-times within
 *     each window (`fills/midi-stutter:reverseNotes`), write it back. Also
 *     recorded to sound history.
 *
 * Stutter/reverse are MIDI-only (synth + drum tracks). Audio-clip stutter for
 * sample/loop tracks is deliberately NOT implemented here.
 *
 * AST/prereq contract (see sas-app/CLAUDE.md): the prereq helpers
 * (`requireProjectAsync`, `findTrackBySelector`) are called INLINE inside each
 * ToolDefinition object literal so the AST walker
 * (`scripts/generate-prereq-graph.ts`) records them. Generated graph entries:
 *   dsl_generate_fill  → ['project_bound']
 *   dsl_midi_stutter   → ['project_bound', 'track_exists']
 *   dsl_midi_reverse   → ['project_bound', 'track_exists']
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { barsToSeconds, tryParseTimeSignature } from '../../shared/utils/time-signature';
import { dbSceneIdFromAnyId, getSceneTimeSignature } from '../services/scene-service';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { requireProjectAsync, findTrackBySelector, findSceneBySelector } from './lib/prerequisites';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { createTrackWithEngine } from '../services/track-service';
import { buildPresetCategory } from '../../music-engine/services/note-range-analyzer';
import { enginePresetService } from '../../music-engine/services/engine-preset-service';
import { getPluginIndexSafe } from '../../audio-engine/plugin-utils';
import {
  CHAIN_UNREADABLE,
  ChainUnreadableError,
  chainUnreadableMessage,
  chainUnreadableRemediation,
  lookupNamedPluginSlot,
  type ChainUnreadableCode,
} from '../services/instrument-slot-read';
import { scheduleProjectSave } from '../services/debounced-project-save';
import { isCoreSharedRoute } from './lib/core-shared-route';
import { FILL_AGAIN, FILL_EMPTY, NO_NOTES_LEFT, noNotes, NOTHING_TO_REPEAT, WINDOW_AGAIN } from './lib/no-notes';
import {
  buildFillMidi,
  FILL_FAMILIES,
  type FillBarCount,
  type FillDensityLevel,
  type FillFamily,
  type FillNote,
} from '../../music-engine/fills/fill-patterns';
import { decideFill, type FillDecision } from '../../music-engine/fills/fill-decider';
import { stutterNotes, reverseNotes, type StutterNote } from '../../music-engine/fills/midi-stutter';

// ---------------------------------------------------------------------------
// Shared constants + helpers
// ---------------------------------------------------------------------------

/** Scene loop lengths a fill may be sized to (mirrors ALLOWED_SCENE_BARS). */
const ALLOWED_FILL_BARS: readonly FillBarCount[] = [2, 4, 8];
const FILL_DENSITIES: readonly FillDensityLevel[] = ['sparse', 'medium', 'dense'];

/** Convert beat-grid fill notes to the engine `createMidiClip` note shape. */
function fillNotesToEngine(
  notes: readonly FillNote[],
): Array<{ pitch: number; startBeat: number; durationBeats: number; velocity: number; channel: number }> {
  // FillNote positions are 1-indexed absolute beats; the engine clip wants
  // 0-based beats from the clip start.
  return notes.map((n) => ({
    pitch: n.pitch,
    startBeat: Math.max(0, n.startBeatAbs - 1),
    durationBeats: n.durationBeats,
    velocity: n.velocity,
    channel: 0,
  }));
}

/**
 * Best-effort: apply a role-derived Surge XT drum preset to a freshly-created
 * fill track. Returns the preset name on success, or null when no preset could
 * be applied (library missing / engine error). The caller gates on
 * `getRandomPreset` returning null BEFORE this is reached (so a missing library
 * fails the tool cleanly without leaving an orphan track); this function only
 * runs once a preset is in hand.
 */
async function applyPresetToTrack(
  engineTrackId: string,
  state: string,
): Promise<{ ok: true } | { ok: false; error: string; code?: ChainUnreadableCode }> {
  const engine = await getSharedEngine();
  // S-040: a FAILED read is not "no Surge XT" (loadPlugin always inserts).
  const slot = await lookupNamedPluginSlot(engine, engineTrackId, 'Surge XT');
  if (slot.kind === 'unreadable') {
    const error = chainUnreadableMessage(`track ${engineTrackId}`, 'Surge XT', slot.error);
    console.error(`[generate_fill] ${error}`);
    return { ok: false, code: CHAIN_UNREADABLE, error };
  }
  let pluginSearch = slot.search;
  if (slot.kind === 'absent') {
    const loadResult = await engine.loadPlugin(engineTrackId, 'Surge XT');
    if (!loadResult.ok) {
      return { ok: false, error: loadResult.error ?? 'failed to load Surge XT' };
    }
    pluginSearch = await getPluginIndexSafe(engine, engineTrackId, 'Surge XT');
    if (!pluginSearch.found) {
      return { ok: false, error: 'Surge XT loaded but not visible (engine plugin index stale)' };
    }
  }
  // the new patch moves every value — drop any latched relative-write origin
  const { invalidateParamCache } = await import('../services/plugin-host-mixins/instrument');
  invalidateParamCache(engineTrackId);
  const setStateResult = await engine.setPluginState(engineTrackId, pluginSearch.pluginIndex!, state);
  if (!setStateResult.ok) {
    return { ok: false, error: setStateResult.error ?? 'engine rejected preset state' };
  }
  return { ok: true };
}

/**
 * Flatten the clips returned by `getTrackMidiNotes` into a single note list.
 * The fill-tools transforms operate on the union of all clips' notes (a track
 * normally has one looped clip). Returns `[]` when there's no MIDI.
 */
function flattenClipNotes(clips: ReadonlyArray<{
  notes: ReadonlyArray<{ pitch: number; startBeat: number; durationBeats: number; velocity: number; channel: number }>;
}>): StutterNote[] {
  const out: StutterNote[] = [];
  for (const clip of clips) {
    for (const n of clip.notes) {
      out.push({
        pitch: n.pitch,
        startBeat: n.startBeat,
        durationBeats: n.durationBeats,
        velocity: n.velocity,
        channel: n.channel,
      });
    }
  }
  return out;
}

/** Span (in beats) the rewritten clip should cover for `count` transformed notes. */
function clipSpanBeats(notes: readonly StutterNote[]): number {
  let maxBeat = 0;
  for (const n of notes) maxBeat = Math.max(maxBeat, n.startBeat + n.durationBeats);
  // Round up to a whole bar (4 beats), minimum one bar.
  return Math.max(4, Math.ceil(maxBeat / 4) * 4);
}

// ---------------------------------------------------------------------------
// dsl_generate_fill
// ---------------------------------------------------------------------------

export const dsl_generate_fill: ToolDefinition = {
  name: 'dsl_generate_fill',
  cli: {
    command: 'generate fill',
    examples: [
      'sas generate fill',
      'sas run dsl_generate_fill -p family=snare-roll -p density=dense',
      'sas run dsl_generate_fill -p bars=2',
    ],
  },
  description: `Generate a programmed drum FILL and add it as a NEW drum track in the active scene. Non-destructive — existing tracks are untouched; the fill lands on its own sibling track.

WHEN TO USE: User wants a drum fill / build-up / ramp added ("add a snare roll", "throw in a kick build before the drop", "give me a fill", "add a crash hit"). Most useful in transition scenes but valid in any scene. The fill is deterministic per seed but varied across seeds, so re-running gives a fresh fill.
WHEN NOT TO USE: For fills built from the SAMPLED drum kit that follow its sounds and ROTATE one-per-loop on top of the groove (use plugin:@signalsandsorcery/drum-generator:drum_fills — this tool instead writes ONE static Surge-synth fill track). To generate a full drum groove (use dsl_generate_drums). To stutter/reverse an EXISTING part (use dsl_midi_stutter / dsl_midi_reverse). To change a track's sound (use dsl_shuffle_preset).
INPUTS: family="snare-roll"|"kick-ramp"|"kick-pulse"|"snare-build"|"hat-run"|"perc-fill"|"crash-hit"|"ghost-tease" (optional — random pick when omitted), density="sparse"|"medium"|"dense" (optional), bars=4 (optional, one of 2|4|8 — the fill length; defaults to 4), sceneId (optional — defaults to the active scene), seed (optional string — pass a stable value for a reproducible fill).
OUTPUTS: success → { changes: { track, trackId, fillFamily, bars } } and emits track:created + track:midi-written. Failure → structured remediation: 'no_project_bound' if no project; 'unsupported_value' for a bad family/density/bars or when no drum presets are installed; 'engine_unreachable' on engine/MIDI errors.`,
  inputSchema: {
    type: 'object',
    properties: {
      family: {
        type: 'string',
        description: `Fill family (optional). One of: ${FILL_FAMILIES.join(', ')}. Random when omitted.`,
      },
      density: {
        type: 'string',
        description: 'Fill density (optional): sparse | medium | dense. Random when omitted.',
      },
      bars: {
        type: 'number',
        description: 'Fill length in bars (optional): 2, 4, or 8. Defaults to 4.',
      },
      sceneId: {
        type: 'string',
        description: 'Engine scene id to add the fill track to (optional — defaults to the active scene).',
      },
      seed: {
        type: 'string',
        description: 'Optional stable seed for a reproducible fill. A fresh random seed is used when omitted.',
      },
    },
    required: [],
  },
  outputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Name of the new fill track.' },
      trackId: { type: 'string', description: 'Engine track id of the new fill track.' },
      fillFamily: { type: 'string', description: 'The fill family that was generated.' },
      bars: { type: 'number', description: 'Fill length in bars.' },
    },
    required: ['track', 'trackId', 'fillFamily', 'bars'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'generate_fill';

    // (1) Prereq gate — inline so the AST walker records ['project_bound'].
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    // (2) Validate inputs against the allowed sets.
    const familyRaw = params.family as string | undefined;
    if (familyRaw !== undefined && !FILL_FAMILIES.includes(familyRaw as FillFamily)) {
      const remediation = mkRemediation('unsupported_value', {
        reason: `'${familyRaw}' is not a valid fill family.`,
        fix: `Use one of: ${FILL_FAMILIES.join(', ')} (or omit for a random pick).`,
      });
      return {
        success: false,
        action,
        message: `Invalid fill family '${familyRaw}'`,
        error: 'Unsupported fill family',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    const densityRaw = params.density as string | undefined;
    if (densityRaw !== undefined && !FILL_DENSITIES.includes(densityRaw as FillDensityLevel)) {
      const remediation = mkRemediation('unsupported_value', {
        reason: `'${densityRaw}' is not a valid fill density.`,
        fix: `Use one of: ${FILL_DENSITIES.join(', ')} (or omit for a random pick).`,
      });
      return {
        success: false,
        action,
        message: `Invalid fill density '${densityRaw}'`,
        error: 'Unsupported fill density',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    let bars: FillBarCount = 4;
    if (params.bars !== undefined) {
      const n = Number(params.bars);
      if (!ALLOWED_FILL_BARS.includes(n as FillBarCount)) {
        const remediation = mkRemediation('unsupported_value', {
          reason: `bars=${params.bars} is not a supported fill length.`,
          fix: `Use one of: ${ALLOWED_FILL_BARS.join(', ')}.`,
        });
        return {
          success: false,
          action,
          message: `Invalid fill length '${params.bars}'`,
          error: 'Unsupported fill bar count',
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      bars = n as FillBarCount;
    }

    // (2a) S-346: an explicit scene selector resolves to one of this
    // project's scenes (by name or id). A raw id went straight to track
    // creation, so a deck clone's id put the fill INSIDE the clone, with a
    // scene-less row. Omitted → the active scene (a DB id).
    let selectedScene: { engineSceneId: string; dbSceneId: string } | null = null;
    if (typeof params.sceneId === 'string' && params.sceneId.trim() !== '') {
      const sceneCheck = await findSceneBySelector(params.sceneId, action);
      if (!sceneCheck.ok) return sceneCheck.errorResult;
      selectedScene = {
        engineSceneId: sceneCheck.sceneId,
        dbSceneId: sceneCheck.dbSceneId ?? sceneCheck.sceneName,
      };
    }

    try {
      // (2b) Resolve the target scene + its METER (Migration 078) before the
      // pattern is built — fills are qn-addressed, so the builders need the
      // scene's real bar length (6/8 bars are 3 qn, not 4). Best-effort:
      // unresolvable scenes fall back to 4/4 (the legacy math).
      const sceneId = selectedScene?.engineSceneId ?? projectGate.project.activeSceneId ?? undefined;
      let sceneTimeSignature = '4/4';
      if (sceneId && projectGate.project.id) {
        try {
          const dbSceneId = selectedScene?.dbSceneId ?? dbSceneIdFromAnyId(sceneId, projectGate.project.id);
          if (dbSceneId) {
            const tsResult = getSceneTimeSignature(dbSceneId);
            if (tsResult.success && tsResult.timeSignature && tryParseTimeSignature(tsResult.timeSignature)) {
              sceneTimeSignature = tsResult.timeSignature;
            }
          }
        } catch (meterErr) {
          console.warn('[generate_fill] Scene meter lookup failed; using 4/4:', meterErr);
        }
      }

      // (3) Decide the fill (deterministic per seed). No availableRoles
      // constraint — a manual fill picks any family; the preset layer below
      // backs whatever the decider chose.
      const seed = (params.seed as string | undefined) ?? `fill-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const decision: FillDecision = decideFill({
        seed,
        barCount: bars,
        family: familyRaw as FillFamily | undefined,
        density: densityRaw as FillDensityLevel | undefined,
      });
      if (!decision.enabled) {
        // Only reachable if availableRoles were passed with no drum role —
        // we don't, so this is a defensive guard.
        const remediation = mkRemediation('unsupported_value', {
          reason: 'No drum-capable fill family could be selected.',
          fix: 'Pass an explicit family (e.g. snare-roll).',
        });
        return {
          success: false,
          action,
          message: 'Could not select a fill',
          error: 'No eligible fill family',
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }

      const fill = buildFillMidi({
        family: decision.family,
        // Inject the scene meter into the decided params — the decider's
        // RNG draws stay byte-stable (meter is not a drawn axis).
        params: { ...decision.params, timeSignature: sceneTimeSignature },
      });
      if (fill.notes.length === 0) return noNotes(action, FILL_EMPTY, FILL_AGAIN);
      const role = decision.targetRoleFamily; // 'kicks' | 'snares' | 'hats' | 'perc' | 'cymbals'

      // (4) Pick a drum preset BEFORE creating the track so a missing preset
      // library fails cleanly (no orphan track). buildPresetCategory maps the
      // role to a Surge XT category (kicks/snares are non-split → stay as-is).
      const presetCategory = buildPresetCategory(role, fill.notes.map((n) => n.pitch));
      const preset = await enginePresetService.getRandomPreset(presetCategory);
      if (!preset) {
        const remediation = mkRemediation('unsupported_value', {
          reason: `No Surge XT drum presets are installed for category '${presetCategory}'.`,
          fix: 'Verify the Surge XT preset library is staged under resources/.',
        });
        return {
          success: false,
          action,
          message: `No drum preset available for a ${role} fill`,
          error: 'No drum presets installed',
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }

      // (5) Create the NEW sibling drum track in the target scene (sceneId
      // resolved in step 2b alongside the meter).
      const fillName = `Fill (${decision.family})`;
      const created = await createTrackWithEngine({
        name: fillName,
        role,
        engineSceneId: sceneId,
        ...(selectedScene ? { sceneId: selectedScene.dbSceneId } : {}),
      });
      const engineTrackId = created.engineTrackId;

      // (6) Apply the preset; (7) write the fill MIDI. On any failure after
      // track creation, delete the just-created track to avoid an orphan.
      try {
        const presetApply = await applyPresetToTrack(engineTrackId, preset.state);
        if (!presetApply.ok) {
          if (presetApply.code === CHAIN_UNREADABLE) throw new ChainUnreadableError(presetApply.error);
          throw new Error(`Failed to apply drum preset: ${presetApply.error}`);
        }

        const engine = await getSharedEngine();
        const tempoResult = await engine.transportGetBPM();
        const tempo = tempoResult.ok && typeof tempoResult.data === 'number' ? tempoResult.data : 120;
        // Container span = bars × the SCENE meter's bar length (Migration 078).
        const endTime = barsToSeconds(bars, tempo, sceneTimeSignature);
        const engineNotes = fillNotesToEngine(fill.notes);
        const clipResult = await engine.createMidiClip(engineTrackId, 0, endTime, tempo, engineNotes);
        if (!clipResult.ok) {
          throw new Error(`Failed to write fill MIDI: ${clipResult.error ?? 'unknown'}`);
        }

        scheduleProjectSave(engine);
      } catch (innerError: unknown) {
        // Roll back the orphan track.
        try {
          const engine = await getSharedEngine();
          await engine.deleteTrack(engineTrackId);
          // (Its music-DB row lived in the retired legacy DB, D-672: nothing to delete there.)
        } catch (cleanupError) {
          console.warn(`[generate_fill] Orphan cleanup failed for ${engineTrackId}:`, cleanupError);
        }
        const msg = innerError instanceof Error ? innerError.message : String(innerError);
        // S-040: an unread chain carries its typed code (the track was rolled back).
        const unreadable = innerError instanceof ChainUnreadableError;
        const remediation = unreadable
          ? chainUnreadableRemediation(msg)
          : mkRemediation('engine_unreachable', {
              reason: msg,
              fix: 'Check the audio engine is running and retry.',
            });
        return {
          success: false,
          action,
          message: 'Failed to build the fill track',
          error: unreadable ? CHAIN_UNREADABLE : msg,
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }

      return {
        success: true,
        action,
        message: `Added a ${decision.family} fill (${bars} bars) on new track '${created.trackName}'`,
        changes: {
          track: created.trackName,
          trackId: engineTrackId,
          fillFamily: decision.family,
          density: decision.params.densityLevel,
          bars,
          presetName: preset.name,
          presetCategory: preset.category ?? presetCategory,
          noteCount: fill.notes.length,
        },
        events: [
          makeDomainEvent('track:created', {
            sceneId: sceneId ?? '',
            trackId: engineTrackId,
            engineTrackId,
            role,
            displayName: created.trackName,
            kind: 'synth',
          }),
          makeDomainEvent('track:midi-written', {
            trackId: engineTrackId,
            noteCount: fill.notes.length,
          }),
        ],
        nextSteps: [
          {
            description: 'Re-roll the fill (different family/feel)',
            cli: 'sas run dsl_generate_fill',
            mcp: { tool: 'dsl_generate_fill', args: {} },
            priority: 'primary',
          },
          {
            description: 'Shuffle the drum sound on the fill track',
            cli: `sas run dsl_shuffle_preset -p track=${engineTrackId}`,
            mcp: { tool: 'dsl_shuffle_preset', args: { track: engineTrackId } },
            priority: 'secondary',
          },
          {
            description: 'Add effects to the fill track',
            cli: `sas run rack_apply_random_fx -p trackId=${engineTrackId}`,
            mcp: { tool: 'rack_apply_random_fx', args: { trackId: engineTrackId } },
            priority: 'secondary',
          },
        ],
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      const remediation = mkRemediation('engine_unreachable', { reason: msg });
      return {
        success: false,
        action,
        message: 'Failed to generate fill',
        error: msg,
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// Shared stutter/reverse handler core
// ---------------------------------------------------------------------------

export type RatchetMode = 'stutter' | 'reverse';

/** The legacy success reply of dsl_midi_stutter / dsl_midi_reverse (shared with the core route, S-639 B5). */
export function ratchetSuccess(
  mode: RatchetMode,
  action: string,
  engineTrackId: string,
  trackName: string,
  notesBefore: number,
  notesAfter: number,
  windowBeats: number,
  repeats: number,
): OperationResult {
  return {
    success: true,
    action,
    message: `${mode === 'stutter' ? 'Stuttered' : 'Reversed'} '${trackName}' (${notesBefore} → ${notesAfter} notes, ${windowBeats}-beat window)`,
    changes: {
      track: trackName,
      trackId: engineTrackId,
      mode,
      windowBeats,
      ...(mode === 'stutter' ? { repeats } : {}),
      notesBefore,
      notesAfter,
    },
    events: [
      makeDomainEvent('track:midi-written', {
        trackId: engineTrackId,
        noteCount: notesAfter,
      }),
    ],
    nextSteps: [
      {
        description: 'Undo this edit (restore the previous sound from history)',
        cli: `sas run dsl_sound_restore -p track=${engineTrackId}`,
        mcp: { tool: 'dsl_sound_restore', args: { track: engineTrackId } },
        priority: 'primary',
      },
      {
        description: mode === 'stutter'
          ? 'Re-stutter with a different window/repeats'
          : 'Reverse again (back to original)',
        cli: mode === 'stutter'
          ? `sas run dsl_midi_stutter -p track=${engineTrackId} -p windowBeats=0.5 -p repeats=4`
          : `sas run dsl_midi_reverse -p track=${engineTrackId} -p windowBeats=${windowBeats}`,
        mcp: mode === 'stutter'
          ? { tool: 'dsl_midi_stutter', args: { track: engineTrackId, windowBeats: 0.5, repeats: 4 } }
          : { tool: 'dsl_midi_reverse', args: { track: engineTrackId, windowBeats } },
        priority: 'secondary',
      },
    ],
  };
}

/**
 * Shared body for dsl_midi_stutter / dsl_midi_reverse. NOT called with the
 * prereq helpers (those stay inline in each tool's handler for the AST
 * walker); this only runs AFTER both gates have passed, with the resolved
 * engine track id in hand.
 */
async function applyRatchet(
  mode: RatchetMode,
  action: string,
  engineTrackId: string,
  trackName: string,
  projectId: string,
  windowBeats: number,
  repeats: number,
): Promise<OperationResult> {
  // S-639 B5: on a core project (the registry's shared route) the notes are the document's (core/core-midi-transform.ts)
  if (isCoreSharedRoute(mode === 'stutter' ? 'dsl_midi_stutter' : 'dsl_midi_reverse')) {
    const { coreApplyRatchet } = await import('./core/core-midi-transform');
    return coreApplyRatchet(mode, action, engineTrackId, trackName, windowBeats, repeats);
  }
  const engine = await getSharedEngine();

  // Read the track's live MIDI from the engine.
  const midiResult = await engine.getTrackMidiNotes(engineTrackId);
  if (!midiResult.ok || !midiResult.data) {
    const remediation = mkRemediation('engine_unreachable', {
      reason: `Failed to read MIDI from '${trackName}': ${midiResult.error ?? 'engine did not respond'}.`,
    });
    return {
      success: false,
      action,
      message: 'Failed to read track MIDI',
      error: midiResult.error ?? 'Engine unreachable',
      remediation,
      suggestion: remediationToSuggestion(remediation),
    };
  }

  const notes = flattenClipNotes(midiResult.data.clips);
  if (notes.length === 0) {
    const remediation = mkRemediation('validation_failed', {
      reason: `Track '${trackName}' has no MIDI notes to ${mode}. (Sample/audio tracks aren't supported by this tool.)`,
      fix: 'Generate MIDI for this track first, or pick a track that already has notes.',
      cli: `sas run dsl_generate_midi -p track=${engineTrackId} -p description=<style>`,
      mcp: { tool: 'dsl_generate_midi', args: { track: engineTrackId } },
    });
    return {
      success: false,
      action,
      message: `No MIDI to ${mode} on '${trackName}'`,
      error: 'Track has no MIDI',
      remediation,
      suggestion: remediationToSuggestion(remediation),
    };
  }

  // Transform.
  const transformed = mode === 'stutter'
    ? stutterNotes(notes, windowBeats, repeats)
    : reverseNotes(notes, windowBeats);
  if (transformed.length === 0) return noNotes(action, mode === 'stutter' ? NOTHING_TO_REPEAT : NO_NOTES_LEFT, WINDOW_AGAIN);

  // Write back. Clip span derives from the transformed content; tempo from the
  // engine so the clip length is correct.
  const tempoResult = await engine.transportGetBPM();
  const tempo = tempoResult.ok && typeof tempoResult.data === 'number' ? tempoResult.data : 120;
  const spanBeats = clipSpanBeats(transformed);
  const endTime = (spanBeats * 60) / tempo;
  const engineNotes = transformed.map((n) => ({
    pitch: n.pitch,
    startBeat: n.startBeat,
    durationBeats: n.durationBeats,
    velocity: n.velocity,
    channel: n.channel ?? 0,
  }));

  // createMidiClip clears existing clips on the track first (per the engine
  // contract used by writeMidiClip), so this replaces the part in place.
  const clearResult = await engine.clearMidiClips(engineTrackId);
  if (!clearResult.ok) {
    console.warn(`[${action}] clearMidiClips warned: ${clearResult.error}`);
  }
  const clipResult = await engine.createMidiClip(engineTrackId, 0, endTime, tempo, engineNotes);
  if (!clipResult.ok) {
    const remediation = mkRemediation('engine_unreachable', {
      reason: `Failed to write the ${mode}ed MIDI back to '${trackName}': ${clipResult.error ?? 'unknown'}.`,
    });
    return {
      success: false,
      action,
      message: `Failed to write ${mode}ed MIDI`,
      error: clipResult.error ?? 'Engine unreachable',
      remediation,
      suggestion: remediationToSuggestion(remediation),
    };
  }

  scheduleProjectSave(engine);

  // (The sound-history write went through the track's retired music-DB row, D-672: it never recorded here.)

  return ratchetSuccess(mode, action, engineTrackId, trackName, notes.length, transformed.length, windowBeats, repeats);
}

// ---------------------------------------------------------------------------
// dsl_midi_stutter
// ---------------------------------------------------------------------------

export const dsl_midi_stutter: ToolDefinition = {
  name: 'dsl_midi_stutter',
  cli: {
    command: 'midi stutter',
    examples: [
      'sas midi stutter --track Snare',
      'sas run dsl_midi_stutter -p track=Lead -p windowBeats=1 -p repeats=4',
    ],
  },
  description: `Stutter (ratchet) a track's MIDI in place: each beat-window's leading slice is repeated N times, the MIDI analogue of a glitch/ratchet roll. MIDI-only (synth + drum tracks). Undoable via sound history.

WHEN TO USE: User wants a glitchy ratchet / beat-repeat on an existing part ("stutter the snare", "ratchet the hats", "make the lead glitch", "add a roll on the last beat"). Most useful in transition scenes for build-ups, but valid anywhere.
WHEN NOT TO USE: For sample/audio tracks (this is MIDI-only — audio stutter is not supported). To reverse a part (use dsl_midi_reverse). To add a NEW fill track (use dsl_generate_fill).
INPUTS: track="Snare" (name, GUID, or engine id — required), windowBeats=1 (optional, the window each ratchet covers, default 1 beat), repeats=4 (optional, how many times to repeat per window, default 4).
OUTPUTS: success → { changes: { track, trackId, windowBeats, repeats, notesBefore, notesAfter } } and emits track:midi-written. Failure → remediation: 'no_project_bound'; 'track_not_found' / 'clarification_needed' if the selector doesn't resolve; 'validation_failed' if the track has no MIDI (e.g. a sample track); 'engine_unreachable' on engine errors.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        aliases: ['trackId', 'trackGuid'],
        description: 'Track selector (name, GUID, or engine id).',
      },
      windowBeats: {
        type: 'number',
        description: 'Window length in beats that each ratchet covers (default 1). Smaller = faster ratchet.',
      },
      repeats: {
        type: 'number',
        description: 'How many times to repeat the window leading slice (default 4, min 1).',
      },
    },
    required: ['track'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track name that was stuttered.' },
      trackId: { type: 'string', description: 'Engine track id.' },
      windowBeats: { type: 'number', description: 'Window length used.' },
      repeats: { type: 'number', description: 'Repeat count used.' },
      notesBefore: { type: 'number', description: 'Note count before the transform.' },
      notesAfter: { type: 'number', description: 'Note count after the transform.' },
    },
    required: ['track', 'trackId', 'windowBeats', 'repeats'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'midi_stutter';
    const trackSelector = (params.track as string | undefined) ?? '';

    // (1) Prereq gates — inline so the AST walker records
    //     ['project_bound', 'track_exists'].
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(trackSelector, action);
    if (!trackGate.ok) return trackGate.errorResult;

    // (2) Validate the numeric knobs.
    const windowBeats = params.windowBeats !== undefined ? Number(params.windowBeats) : 1;
    const repeats = params.repeats !== undefined ? Number(params.repeats) : 4;
    if (!Number.isFinite(windowBeats) || windowBeats <= 0) {
      const remediation = mkRemediation('unsupported_value', {
        reason: `windowBeats must be a positive number — got ${params.windowBeats}.`,
        fix: 'Use a positive beat value, e.g. 1 (one beat) or 0.5 (half-beat).',
      });
      return {
        success: false,
        action,
        message: 'Invalid windowBeats',
        error: 'windowBeats must be > 0',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }
    if (!Number.isFinite(repeats) || repeats < 1) {
      const remediation = mkRemediation('unsupported_value', {
        reason: `repeats must be a number >= 1 — got ${params.repeats}.`,
        fix: 'Use 2, 3, 4, … for the ratchet count.',
      });
      return {
        success: false,
        action,
        message: 'Invalid repeats',
        error: 'repeats must be >= 1',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    return applyRatchet(
      'stutter',
      action,
      trackGate.trackId,
      trackGate.trackName,
      projectGate.project.id,
      windowBeats,
      Math.floor(repeats),
    );
  },
};

// ---------------------------------------------------------------------------
// dsl_midi_reverse
// ---------------------------------------------------------------------------

export const dsl_midi_reverse: ToolDefinition = {
  name: 'dsl_midi_reverse',
  cli: {
    command: 'midi reverse',
    examples: [
      'sas midi reverse --track Lead',
      'sas run dsl_midi_reverse -p track=Snare -p windowBeats=4',
    ],
  },
  description: `Reverse a track's MIDI rhythm in place: note start-times are mirrored within each window, so a part plays back-to-front. MIDI-only (synth + drum tracks). Undoable via sound history.

WHEN TO USE: User wants a part reversed / played backwards ("reverse the lead", "play the snare pattern backwards", "mirror the riff before the drop"). Pairs well with dsl_midi_stutter for transition build-ups. Reversing twice with the same window returns the original.
WHEN NOT TO USE: For sample/audio tracks (MIDI-only — audio reverse is not supported). To ratchet/repeat a part (use dsl_midi_stutter). To add a NEW fill track (use dsl_generate_fill).
INPUTS: track="Lead" (name, GUID, or engine id — required), windowBeats=4 (optional, the window each reverse is computed within, default 4 beats = one bar). A whole-clip reverse uses a large window (e.g. the clip's bar count × 4).
OUTPUTS: success → { changes: { track, trackId, windowBeats, notesBefore, notesAfter } } and emits track:midi-written. Failure → remediation: 'no_project_bound'; 'track_not_found' / 'clarification_needed' if the selector doesn't resolve; 'validation_failed' if the track has no MIDI; 'engine_unreachable' on engine errors.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        aliases: ['trackId', 'trackGuid'],
        description: 'Track selector (name, GUID, or engine id).',
      },
      windowBeats: {
        type: 'number',
        description: 'Window length in beats the reverse is computed within (default 4 = one bar).',
      },
    },
    required: ['track'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track name that was reversed.' },
      trackId: { type: 'string', description: 'Engine track id.' },
      windowBeats: { type: 'number', description: 'Window length used.' },
      notesBefore: { type: 'number', description: 'Note count before the transform.' },
      notesAfter: { type: 'number', description: 'Note count after the transform.' },
    },
    required: ['track', 'trackId', 'windowBeats'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'midi_reverse';
    const trackSelector = (params.track as string | undefined) ?? '';

    // (1) Prereq gates — inline so the AST walker records
    //     ['project_bound', 'track_exists'].
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(trackSelector, action);
    if (!trackGate.ok) return trackGate.errorResult;

    // (2) Validate the window.
    const windowBeats = params.windowBeats !== undefined ? Number(params.windowBeats) : 4;
    if (!Number.isFinite(windowBeats) || windowBeats <= 0) {
      const remediation = mkRemediation('unsupported_value', {
        reason: `windowBeats must be a positive number — got ${params.windowBeats}.`,
        fix: 'Use a positive beat value, e.g. 4 (one bar) or 1 (one beat).',
      });
      return {
        success: false,
        action,
        message: 'Invalid windowBeats',
        error: 'windowBeats must be > 0',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    return applyRatchet(
      'reverse',
      action,
      trackGate.trackId,
      trackGate.trackName,
      projectGate.project.id,
      windowBeats,
      1,
    );
  },
};

export const fillTools: ToolDefinition[] = [
  dsl_generate_fill,
  dsl_midi_stutter,
  dsl_midi_reverse,
];
