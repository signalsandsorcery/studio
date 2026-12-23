/**
 * Transition Designer agent tools (Phase T).
 *
 * Agent twins of the per-panel Transition Designer flows: crossfade pairs
 * (same-plugin pairing, shared inpainted bridge MIDI, dual copied sounds,
 * equal-power volume automation), orphan fades (one-empty-endpoint inpaint),
 * loops audio transitions (crossfade/fade/stutter/chopped/delay), and safe
 * removal. Orchestration lives in
 * `src/main/services/transition-designer-service.ts`; these definitions own
 * the gates, selector resolution, validation matrix, and envelopes.
 *
 * All three are PROJECT-scoped (they span from/target/transition scenes —
 * AUTO_BIND_SCENE_ID would wrongly rebind) and deferred (reached via
 * tool_search / chat promotion). None are `irreversible` — checkpoint/undo
 * covers them, and transition_remove itself is the designed inverse.
 */

import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import type { RemediationCategory } from '../../shared/types/tool-result';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { startAsyncJob } from '../services/async-job-helper';
import {
  requireProjectAsync,
  requireTransitionNotRendering,
  findSceneBySelector,
} from './lib/prerequisites';
import { MAX_TRACKS_PER_FAMILY } from '../services/transition-designer-service';

// ---------------------------------------------------------------------------
// Shared envelope + resolution helpers
// ---------------------------------------------------------------------------

function fail(
  action: string,
  category: RemediationCategory,
  message: string,
  opts?: {
    error?: string;
    fix?: string;
    cli?: string;
    mcp?: { tool: string; args: Record<string, unknown> };
    changes?: Record<string, unknown>;
    clarification?: OperationResult['clarification'];
  },
): OperationResult {
  const remediation = mkRemediation(category, {
    reason: message,
    ...(opts?.fix ? { fix: opts.fix } : {}),
    ...(opts?.cli ? { cli: opts.cli } : {}),
    ...(opts?.mcp ? { mcp: opts.mcp } : {}),
  });
  return {
    success: false,
    action,
    message,
    error: opts?.error ?? message,
    remediation,
    suggestion: remediationToSuggestion(remediation),
    ...(opts?.clarification ? { clarification: opts.clarification } : {}),
    ...(opts?.changes ? { changes: opts.changes } : {}),
  };
}

// ---------------------------------------------------------------------------
// transition_add_crossfade
// ---------------------------------------------------------------------------

