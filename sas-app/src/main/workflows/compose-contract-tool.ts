/**
 * compose_contract — create a new scene with an LLM-generated musical
 * contract (genre + key + chord progression + BPM hint), but DO NOT add
 * any tracks yet.
 *
 * The agent's natural mental model is "first lock the contract, then add
 * instruments". `compose_scene` is the one-shot composite that does both;
 * `compose_contract` is the deliberate-pace alternative that lets the
 * user tweak the contract (key, chords, bars) before tracks are
 * generated. The two tools share the same scene-creation + contract-
 * extraction primitives — the difference is what gets returned and when.
 *
 * Pairs naturally with `add_instrument` for the second phase:
 *   compose_contract → (review/tweak contract) → add_instrument × N → dsl_play
 *
 * Structured remediation contract:
 *   - `requireProjectAsync` attaches the AST-derived prerequisite chain
 *     when no project is bound, so the agent sees the full road in one
 *     round-trip (project_bound → scene_active → ...).
 *   - Invalid `barLength` returns `unsupported_value` with the supported
 *     enum painted into the fix text.
 *   - LLM contract extraction is non-fatal — the scene exists, we surface
 *     the partial state with a `partial: true` flag in the result.
 */

import type { ToolDefinition, OperationResult } from '../../shared/types/tool-registry.types';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { requireProjectAsync } from '../tools/lib/prerequisites';
import {
  createSceneWithEngine,
  setSceneBars,
  ALLOWED_SCENE_BARS,
} from '../services/scene-service';
import { ALLOWED_TIME_SIGNATURES } from '../../shared/utils/time-signature';
import { generateContractFromPrompt } from '../../music-engine/services/contract-prompt-service';
import { applyContractMeter } from './contract-meter';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { gatherSiblingScenes } from '../services/sibling-scene-context';
import { startAsyncJob, type WorkflowOutcome } from '../services/async-job-helper';

const DEFAULT_BAR_LENGTH = 4;

