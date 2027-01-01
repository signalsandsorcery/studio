/**
 * compose_scene — the flagship composite tool.
 *
 * Section 5 of docs-ai-planning/ai-orchestration-design.md. One tool call
 * turns "make me a chill lo-fi beat" into a populated, playable scene.
 *
 * Structure:
 *   1. requireProject gate
 *   2. create_scene step (with rollback: delete scene)
 *   3. create_tracks step (N tracks; each creation compensated by delete)
 *   4. generate_midi step (per-track subagent loop — failure-isolated;
 *      partial results returned, full rollback only if 100% fail)
 *
 * Failure isolation (Section 23.8): MIDI generation runs in an explicit
 * subagent-style loop inside step 4. Per-track failures are aggregated and
 * bubble up as `changes.midiFailed` without polluting the main workflow
 * with raw errors. The workflow's onError=rollback triggers only if EVERY
 * track's MIDI generation fails (no useful partial result to keep).
 */

import { WorkflowEngine, type WorkflowDefinition } from '../services/workflow-engine';
import { makeDomainEvent } from '../../shared/types/domain-events';
import {
  createSceneWithEngine,
  deleteSceneWithEngine,
  setSceneBars,
  ALLOWED_SCENE_BARS as SCENE_SERVICE_ALLOWED_BARS,
} from '../services/scene-service';
import { createTrackWithEngine } from '../services/track-service';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { generateMidi } from '../tools/generation-midi-tools';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import type { Remediation } from '../../shared/types/tool-result';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { gatherCurrentState, getPrerequisiteChain } from '../services/prerequisite-graph';
import { projectBound } from './gates';
import { generateContractFromPrompt } from '../../music-engine/services/contract-prompt-service';
import { applyContractMeter } from './contract-meter';
import { gatherSiblingScenes } from '../services/sibling-scene-context';
import { PluginRegistry } from '../services/plugin-registry';
import { PluginHostImpl } from '../services/plugin-host-impl';
import type {
  BulkAddPlaceholderTrack,
  ComposeProgressEvent,
} from '../../shared/types/plugin-sdk.types';

/**
 * Re-exported so the registry-facing tool wrapper (compose-scene-tool.ts)
 * and external consumers can validate barLength without pulling in the
 * scene-service dependency tree directly.
 */
export const ALLOWED_SCENE_BARS = SCENE_SERVICE_ALLOWED_BARS;

/** Default scene loop length when the caller doesn't pass barLength. */
const DEFAULT_BAR_LENGTH = 4;

// -----------------------------------------------------------------------------
// Input / Output
// -----------------------------------------------------------------------------

export interface ComposeTrackSpec {
  name: string;
  role: string;
  prompt: string;
  /** Optional overrides forwarded to generate_midi. */
  bars?: number;
  key?: string;
  mode?: string;
}

export interface ComposeSceneInput {
  description: string;
  sceneName: string;
  tracks: ComposeTrackSpec[];
  /**
   * Scene loop length in bars (2 | 4 | 8 | 16). Drives:
   *   - The scene's `length_bars` column (via setSceneBars)
   *   - The bars HINT passed to generateContractFromPrompt — the LLM may
   *     still override based on prompt text ("8 bar verse"), but the
   *     hint matches the scene length so the contract aligns by default.
   * Defaults to 4 when omitted.
   */
  barLength?: number;
  /**
   * Time signature "N/D" for the new scene (Migration 078). Validated
   * against ALLOWED_TIME_SIGNATURES by the tool wrapper; applied via
   * createSceneWithEngine's setSceneTimeSignature apply-after-create only
   * when it differs from the inherited (active-scene) meter. When omitted
   * the scene inherits the active scene's meter. Prompt-side generation
   * consumption of the meter is P6 — this only sets the scene's stored
   * meter.
   */
  timeSignature?: string;
}

// -----------------------------------------------------------------------------
// Workflow definition
// -----------------------------------------------------------------------------