export const transition_add_crossfade: ToolDefinition = {
  name: 'transition_add_crossfade',
  scope: 'project',
  deferLoading: true,
  // Async job — events ride the TERMINAL payload (the registry exempts the
  // immediate { jobId } envelope from the event-contract check).
  emits: ['track:created'],
  cli: {
    command: 'transition add-crossfade',
    examples: [
      'sas run transition_add_crossfade -p originTrack=Bass -p targetTrack=Bass',
      'sas run transition_add_crossfade -p transitionScene="Verse → Drop" -p originTrack=Pad -p targetTrack=Strings -p sliderPos=0.3',
    ],
  },
  description: `Create a CROSSFADE PAIR inside a transition scene — the agent twin of the Transition Designer's ⇄ board. Picks one track from the FROM scene and one from the TO scene (same panel family), then: for synth/drum/instrument sources it generates ONE shared bridge clip via MIDI inpainting (morphs the origin pattern into the target pattern across the transition bars), deep-copies each source's sound onto its own new layer track, and applies equal-power volume automation (origin fades OUT, target fades IN); for loops sources it places both fitted loops with the same curves (no MIDI). Both layers persist panel-visible crossfade metadata, so the UI groups them as a pair.

WHEN TO USE: After create_transition_scene, when the user wants the transition to musically hand off a part ("crossfade the basses", "morph the verse pad into the drop strings", "blend the two drum grooves"). This is the primary way to fill a transition with content.
WHEN NOT TO USE: For a track that exists on only ONE side (no counterpart), use transition_add_fade. To create the transition scene itself, use create_transition_scene. To undo a pair, use transition_remove (NOT dsl_track_delete — that strands metadata and loop rows).
CONSTRAINTS: Origin and target must belong to the SAME family (synth↔synth, drum↔drum, instrument↔instrument, loops↔loops). Each source track can be consumed by only ONE crossfade/fade per transition ("used once"). Max ${MAX_TRACKS_PER_FAMILY} tracks per family in the transition scene. The SOURCE scene's time signature must match the transition's (the transition carries the TARGET scene's meter) — cross-meter sources are refused because copied MIDI cannot be time-remapped yet; use transition_add_fade on target-side content instead.
INPUTS: originTrack (required — selector resolved ONLY in the FROM scene's pools: name, role phrase, DB id, or engine id), targetTrack (required — resolved ONLY in the TO scene), transitionScene (optional — selector; defaults to the active scene when it is a transition, else the project's single transition; multiple → clarification), sliderPos (optional 0..1, default 0.5 — WHERE in time the equal-power crossover sits; also lands the panel fader there).
OUTPUTS: immediate → { changes: { jobId, status } } (async job — MIDI families call the LLM, typically 10-60s). Completion (via wait_for_job) → { changes: { groupId, family, originLayer, targetLayer, noteCount, transitionSceneId } } and emits track:created for both layers. Failures → remediation: 'unsupported_value' (not a transition / cross-family pair / source already used / cross-meter source scene), 'clarification_needed' (ambiguous selector or multiple transitions, with concrete ids), 'track_not_found' (+ pool listings in changes), 'validation_failed' (sliderPos / track ceiling).`,
  inputSchema: {
    type: 'object',
    properties: {
      originTrack: {
        type: 'string',
        description: "Track in the transition's FROM scene (name, role phrase, DB id, or engine id).",
      },
      targetTrack: {
        type: 'string',
        description: "Track in the transition's TO scene (same family as originTrack).",
      },
      transitionScene: {
        type: 'string',
        description: 'Transition scene selector. Optional — defaults to the active transition, else the single transition in the project.',
      },
      sliderPos: {
        type: 'number',
        description: 'Crossover position 0..1 (0 = hand off early, 1 = hold the origin late). Default 0.5.',
      },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional jobIds this crossfade depends on. Queues until every dependency completes.',
      },
    },
    required: ['originTrack', 'targetTrack'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      jobId: { type: 'string', description: 'Async job id — poll with get_job_status or block with wait_for_job.' },
      groupId: { type: 'string', description: 'Crossfade pair group id (terminal payload; = origin layer DB id).' },
      family: { type: 'string', description: 'Panel family of the pair (synth / drum / instrument / loops).' },
    },
    required: ['jobId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'transition_add_crossfade';

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const projectId = projectGate.project.id;

    const renderGate = await requireTransitionNotRendering(action);
    if (!renderGate.ok) return renderGate.errorResult;

    const sliderPosRaw = params.sliderPos;
    const sliderPos = sliderPosRaw === undefined ? 0.5 : Number(sliderPosRaw);
    if (!Number.isFinite(sliderPos) || sliderPos < 0 || sliderPos > 1) {
      return fail(action, 'validation_failed', `sliderPos must be a number between 0 and 1 — got ${String(sliderPosRaw)}.`, {
        fix: 'Pass sliderPos between 0 and 1, or omit it for the centered default (0.5).',
      });
    }

    const retryArgs: Record<string, unknown> = {
      originTrack: String(params.originTrack ?? ''),
      targetTrack: String(params.targetTrack ?? ''),
    };

    // Transition scene: explicit selector resolves through the shared scene
    // resolver (direct call — AST prereq walker); the rest is DB narrowing.
    let explicit: { dbSceneId: string | null; label: string } | null = null;
    const explicitSelector = typeof params.transitionScene === 'string' ? params.transitionScene.trim() : '';
    if (explicitSelector) {
      const sceneGate = await findSceneBySelector(explicitSelector, action);
      if (!sceneGate.ok) return sceneGate.errorResult;
      explicit = {
        dbSceneId: sceneGate.dbSceneId ?? null,
        label: sceneGate.displayName ?? sceneGate.sceneName,
      };
    }
    // Which transition, and its pools, were the retired music DB's (D-672); the tool is core-routed on a core project.
    // The refusal is the job's: the definition keeps its async-job shape, which the tool manifest reads (asyncJob).
    return startAsyncJob(
      {
        toolName: action,
        metadata: { projectId, sceneId: explicit?.dbSceneId ?? projectGate.project.activeSceneId ?? null },
        etaSeconds: { min: 10, max: 120 },
        blockingDownstream: ['play_scene', 'export_audio'],
        resultLabel: 'transition crossfade',
      },
      async () => {
        throw new LegacyDatabaseRetiredError(`${action}: ${explicit?.label ?? 'the active transition'} (${JSON.stringify(retryArgs)})`);
      },
    );
  },
};

// ---------------------------------------------------------------------------
// transition_add_fade
// ---------------------------------------------------------------------------