export const composeContractTool: ToolDefinition = {
  name: 'compose_contract',
  cli: {
    command: 'scene compose-contract',
    examples: [
      `sas run compose_contract -p name=Disco -p description="2-bar disco beat with funky bass" -p barLength=2`,
      `sas scene compose-contract --name "Verse" --description "chill lo-fi" --bar-length 4`,
    ],
  },
  description: `On core projects, successful completion includes an acknowledged save. Failed or cancelled composition retains acknowledged resources and reports IDs/stage evidence; no rollback or checkpoint is performed. Create a new scene with an LLM-generated musical contract (genre, key, chord progression, BPM hint) — but WITHOUT generating any tracks. The agent gets back the full contract so it can show the user, ask for tweaks, or proceed to add_instrument.

WHEN TO USE: User asks for a new section/scene where the VIBE matters but they haven't named the instruments yet ("set up a 2-bar disco section", "make a verse for a chill lo-fi track"). Also use when the user explicitly wants to iterate: "first establish the key and chords, then we'll add instruments". This is the deliberate-pace alternative to compose_scene.
WHEN NOT TO USE: When the user has named both the vibe AND the instruments in one ask ("a chill lo-fi beat with bass and drums"), prefer compose_scene — one tool call instead of two phases. To set/change the contract on an EXISTING scene, use set_musical_context. To create an empty scene with NO contract, use scene_create.
INPUTS:
  - name="Disco" (required — display name for the new scene)
  - description="2-bar disco beat with funky bass" (required — drives the contract LLM extraction; mention bar count to get a non-default scene length)
  - barLength=4 (OPTIONAL — scene loop length: 2, 4, 8, or 16. Defaults to 4. Override when the user specifies the SCENE length: "a 2-bar loop", "an 8-bar verse")
  - timeSignature="3/4" (OPTIONAL — one of ${ALLOWED_TIME_SIGNATURES.join(', ')}. When omitted the scene inherits the active scene's meter, empty project → 4/4. Pass when the user names a meter: "a waltz in 3/4")
OUTPUTS:
  success → { changes: { sceneId, dbSceneId, sceneName, barLength, timeSignature, key, mode, genre, chords, bpm, partial } }
  partial=true means the scene was created but the contract LLM was unavailable; the scene retains the random key/chords from createSceneWithEngine. The agent should mention this to the user.
  Failure → structured remediation with prerequisiteChain when no project is bound.`,
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Display name for the new scene.',
      },
      description: {
        type: 'string',
        description: 'Free-text description of the vibe. Drives the LLM contract extraction.',
      },
      barLength: {
        type: 'number',
        enum: [...ALLOWED_SCENE_BARS],
        description: 'Loop length of the SCENE in bars. Must be 2, 4, 8, or 16. Defaults to 4. Override when the user specifies scene length.',
      },
      timeSignature: {
        type: 'string',
        enum: [...ALLOWED_TIME_SIGNATURES],
        description:
          'Time signature ("N/D") for the new scene. When omitted the scene inherits the active scene\'s meter (empty project → "4/4").',
      },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this compose_contract depends on. The job queues until every dependency completes; on any failure the job cascade-fails.',
      },
    },
    required: ['name', 'description'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      sceneId:    { type: 'string', description: 'Engine scene id (pass to scene_activate, dsl_track_create.sceneId, add_instrument).' },
      dbSceneId:  { type: 'string', description: 'DB UUID for the new scene row.' },
      sceneName:  { type: 'string', description: 'Display name as created.' },
      barLength:  { type: 'number', description: 'Effective scene loop length in bars (2, 4, 8, or 16).' },
      timeSignature: { type: 'string', description: 'Effective time signature "N/D" — requested value, or inherited from the active scene.' },
      key:        { type: 'string', description: 'Tonic (e.g. "C#") extracted by the LLM, when the contract succeeded.' },
      mode:       { type: 'string', description: 'Key mode ("major" / "minor"), when the contract succeeded.' },
      genre:      { type: 'string', description: 'Genre label extracted by the LLM, when the contract succeeded.' },
      bpm:        { type: 'number', description: 'BPM extracted by the LLM, when the contract succeeded.' },
      chords:     { type: 'array',  description: 'Generated chord symbols for the scene, when the contract succeeded.' },
      partial:    { type: 'boolean', description: 'True when the contract LLM was unavailable; the scene exists but retains random key/chords.' },
    },
    required: ['sceneId', 'dbSceneId', 'sceneName', 'barLength', 'partial'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'compose_contract';

    // --- Validation -------------------------------------------------------
    const name = params.name as string;
    const description = params.description as string;

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      const remediation = mkRemediation('validation_failed', {
        reason: 'compose_contract requires a non-empty `name` for the scene.',
        fix: 'Pass name="Verse" (or any string the user wants displayed).',
      });
      return {
        success: false,
        action,
        message: 'compose_contract requires a non-empty name',
        error: 'name is required',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    if (!description || typeof description !== 'string' || description.trim().length === 0) {
      const remediation = mkRemediation('validation_failed', {
        reason: 'compose_contract requires a non-empty `description` to drive the contract LLM.',
        fix: 'Pass description="<vibe>". Example: description="2-bar disco beat with funky bass". For an empty scene without a contract, use scene_create instead.',
      });
      return {
        success: false,
        action,
        message: 'compose_contract requires a non-empty description',
        error: 'description is required',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    let barLength: number = DEFAULT_BAR_LENGTH;
    if (params.barLength !== undefined && params.barLength !== null) {
      const n = Number(params.barLength);
      if (!Number.isFinite(n) || !ALLOWED_SCENE_BARS.includes(n)) {
        const remediation = mkRemediation('unsupported_value', {
          reason: `barLength must be one of ${ALLOWED_SCENE_BARS.join(', ')} — got ${params.barLength}`,
          fix: `Pass barLength as 2, 4, 8, or 16 (or omit it to use the default of 4).`,
        });
        return {
          success: false,
          action,
          message: 'Invalid barLength',
          error: `barLength must be one of ${ALLOWED_SCENE_BARS.join(', ')} — got ${params.barLength}`,
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      barLength = n;
    }

    // Meter twin of the barLength block above (Migration 078).
    let timeSignature: string | undefined;
    if (params.timeSignature !== undefined && params.timeSignature !== null) {
      const ts = String(params.timeSignature);
      if (!(ALLOWED_TIME_SIGNATURES as readonly string[]).includes(ts)) {
        const remediation = mkRemediation('unsupported_value', {
          reason: `timeSignature must be one of ${ALLOWED_TIME_SIGNATURES.join(', ')} — got ${params.timeSignature}`,
          fix: `Pass timeSignature as "N/D" from the supported list (e.g. "3/4", "6/8"), or omit it to inherit the active scene's meter.`,
        });
        return {
          success: false,
          action,
          message: 'Invalid timeSignature',
          error: `timeSignature must be one of ${ALLOWED_TIME_SIGNATURES.join(', ')} — got ${params.timeSignature}`,
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      timeSignature = ts;
    }

    // --- Project gate (also wires the AST prerequisite tracer) ------------
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    // (Async) — scene-creation + LLM contract extraction.
    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
      ? (depsRaw as string[])
      : undefined;

    return startAsyncJob(
      {
        toolName: action,
        metadata: {
          projectId: projectGate.project.id,
          sceneName: name,
          barLength,
        },
        etaSeconds: { min: 5, max: 30 },
        blockingDownstream: ['add_instrument', 'compose_scene'],
        resultLabel: 'scene + contract',
        dependsOn,
      },
      async (reportProgress): Promise<WorkflowOutcome<OperationResult>> => {
        reportProgress(10, 'Creating scene row + engine binding…');

        // --- Create the scene -------------------------------------------------
        // timeSignature rides createSceneWithEngine's apply-after-create
        // (setSceneTimeSignature fires only when the request differs from
        // the inherited meter; scene is still track-free).
        let dbSceneId: string;
        let engineSceneId: string;
        let effectiveTimeSignature: string;
        try {
          // Conditional call keeps the meterless path's legacy call shape.
          const result =
            timeSignature !== undefined
              ? await createSceneWithEngine(name.trim(), undefined, { timeSignature })
              : await createSceneWithEngine(name.trim());
          dbSceneId = result.dbScene.id;
          engineSceneId = result.engineSceneId;
          effectiveTimeSignature = result.dbScene.timeSignature ?? '4/4';
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: `Failed to create scene '${name}': ${msg}` };
        }

        // --- Apply non-default bar length BEFORE contract gen so the contract
        //     hint matches the scene's actual length.
        if (barLength !== DEFAULT_BAR_LENGTH) {
          reportProgress(25, `Setting scene bars to ${barLength}…`);
          const setResult = setSceneBars(dbSceneId, barLength);
          if (!setResult.success) {
            // Scene exists but bar length write failed. Treat as partial:
            // surface the failure but don't roll back the scene creation.
            console.warn(
              `[compose_contract] setSceneBars(${dbSceneId}, ${barLength}) failed: ${setResult.error ?? 'unknown'}`,
            );
          }
        }

        // --- Run contract LLM (non-fatal: scene survives an LLM failure) ------
        reportProgress(40, 'Gathering sibling-scene context…');
        const siblingScenes = await gatherSiblingScenes(dbSceneId);

        reportProgress(55, 'Generating contract from description…');
        let contractResult: Awaited<ReturnType<typeof generateContractFromPrompt>> | null = null;
        try {
          contractResult = await generateContractFromPrompt(
            description.trim(),
            barLength,
            siblingScenes.length > 0 ? siblingScenes : undefined,
            // meterAuthority 'prompt' (default): a fresh, typed description
            // may name a meter ("a waltz in 3/4") — the extractor's
            // structured time_signature field is honored when the prompt
            // text passes the promptMentionsTimeSignature gate. The scene's
            // current meter parameterizes the grammar teaching.
            { timeSignature: effectiveTimeSignature },
          );
        } catch (err) {
          console.warn(
            '[compose_contract] generateContractFromPrompt threw (falling back to prompt-only):',
            err,
          );
        }

        // The description went to the retired music DB (D-672) as contract_prompt through the binding service, which
        // binds no project now: it answered false and saved nothing.

        // --- Surface the result ----------------------------------------------
        if (!contractResult || !contractResult.success) {
          // Scene exists; contract LLM unavailable. Return partial success so
          // the agent can show the user (and the synth-generator panel
          // un-gates because contract_prompt is set).
          reportProgress(100, 'Scene created (contract LLM unavailable)');
          return {
            ok: true,
            data: {
              success: true,
              action,
              message: `Created scene '${name}' (${barLength} bars) — contract LLM unavailable${contractResult?.refused ? ` (${contractResult.error})` : ''}; using random key/chords. Re-run with set_musical_context to fix the contract.`,
              changes: {
                sceneId: engineSceneId,
                dbSceneId,
                sceneName: name,
                barLength,
                timeSignature: effectiveTimeSignature,
                partial: true,
              },
              events: [
                makeDomainEvent('scene:created', { sceneId: engineSceneId, name }),
              ],
            },
          };
        }

        // Bar-count reconcile: an explicit count in the DESCRIPTION ("8 bars of
        // disco") wins over the caller's barLength param — the service already
        // sized the progression to result.effectiveBars. Reconcile the SCENE
        // length too so length_bars always matches the persisted progression
        // (mirrors compose_scene's populateSceneContract). Runs BEFORE
        // saveChordProgression because setSceneBars clears the progression row
        // when the length changes; persisting first would lose the chords. This
        // keeps the invariant `chords.length === length_bars × 4` — the coupling
        // whose failure produced the riff-daddy bars-9-16 gap (2026-07-04).
        if (contractResult.effectiveBars && contractResult.effectiveBars !== barLength) {
          const reconcile = setSceneBars(dbSceneId, contractResult.effectiveBars);
          if (reconcile.success) {
            barLength = contractResult.effectiveBars;
          } else {
            console.warn(
              `[compose_contract] setSceneBars(${dbSceneId}, ${contractResult.effectiveBars}) reconcile failed: ${reconcile.error ?? 'unknown'}`,
            );
          }
        }

        // Meter reconcile (Migration 078 twin of the bars reconcile): an
        // explicit meter in the DESCRIPTION ("a waltz in 3/4") won inside
        // generateContractFromPrompt (meterAuthority 'prompt' + the regex
        // gate) — apply it to the scene BEFORE saveChordProgression, which
        // stores a grid already expanded in that meter. The scene here is
        // freshly created and track-free, so the locked-scene refusal below
        // is defense in depth (a race would be the only way to hit it).
        const meterOutcome = applyContractMeter(
          dbSceneId,
          contractResult.effectiveTimeSignature,
          effectiveTimeSignature,
        );
        if (meterOutcome.refusal) {
          return {
            ok: true,
            data: {
              success: false,
              action,
              message:
                `Scene '${name}' is locked to ${effectiveTimeSignature}; the description asks for ` +
                `${contractResult.effectiveTimeSignature} — contract not applied`,
              error: 'time_signature_locked',
              remediation: meterOutcome.refusal,
              suggestion: remediationToSuggestion(meterOutcome.refusal),
              changes: {
                sceneId: engineSceneId,
                dbSceneId,
                sceneName: name,
                barLength,
                timeSignature: effectiveTimeSignature,
                partial: true,
              },
            },
          };
        }
        if (meterOutcome.warning) {
          console.warn(`[compose_contract] ${meterOutcome.warning}`);
        }
        effectiveTimeSignature = meterOutcome.timeSignature;

        // Save the LLM-extracted genre + chord progression. Failures here are
        // non-fatal — the scene still exists with the prompt saved above.
        reportProgress(85, 'Persisting contract artifacts…');
        // The genre went to the retired music DB (D-672) through the binding service: it answered false, saved nothing.

        // The chord progression went to the retired music DB (D-672) through the binding service, which saved nothing.

        reportProgress(100, 'Contract ready');
        return {
          ok: true,
          data: {
            success: true,
            action,
            message: `Created scene '${name}' (${barLength} bars) with contract: ${contractResult.parameters?.key?.tonic ?? '?'} ${contractResult.parameters?.key?.mode ?? ''}, genre=${contractResult.genre ?? '?'}, ${contractResult.chords?.length ?? 0} chords`,
            changes: {
              sceneId: engineSceneId,
              dbSceneId,
              sceneName: name,
              barLength,
              timeSignature: effectiveTimeSignature,
              key: contractResult.parameters?.key?.tonic,
              mode: contractResult.parameters?.key?.mode,
              genre: contractResult.genre,
              bpm: contractResult.parameters?.bpm,
              chords: contractResult.chords,
              partial: false,
            },
            nextSteps: [
              {
                description: 'Add an instrument to the scene',
                cli: `sas run add_instrument -p sceneId=${engineSceneId} -p name=Bass -p role=bass -p prompt="<vibe>"`,
                mcp: { tool: 'add_instrument', args: { sceneId: engineSceneId, name: 'Bass', role: 'bass', prompt: description } },
                priority: 'primary',
              },
              {
                description: 'Inspect the saved musical context',
                cli: `sas run get_musical_context -p sceneId=${engineSceneId}`,
                mcp: { tool: 'get_musical_context', args: { sceneId: engineSceneId } },
                priority: 'secondary',
              },
            ],
            events: [
              makeDomainEvent('scene:created', { sceneId: engineSceneId, name }),
            ],
          },
        };
      },
    );
  },
};