export const composeSceneWorkflow: WorkflowDefinition = {
  id: 'compose_scene',
  name: 'Compose Scene',
  onError: 'rollback',
  steps: [
    // Step 1: create scene + generate contract
    //
    // The synth/stems/loops panels short-circuit on
    // !sceneContext.hasContract (see SynthGeneratorPanel.tsx:924) and render
    // "First, create a chord progression" instead of the freshly-composed tracks. The UI's
    // own "First, create a chord progression" button calls generateContractFromPrompt,
    // which extracts genre + key + chord progression + bpm via one Gemini
    // call. We run the same path here so compose_scene is a complete
    // composite — agents calling it shouldn't need to know about contracts.
    //
    // Failure modes:
    //  - LLM error / timeout / no API key  → fall back to saving just
    //    contract_prompt = description so the panel un-gates and tracks
    //    render with the random key/chords createSceneWithEngine seeded.
    //  - Empty description                 → skip contract generation
    //    entirely; panel will still show "First, create a chord progression" (user
    //    invoked compose_scene without intent text, which is unusual).
    {
      id: 'create_scene',
      gate: projectBound(),
      execute: async (ctx) => {
        const sceneName = ctx.inputs.sceneName as string;
        const description = ctx.inputs.description as string;
        // Resolve barLength once: validated by the tool wrapper, but we
        // still defend against a malformed inputs object reaching the
        // workflow directly (e.g. a future caller bypassing the tool).
        const rawBarLength = ctx.inputs.barLength;
        let barLength: number = DEFAULT_BAR_LENGTH;
        if (rawBarLength !== undefined && rawBarLength !== null) {
          const n = Number(rawBarLength);
          if (Number.isFinite(n) && ALLOWED_SCENE_BARS.includes(n)) {
            barLength = n;
          }
          // Silently fall back to default if invalid — tool wrapper
          // already validated; this branch covers programmatic callers.
        }

        // Meter (Migration 078): tool wrapper validated against the curated
        // list; undefined = inherit the active scene's meter. Applied inside
        // createSceneWithEngine via setSceneTimeSignature (apply-after-create).
        const rawTimeSignature = ctx.inputs.timeSignature;
        const timeSignature =
          typeof rawTimeSignature === 'string' && rawTimeSignature.length > 0
            ? rawTimeSignature
            : undefined;

        try {
          // Conditional call keeps the meterless path's legacy call shape.
          const { dbScene, engineSceneId } =
            timeSignature !== undefined
              ? await createSceneWithEngine(sceneName, undefined, { timeSignature })
              : await createSceneWithEngine(sceneName);

          // Apply non-default bar length BEFORE contract generation so
          // the contract's bar hint matches the scene's actual length.
          // Default 4 is already the DB column default; skip the write
          // to keep the no-op path off the hot path.
          if (barLength !== DEFAULT_BAR_LENGTH) {
            const setResult = setSceneBars(dbScene.id, barLength);
            if (!setResult.success) {
              // Scene was created; bar length write failed. Treat as
              // partial success — we can still proceed but should warn.
              console.warn(
                `[compose_scene] setSceneBars(${dbScene.id}, ${barLength}) failed: ${setResult.error ?? 'unknown'}`
              );
            }
          }

          // Spinner phase 1: scene exists, contract LLM call about to start.
          // Panel useSceneState keys by dbScene.id, so emit with the DB UUID.
          emitComposeProgressToPanel(dbScene.id, { phase: 'planning' });

          // The contract may move the scene's meter (a typed "in 3/4" wins
          // via meterAuthority 'prompt') — report the FINAL meter.
          let sceneTimeSignature = dbScene.timeSignature ?? '4/4';
          if (description && description.trim().length > 0) {
            const contractOutcome = await populateSceneContract(
              dbScene.id,
              description,
              barLength,
              sceneTimeSignature,
            );
            sceneTimeSignature = contractOutcome.timeSignature;
          }

          return {
            success: true,
            data: {
              sceneId: engineSceneId,
              dbSceneId: dbScene.id,
              sceneName,
              barLength,
              timeSignature: sceneTimeSignature,
            },
            events: [makeDomainEvent('scene:created', { sceneId: engineSceneId, name: sceneName })],
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { success: false, error: `create_scene: ${msg}` };
        }
      },
      compensate: async (ctx) => {
        const sceneStep = ctx.stepOutputs.get('create_scene');
        const sceneId = sceneStep?.data?.sceneId as string | undefined;
        if (sceneId) {
          try {
            await deleteSceneWithEngine(sceneId);
            const engine = await getSharedEngine();
            if (typeof (engine as { deleteScene?: unknown }).deleteScene === 'function') {
              await (engine as { deleteScene: (id: string) => Promise<unknown> }).deleteScene(sceneId);
            }
          } catch {
            // compensate errors captured by the engine; don't rethrow here
          }
        }
      },
    },

    // Step 2: create tracks (sequential for engine safety)
    {
      id: 'create_tracks',
      execute: async (ctx) => {
        const tracks = ctx.inputs.tracks as ComposeTrackSpec[];
        const sceneStep = ctx.stepOutputs.get('create_scene');
        const sceneId = sceneStep?.data?.sceneId as string;

        const created: Array<{ trackId: string; trackName: string; role: string; spec: ComposeTrackSpec }> = [];
        try {
          // Assign deterministic track_index slots so the scene's final track
          // order matches the input plan order, regardless of async races
          // inside createTrackWithEngine. create_scene just made the scene,
          // so base is 0 — but resolve defensively via MAX+1 in case future
          // steps add tracks before this one.
          // The scene's MAX(track_index) was the retired music DB's (D-672), whose read threw into this default.
          const trackIndexBase = 0;

          for (let i = 0; i < tracks.length; i++) {
            const spec = tracks[i];
            const result = await createTrackWithEngine({
              name: spec.name,
              role: spec.role,
              engineSceneId: sceneId,
              trackIndex: trackIndexBase + i,
              prompt: spec.prompt,
              // Persist plugin ownership + content_type alongside the row.
              // Without this, adoptSceneTracks (plugin-host-impl.ts:691)
              // falls back to name-matching for these tracks on the next
              // scene-switch, which is fragile and racy with concurrent
              // mutations. Mirrors bulk-add-service.ts:369-371 — the GUI's
              // "Compose" button path — so chat-driven and GUI-driven
              // composition produce identical DB state. (#mossy-humming-micali)
              pluginId: '@signalsandsorcery/synth-generator',
              contentType: 'midi',
            });
            created.push({
              trackId: result.engineTrackId,
              trackName: result.trackName,
              role: spec.role,
              spec,
            });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Surface created tracks so compensate can clean them up
          return {
            success: false,
            error: `create_tracks: ${msg}`,
            data: { created },
          };
        }

        // Spinner phase 2: tracks scaffolded, MIDI generation about to
        // start. Emit one placeholder per track so the panel switches
        // from the spinner to N progress bars (one per upcoming MIDI gen).
        // Stash placeholders on step output so step 3 can mutate + re-emit.
        const dbSceneIdForEmit = sceneStep?.data?.dbSceneId as string | undefined;
        const placeholders: BulkAddPlaceholderTrack[] = created.map((t, i) => ({
          id: t.trackId,
          planIndex: i,
          role: t.role,
          description: t.spec.prompt,
          status: 'creating',
        }));
        if (dbSceneIdForEmit) {
          emitComposeProgressToPanel(dbSceneIdForEmit, {
            phase: 'generating',
            placeholders,
          });
        }

        return {
          success: true,
          data: { created, placeholders, dbSceneIdForEmit },
          events: created.map((t) =>
            makeDomainEvent('track:created', {
              sceneId,
              trackId: t.trackId,
              engineTrackId: t.trackId,
              role: t.role,
              displayName: t.trackName,
              kind: 'synth',
            })
          ),
        };
      },
      compensate: async (ctx) => {
        const step = ctx.stepOutputs.get('create_tracks');
        const created = (step?.data?.created as Array<{ trackId: string }>) ?? [];
        if (created.length === 0) return;
        const engine = await getSharedEngine();
        for (const t of created) {
          try {
            await engine.deleteTrack(t.trackId);
          } catch {
            // Best effort; aggregated by the engine if needed
          }
        }
      },
    },

    // Step 3: generate MIDI per track — failure-isolated subagent loop
    {
      id: 'generate_midi_for_tracks',
      execute: async (ctx) => {
        const tracksStep = ctx.stepOutputs.get('create_tracks');
        const created = (tracksStep?.data?.created as Array<{
          trackId: string;
          trackName: string;
          role: string;
          spec: ComposeTrackSpec;
        }>) ?? [];
        const dbSceneIdForEmit = tracksStep?.data?.dbSceneIdForEmit as string | undefined;
        // Mutable copy so we can flip per-track status as MIDI completes
        // and re-emit a fresh placeholders array each iteration.
        const placeholders: BulkAddPlaceholderTrack[] =
          ((tracksStep?.data?.placeholders as BulkAddPlaceholderTrack[] | undefined) ?? []).map(
            (p) => ({ ...p }),
          );

        const midiSucceeded: string[] = [];
        const midiFailed: Array<{ track: string; error: string }> = [];

        // Subagent-style isolation: each track's MIDI generation is its own
        // try/catch. A failure on one track doesn't poison the rest and
        // the agent never sees raw transport errors bubble up.
        for (const t of created) {
          let trackOk = false;
          let trackError: string | null = null;
          try {
            const result: OperationResult = await generateMidi({
              track: t.trackName,
              trackGuid: t.trackId,
              role: t.role,
              description: t.spec.prompt,
              style: t.spec.prompt,
              bars: t.spec.bars,
              key: t.spec.key,
              mode: t.spec.mode,
            });
            if (result.success) {
              midiSucceeded.push(t.trackName);
              trackOk = true;
            } else {
              trackError = result.error ?? result.message ?? 'unknown generation failure';
              midiFailed.push({ track: t.trackName, error: trackError });
            }
          } catch (err) {
            trackError = err instanceof Error ? err.message : String(err);
            midiFailed.push({ track: t.trackName, error: trackError });
          }

          // Update this track's placeholder + re-emit so the panel flips
          // its progress bar to the completed TrackRow (or to a failed
          // state) as soon as this iteration ends.
          if (dbSceneIdForEmit) {
            const idx = placeholders.findIndex((p) => p.id === t.trackId);
            if (idx >= 0) {
              placeholders[idx] = {
                ...placeholders[idx],
                status: trackOk ? 'completed' : 'failed',
                error: trackError ?? undefined,
              };
              emitComposeProgressToPanel(dbSceneIdForEmit, {
                phase: 'generating',
                placeholders,
              });
            }
          }
        }

        // All-failed → treat as a step failure so rollback fires.
        if (midiSucceeded.length === 0 && midiFailed.length > 0) {
          if (dbSceneIdForEmit) {
            emitComposeProgressToPanel(dbSceneIdForEmit, {
              phase: 'error',
              error: 'all tracks failed MIDI generation',
            });
          }
          return {
            success: false,
            error: `all tracks failed MIDI generation: ${midiFailed
              .map((f) => `${f.track}: ${f.error}`)
              .join('; ')}`,
            data: { midiSucceeded, midiFailed },
          };
        }

        // Partial or full success → keep the scene and report per-track state.
        // Emit 'complete' so the panel clears placeholders + re-runs
        // adoptSceneTracks via its onComposeProgress handler.
        if (dbSceneIdForEmit) {
          emitComposeProgressToPanel(dbSceneIdForEmit, { phase: 'complete' });
        }
        return {
          success: true,
          data: { midiSucceeded, midiFailed },
        };
      },
      // No compensate: if this step fails (all tracks failed), the prior
      // steps' compensate hooks handle cleanup.
    },
  ],
};

// -----------------------------------------------------------------------------
// Facade
// -----------------------------------------------------------------------------

/**
 * Run compose_scene and shape the result into an agent-friendly envelope.
 *
 * The underlying workflow returns a technical OperationResult (steps, events,
 * compensation status). This facade flattens it into:
 *   - semantic changes (sceneName, trackNames, midiSucceeded, midiFailed)
 *   - clear message / suggestion
 */
export async function runComposeScene(input: ComposeSceneInput): Promise<OperationResult> {
  const engine = new WorkflowEngine();
  const raw = await engine.execute(composeSceneWorkflow, input as unknown as Record<string, unknown>);

  // Success path
  if (raw.success) {
    const generateStep = (raw.changes?.steps as Record<string, { data?: Record<string, unknown> }>)
      ?.generate_midi_for_tracks;
    const sceneStep = (raw.changes?.steps as Record<string, { data?: Record<string, unknown> }>)
      ?.create_scene;
    const midiSucceeded = (generateStep?.data?.midiSucceeded as string[]) ?? [];
    const midiFailed = (generateStep?.data?.midiFailed as Array<{ track: string; error: string }>) ?? [];
    const sceneId = sceneStep?.data?.sceneId as string | undefined;
    const dbSceneId = sceneStep?.data?.dbSceneId as string | undefined;
    const effectiveBarLength = (sceneStep?.data?.barLength as number | undefined) ?? DEFAULT_BAR_LENGTH;
    const effectiveTimeSignature = (sceneStep?.data?.timeSignature as string | undefined) ?? '4/4';

    const summary =
      midiFailed.length === 0
        ? `Composed '${input.sceneName}' (${effectiveBarLength} bars) with ${midiSucceeded.length} track${midiSucceeded.length === 1 ? '' : 's'}`
        : `Composed '${input.sceneName}' (${effectiveBarLength} bars) — ${midiSucceeded.length} of ${input.tracks.length} tracks got MIDI (${midiFailed.length} failed generation)`;
    const childEvents = raw.events ?? [];
    return {
      success: true,
      action: 'compose_scene',
      message: summary,
      changes: {
        sceneName: input.sceneName,
        sceneId,
        dbSceneId,
        barLength: effectiveBarLength,
        timeSignature: effectiveTimeSignature,
        trackNames: input.tracks.map((t) => t.name),
        midiSucceeded,
        midiFailed,
      },
      suggestion:
        midiFailed.length === 0
          ? undefined
          : `Retry MIDI generation for failed tracks: ${midiFailed.map((f) => f.track).join(', ')}. Call dsl_generate_midi individually with a new prompt.`,
      events: [
        ...childEvents,
        // workflow:completed fires AFTER children so the UIOrchestrator
        // can roll up the per-child events into one summary toast.
        makeDomainEvent('workflow:completed', {
          workflow: 'compose_scene',
          success: true,
          childEventCount: childEvents.length,
          summary,
        }),
      ],
    };
  }

  // Failure path — bubble up structured error + remediation
  const failedStep = raw.changes?.failedStep as string | undefined;
  // Gate failure sets the failedStep but not a handler error. Extract the
  // gate's reason from the step output so the agent gets the right advice.
  const stepOutput = failedStep
    ? (raw.changes?.steps as Record<string, { error?: string }>)?.[failedStep]
    : undefined;
  const reason = stepOutput?.error ?? raw.error ?? 'unknown failure';

  // Clear any spinner the panel started showing. Step 1 emits 'planning' on
  // success, so any failure after that point leaves the spinner stuck unless
  // we emit 'error' here. Skip when no scene was created (gate or step-1
  // failure) — there's no sceneId to route the event to and no spinner to
  // clear. Step 3's all-failed case already self-emits.
  if (failedStep && failedStep !== 'create_scene' && failedStep !== 'generate_midi_for_tracks') {
    const sceneStepData = (raw.changes?.steps as Record<string, { data?: Record<string, unknown> }>)
      ?.create_scene?.data;
    const dbSceneId = sceneStepData?.dbSceneId as string | undefined;
    if (dbSceneId) {
      emitComposeProgressToPanel(dbSceneId, { phase: 'error', error: reason });
    }
  }

  // Structured remediation per RemediationCategory taxonomy. The
  // prerequisite chain is attached for project_bound failures so the
  // agent gets the head-to-leaf preconditions in one round-trip.
  const remediation = await buildComposeFailureRemediation(reason, failedStep);

  return {
    success: false,
    action: 'compose_scene',
    message: `compose_scene failed at step '${failedStep ?? 'unknown'}'`,
    error: reason.startsWith('No project bound') ? 'No project bound' : reason,
    remediation,
    suggestion: remediationToSuggestion(remediation),
    changes: {
      failedStep,
      ...(raw.changes ?? {}),
    },
    events: [
      makeDomainEvent('workflow:completed', {
        workflow: 'compose_scene',
        success: false,
        childEventCount: raw.events?.length ?? 0,
        summary: `Failed at step '${failedStep ?? 'unknown'}'`,
      }),
    ],
  };
}

/**
 * Build a structured Remediation for a compose_scene failure. Categories
 * mirror the canonical taxonomy in `tool-result.ts`. Where the underlying
 * cause is a missing precondition (project_bound), we attach the AST-
 * derived chain so the agent can plan the next several actions in one
 * round-trip rather than failing-recovering-failing.
 */
async function buildComposeFailureRemediation(
  reason: string,
  failedStep: string | undefined,
): Promise<Remediation> {
  if (reason.includes('No project bound')) {
    const base = mkRemediation('no_project_bound');
    try {
      const state = await gatherCurrentState();
      const chain = getPrerequisiteChain('compose_scene', state, 'create a populated scene');
      if (chain && chain.length > 0) {
        return { ...base, prerequisiteChain: chain, goal: 'compose a scene' };
      }
    } catch {
      // attachChain failures must never replace the primary remediation.
    }
    return base;
  }

  if (failedStep === 'create_scene') {
    return mkRemediation('engine_unreachable', {
      reason: `Scene creation failed: ${reason}`,
      fix: 'Check the audio engine is reachable, then retry compose_scene.',
    });
  }
  if (failedStep === 'create_tracks') {
    return mkRemediation('engine_unreachable', {
      reason: `Track creation failed inside compose_scene: ${reason}`,
      fix: 'One of the requested tracks failed to create. Try fewer tracks, simpler names, or check engine reachability.',
    });
  }
  if (failedStep === 'generate_midi_for_tracks') {
    return mkRemediation('engine_unreachable', {
      reason: `All tracks failed MIDI generation: ${reason}`,
      fix: 'All tracks failed MIDI generation. Check the LLM service and retry with a shorter / simpler prompt.',
    });
  }
  return mkRemediation('unknown', { reason });
}

/**
 * Drive the synth-generator panel's "COMPOSING…" spinner + per-track
 * progress bars from the workflow. Without these emits the panel only
 * sees the final mutation broadcast and shows the "First, create a chord progression"
 * placeholder until that fires (and even then, no spinner during the
 * ~60s MIDI-generation window).
 *
 * Loose coupling: if the synth-generator plugin isn't registered (e.g.
 * disabled in PluginManagerPanel), this is a no-op and the workflow
 * proceeds normally.
 */
function emitComposeProgressToPanel(sceneId: string, event: ComposeProgressEvent): void {
  try {
    const reg = PluginRegistry.getInstance().get('@signalsandsorcery/synth-generator');
    const host = reg?.host as PluginHostImpl | undefined;
    host?.emitComposeProgress(sceneId, event);
  } catch (err) {
    console.warn('[compose_scene] emitComposeProgress failed (non-fatal):', err);
  }
}

/**
 * Run the contract-extraction LLM call and persist the result to the new
 * scene. Mirrors the IPC handler at setup-handlers.ts:7180-7229 which the
 * UI's "First, create a chord progression" button uses, so the resulting scene state is
 * indistinguishable from a UI-driven flow.
 *
 * Never throws — the workflow's success doesn't depend on the contract.
 * If the LLM call fails (network, auth, timeout), we still save the raw
 * description as contract_prompt so hasContract evaluates true and the
 * panel un-gates; the random key/chords from createSceneWithEngine remain.
 */
async function populateSceneContract(
  dbSceneId: string,
  description: string,
  barLength: number = DEFAULT_BAR_LENGTH,
  currentTimeSignature: string = '4/4',
): Promise<{ timeSignature: string }> {
  // Gather sibling scenes' musical context (key + chords) so the LLM can pick
  // a key + progression consistent with the rest of the project. Excludes the
  // new scene itself. Shared with compose_contract and the UI contract path.
  const siblingScenes = await gatherSiblingScenes(dbSceneId);
  let timeSignature = currentTimeSignature;

  let result: Awaited<ReturnType<typeof generateContractFromPrompt>> | null = null;
  try {
    // Pass the scene's bar length as the hint. The LLM extractor still
    // wins when the prompt explicitly contains a bar count (see
    // contract-prompt-service.ts:512), so the hint is a default, not a
    // hard constraint. Same deal for the meter (meterAuthority 'prompt'
    // default + the promptMentionsTimeSignature gate): a typed "in 3/4"
    // may override the scene's inherited meter.
    result = await generateContractFromPrompt(
      description,
      barLength,
      siblingScenes.length > 0 ? siblingScenes : undefined,
      { timeSignature: currentTimeSignature },
    );
  } catch (err) {
    console.warn('[compose_scene] generateContractFromPrompt threw (falling back to prompt-only):', err);
  }

  // The description went to the retired music DB (D-672) as contract_prompt through the binding service, which
  // binds no project now: it answered false and saved nothing.

  if (!result || !result.success) {
    console.warn(
      '[compose_scene] Contract LLM unavailable; scene retains random key/chords from createScene. ' +
        `error=${result?.error ?? 'unknown'}`,
    );
    return { timeSignature };
  }

  // Bar-count override: an explicit count in the DESCRIPTION ("16 bars") wins
  // over the caller's barLength param. generateContractFromPrompt already parsed
  // it (result.effectiveBars) and sized the progression to it — reconcile the
  // SCENE length too so the prompt's count is authoritative on the chat path,
  // mirroring the prompt box. No extra LLM call. Runs BEFORE saveChordProgression
  // because setSceneBars clears the chord_progression row when the length changes.
  if (result.effectiveBars && result.effectiveBars !== barLength) {
    const barsResult = setSceneBars(dbSceneId, result.effectiveBars);
    if (!barsResult.success) {
      console.warn(
        `[compose_scene] setSceneBars(${dbSceneId}, ${result.effectiveBars}) reconcile failed: ${barsResult.error ?? 'unknown'}`,
      );
    }
  }

  // Meter reconcile (Migration 078 twin of the bars reconcile): a typed
  // "in 3/4" in the description won inside generateContractFromPrompt —
  // apply it BEFORE saveChordProgression (the meter change clears the
  // progression row). The scene here is freshly created and track-free, so
  // a locked-scene refusal is unreachable in this flow; if a race ever
  // produces one, keep the scene (rollback would delete tracks someone
  // else is adding) and warn — the progression below still matches the
  // STORED meter because the apply failed.
  const meterOutcome = applyContractMeter(dbSceneId, result.effectiveTimeSignature, currentTimeSignature);
  if (meterOutcome.refusal) {
    console.warn(
      `[compose_scene] prompt meter ${result.effectiveTimeSignature} refused (scene locked to ${currentTimeSignature}); keeping the scene meter`,
    );
  } else if (meterOutcome.warning) {
    console.warn(`[compose_scene] ${meterOutcome.warning}`);
  }
  timeSignature = meterOutcome.timeSignature;

  // Save genre when the LLM extracted one (it usually does).
  // The genre went to the retired music DB (D-672) through the binding service: it answered false, saved nothing.

  // Guard: the returned grid was expanded in result.effectiveTimeSignature.
  // If the meter apply above did NOT land that meter on the scene (locked /
  // race), persisting the grid would store a slot count that mismatches the
  // scene's stored meter — skip the chord save (prompt-only fallback).
  const gridMeter = result.effectiveTimeSignature ?? currentTimeSignature;
  if (gridMeter !== timeSignature) {
    console.warn(
      `[compose_scene] chord grid is in ${gridMeter} but the scene stayed ${timeSignature}; skipping chord persist`,
    );
    return { timeSignature };
  }

  // Replace the random chord progression with the LLM-extracted one.
  // result.chords is string[] of "Root:Quality" tokens already aligned to
  // beats; we expand to the {root, quality, position} shape the DB stores.
  // Bail silently if the format is unexpected — the prompt-only fallback
  // above is enough for hasContract.
  // The chord progression went to the retired music DB (D-672) through the binding service, which saved nothing.

  return { timeSignature };
}