export const transition_add_fade: ToolDefinition = {
  name: 'transition_add_fade',
  scope: 'project',
  deferLoading: true,
  // Async job — events ride the TERMINAL payload.
  emits: ['track:created'],
  cli: {
    command: 'transition add-fade',
    examples: [
      'sas run transition_add_fade -p track=Pad',
      'sas run transition_add_fade -p track=Arp -p direction=in -p gesture=build',
      'sas run transition_add_fade -p track="drum loop" -p direction=out -p effect=stutter',
    ],
  },
  description: `Add an ORPHAN FADE to a transition scene — for a track that exists on only ONE side of the transition (no same-family counterpart to crossfade with). Creates one new layer track seeded from the source: synth/drum/instrument sources get a one-empty-endpoint MIDI inpaint (fade-out dissolves the origin pattern toward silence; fade-in grows from silence into the target pattern) plus the source's copied sound; loops sources place the fitted loop, optionally re-rendered with an audio effect. A one-sided volume curve (or a flat 'build' where the notes carry the fade) is applied, and panel-visible fade metadata is persisted.

WHEN TO USE: "fade out the verse pad over the transition", "bring the drop's arp in gradually", "stutter the drum loop into the next scene". Use for leftovers after transition_add_crossfade has paired the tracks that exist on both sides.
WHEN NOT TO USE: When a same-family counterpart exists on the other side, prefer transition_add_crossfade (a real handoff sounds better than two independent fades). To remove a fade, use transition_remove.
CONSTRAINTS: effect other than 'fade' (stutter / chopped / delay / filter / tape-stop) is LOOPS-ONLY — MIDI tracks reject it with unsupported_value. Each source can be consumed once per transition. Max ${MAX_TRACKS_PER_FAMILY} tracks per family.
INPUTS: track (required — selector; searched in the FROM scene's pools for direction=out, the TO scene's for direction=in, BOTH for auto), direction ('in' | 'out' | 'auto', default auto: from-only→out, to-only→in, found in both→clarification with the two options), gesture ('volume' | 'build' | 'auto', default auto: textural roles like pads→volume ramp, articulated roles→build where the MIDI carries the fade; loops always volume), effect ('fade' | 'stutter' | 'chopped' | 'delay' | 'filter', default fade; loops only beyond 'fade' — stutter/chopped re-render the loop's audio offline, delay adds a delay-throw FX, filter bakes a click-free highpass sweep tied to the direction: out = 20→2400 Hz climb, in = 2400→20 Hz descent, tape-stop bakes a varispeed ramp: out = tape-stop over the final bar, in = tape-start across the first bar), transitionScene (optional selector, same defaulting as transition_add_crossfade), sliderPos (optional 0..1, default 0.5 — where the fade midpoint sits).
OUTPUTS: immediate → { changes: { jobId, status } } (async job). Completion (via wait_for_job) → { changes: { family, direction, gesture, effect, layer, noteCount, transitionSceneId } } and emits track:created. Failures → 'unsupported_value' (MIDI + audio effect / used source / not a transition), 'clarification_needed' (both-scene hit on auto direction; ambiguous selector), 'track_not_found' (+ pool listing), 'validation_failed' (sliderPos / ceiling).`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        description: 'Source track selector (name, role phrase, DB id, or engine id) from the from/to scene.',
      },
      direction: {
        type: 'string',
        enum: ['in', 'out', 'auto'],
        description: "Fade direction. 'out' = origin-only track leaving (source resolved in the FROM scene); 'in' = target-only track entering (TO scene); 'auto' derives it from which scene has the track.",
      },
      gesture: {
        type: 'string',
        enum: ['volume', 'build', 'auto'],
        description: "How the fade is shaped: 'volume' = level ramp, 'build' = the MIDI carries the fade (level stays flat). 'auto' picks by role (textural→volume, articulated→build). Loops always use 'volume'.",
      },
      effect: {
        type: 'string',
        enum: ['fade', 'stutter', 'chopped', 'delay', 'filter', 'tape-stop'],
        description: "Loops-only audio variant: 'stutter'/'chopped' re-render the loop, 'delay' bakes a feedback-echo throw. Default 'fade' (plain ramp; the only value valid for MIDI tracks).",
      },
      transitionScene: {
        type: 'string',
        description: 'Transition scene selector. Optional — defaults to the active transition, else the single transition in the project.',
      },
      sliderPos: {
        type: 'number',
        description: 'Fade midpoint position 0..1. Default 0.5.',
      },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional jobIds this fade depends on.',
      },
    },
    required: ['track'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      jobId: { type: 'string', description: 'Async job id — poll with get_job_status or block with wait_for_job.' },
      direction: { type: 'string', description: "Resolved fade direction ('in' | 'out') in the terminal payload." },
      gesture: { type: 'string', description: "Resolved gesture ('volume' | 'build') in the terminal payload." },
    },
    required: ['jobId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'transition_add_fade';

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const projectId = projectGate.project.id;

    const renderGate = await requireTransitionNotRendering(action);
    if (!renderGate.ok) return renderGate.errorResult;

    const directionRaw = String(params.direction ?? 'auto');
    if (!['in', 'out', 'auto'].includes(directionRaw)) {
      return fail(action, 'validation_failed', `direction must be 'in', 'out', or 'auto' — got '${directionRaw}'.`);
    }
    const gestureRaw = String(params.gesture ?? 'auto');
    if (!['volume', 'build', 'auto'].includes(gestureRaw)) {
      return fail(action, 'validation_failed', `gesture must be 'volume', 'build', or 'auto' — got '${gestureRaw}'.`);
    }
    const effectRaw = String(params.effect ?? 'fade');
    if (!['fade', 'stutter', 'chopped', 'delay', 'filter', 'tape-stop'].includes(effectRaw)) {
      return fail(action, 'validation_failed', `effect must be 'fade', 'stutter', 'chopped', 'delay', 'filter', or 'tape-stop' — got '${effectRaw}'.`);
    }
    const effect = effectRaw as 'fade' | 'stutter' | 'chopped' | 'delay' | 'filter' | 'tape-stop';

    const sliderPosRaw = params.sliderPos;
    const sliderPos = sliderPosRaw === undefined ? 0.5 : Number(sliderPosRaw);
    if (!Number.isFinite(sliderPos) || sliderPos < 0 || sliderPos > 1) {
      return fail(action, 'validation_failed', `sliderPos must be a number between 0 and 1 — got ${String(sliderPosRaw)}.`, {
        fix: 'Pass sliderPos between 0 and 1, or omit it for the centered default (0.5).',
      });
    }

    const retryArgs: Record<string, unknown> = { track: String(params.track ?? '') };
    if (directionRaw !== 'auto') retryArgs.direction = directionRaw;
    if (gestureRaw !== 'auto') retryArgs.gesture = gestureRaw;
    if (effect !== 'fade') retryArgs.effect = effect;

    let explicit: { dbSceneId: string | null; label: string } | null = null;
    const explicitSelector = typeof params.transitionScene === 'string' ? params.transitionScene.trim() : '';
    if (explicitSelector) {
      const sceneGate = await findSceneBySelector(explicitSelector, action);
      if (!sceneGate.ok) return sceneGate.errorResult;
      explicit = {
        dbSceneId: sceneGate.dbSceneId ?? null,
        label: sceneGate.displayName ?? sceneGate.sceneName,
      };
    }
    // Which transition, and its pools, were the retired music DB's (D-672); the tool is core-routed on a core project.
    // The refusal is the job's: the definition keeps its async-job shape, which the tool manifest reads (asyncJob).
    return startAsyncJob(
      {
        toolName: action,
        metadata: { projectId, sceneId: explicit?.dbSceneId ?? projectGate.project.activeSceneId ?? null },
        etaSeconds: { min: 10, max: 120 },
        blockingDownstream: ['play_scene', 'export_audio'],
        resultLabel: 'transition fade',
      },
      async () => {
        throw new LegacyDatabaseRetiredError(`${action}: ${explicit?.label ?? 'the active transition'} (${JSON.stringify(retryArgs)})`);
      },
    );
  },
};

// ---------------------------------------------------------------------------
// transition_remove
// ---------------------------------------------------------------------------

export const transition_remove: ToolDefinition = {
  name: 'transition_remove',
  scope: 'project',
  deferLoading: true,
  emits: ['track:deleted'],
  cli: {
    command: 'transition remove',
    examples: [
      'sas run transition_remove -p target=<groupId>',
      'sas run transition_remove -p target="Bass (xf out)"',
      'sas run transition_remove -p transitionScene="Verse → Drop" -p target=<fadeTrackDbId>',
    ],
  },
  description: `Remove a crossfade pair or fade from a transition scene — deletes the member layer track(s) from the engine AND the correct database table AND the panel metadata keys, freeing the consumed source tracks for re-pairing.

WHEN TO USE: "undo that crossfade", "remove the pad fade", "free up the bass so I can pair it differently". Also the required first step when a pool track is rejected as already-used.
WHEN NOT TO USE: Do NOT use dsl_track_delete on crossfade/fade layers — loop layers live in a different table (it would orphan them) and the leftover metadata would permanently exclude the source tracks from the designer pools. To delete the whole transition scene, use scene_delete.
INPUTS: target (required — a crossfade groupId, a fade track DB id, or a member-layer selector by name/id; removing EITHER member of a pair removes BOTH), transitionScene (optional selector, same defaulting as transition_add_crossfade).
OUTPUTS: success → { changes: { removed: 'crossfade'|'fade', groupId?, removedTrackDbIds, freedSourceDbIds, family } } and emits track:deleted per removed layer, with nextSteps → transition_add_crossfade to re-pair the freed sources. Failure → 'track_not_found' listing the removable entries, or 'clarification_needed' on an ambiguous name.`,
  inputSchema: {
    type: 'object',
    properties: {
      target: {
        type: 'string',
        description: 'Crossfade groupId, fade track DB id, or a member layer name/id.',
      },
      transitionScene: {
        type: 'string',
        description: 'Transition scene selector. Optional — defaults to the active transition, else the single transition in the project.',
      },
    },
    required: ['target'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      removed: { type: 'string', description: "'crossfade' or 'fade'." },
      removedTrackDbIds: { type: 'array', description: 'DB ids of the deleted layer tracks.' },
      freedSourceDbIds: { type: 'array', description: 'Source tracks released from the used-once exclusion.' },
    },
    required: ['removed', 'removedTrackDbIds'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'transition_remove';

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const renderGate = await requireTransitionNotRendering(action);
    if (!renderGate.ok) return renderGate.errorResult;

    const targetSel = String(params.target ?? '').trim();
    if (!targetSel) {
      return fail(action, 'track_not_found', 'A target is required.', {
        fix: 'Pass target — a crossfade groupId, fade track DB id, or member layer name (see sas_inspect_scene).',
      });
    }

    const retryArgs: Record<string, unknown> = { target: targetSel };
    let explicit: { dbSceneId: string | null; label: string } | null = null;
    const explicitSelector = typeof params.transitionScene === 'string' ? params.transitionScene.trim() : '';
    if (explicitSelector) {
      const sceneGate = await findSceneBySelector(explicitSelector, action);
      if (!sceneGate.ok) return sceneGate.errorResult;
      explicit = {
        dbSceneId: sceneGate.dbSceneId ?? null,
        label: sceneGate.displayName ?? sceneGate.sceneName,
      };
    }
    // Which transition, and its layers, were the retired music DB's (D-672); transition_remove is core-routed on a core
    // project.
    throw new LegacyDatabaseRetiredError(`${action}: ${explicit?.label ?? 'the active transition'} (${JSON.stringify(retryArgs)})`);
  },
};

// ---------------------------------------------------------------------------
// transition_move
// ---------------------------------------------------------------------------

export const transition_move: ToolDefinition = {
  name: 'transition_move',
  scope: 'project',
  deferLoading: true,
  emits: [],
  emitsNone: 'no event tells of a volume curve; a panel loads its rows and their sliders again after every tool',
  cli: {
    command: 'transition move',
    examples: ['sas run transition_move -p target="Pad (xf in)" -p sliderPos=0.8', 'sas run transition_move -p target=<groupId> -p sliderPos=0.2'],
  },
  description: `Move a crossfade or a fade that is already in a transition scene: the slider on its row. The layers, their notes and their sounds stay; only when it happens changes. One undo step.

WHEN TO USE: "let the pad come in later", "the crossfade is too early".
WHEN NOT TO USE: For another sound or other notes, remove it (transition_remove) and add it again.
INPUTS: target (required: a crossfade groupId, a fade track id, or the name of one of its layers), sliderPos (required, 0 to 1: 0 = early, 1 = late), transitionScene (optional; the active transition, else the only one).
OUTPUTS: { changes: { moved: 'crossfade'|'fade', sliderPos, previousSliderPos, trackDbIds } }. Refused with 'unsupported_value' for a fade that its notes make (gesture 'build').`,
  inputSchema: {
    type: 'object',
    properties: {
      target: { type: 'string', description: 'Crossfade groupId, fade track id, or a layer name.' },
      sliderPos: { type: 'number', description: '0 = early in the transition, 1 = late.' },
      transitionScene: { type: 'string', description: 'The transition scene; optional.' },
    },
    required: ['target', 'sliderPos'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      moved: { type: 'string', description: "'crossfade' or 'fade'." },
      sliderPos: { type: 'number', description: 'Where it stands now.' },
      previousSliderPos: { type: 'number', description: 'Where it stood.' },
    },
    required: ['moved', 'sliderPos'],
  },
  async handler(): Promise<OperationResult> {
    throw new LegacyDatabaseRetiredError('transition_move');
  },
};

export const transitionDesignerTools: ToolDefinition[] = [
  transition_add_crossfade,
  transition_add_fade,
  transition_move,
  transition_remove,
];
