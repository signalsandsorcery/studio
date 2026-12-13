/**
 * Bulk Add Service
 *
 * Orchestrates the creation of 4-12 genre-appropriate tracks with presets
 * and MIDI for a scene in one operation. Uses the LLM to plan the arrangement,
 * creates tracks in the engine sequentially, then generates MIDI concurrently.
 */

import { LLMService } from './llm-service';
import { createTrackWithEngine } from './track-service';
import { generateMidi } from '../tools/generation-midi-tools';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { assertTrackInScene } from './root-track-guard';
import { ARRANGEMENT_ROLES, isValidInstrumentType } from '../../music-engine/constants/instrument-classification';
import type {
  BulkAddRequest,
  BulkAddProgress,
  BulkAddResult,
  BulkAddTrackPlan,
  BulkAddPlannedEvent,
  BulkAddTrackUpdateEvent,
} from '../../shared/types/bulk-add.types';
import { trackBulkAddStarted, trackBulkAddCompleted, trackBulkAddFailed } from './analytics';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

/** Minimum and maximum tracks for bulk generation */
const MIN_TRACKS = 4;
const MAX_TRACKS = 12;

/** Max concurrent LLM requests to avoid Gemini rate-limiting / 504 timeouts */
const LLM_CONCURRENCY_LIMIT = 12;

/**
 * Run an array of async task factories with a concurrency limit.
 * Returns PromiseSettledResult<T>[] in original order (same contract as Promise.allSettled).
 */
async function runWithConcurrencyLimit<T>(
  tasks: (() => Promise<T>)[],
  limit: number
): Promise<PromiseSettledResult<T>[]> {
  const results: PromiseSettledResult<T>[] = new Array(tasks.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < tasks.length) {
      const i = nextIndex++;
      try {
        const value = await tasks[i]();
        results[i] = { status: 'fulfilled', value };
      } catch (reason) {
        results[i] = { status: 'rejected', reason };
      }
    }
  }

  const workers: Promise<void>[] = [];
  for (let w = 0; w < Math.min(limit, tasks.length); w++) {
    workers.push(worker());
  }
  await Promise.all(workers);

  return results;
}

/** Active bulk generations by sceneId (prevents double-clicks) */
const activeGenerations = new Set<string>();

/**
 * System prompt for the LLM arrangement planner
 */
function buildPlanningSystemPrompt(): string {
  return `You are a music arranger. Plan an arrangement of synth tracks for a given genre and prompt.

Available roles: ${ARRANGEMENT_ROLES.join(', ')}

Rules:
- Return 4-12 tracks depending on genre complexity
- MUST include exactly 1 bass track
- NEVER use "drums" as a role — always use specific categories: kicks, snares, hats, perc, 808s
- NEVER use "arp" as a role — arpeggios are a playing style. Use lead, keys, or another melodic role instead
- NEVER use "chords" as a role — chord stabs and comping are a playing style. Use keys, pads, or strings and describe the chordal style in the description (e.g., "keys: rhythmic stabs", "pads: slow chordal swell")
- Each track must map 1:1 to a single instrument
- Include 1-2 rhythmic elements. Choose from: kicks, 808s, snares, hats, perc.
- 808s are an excellent option (not required) for genres where sub-bass low-end is part of the style — e.g. modern hip-hop, trap, drill, dubstep, techno, phonk. Treat 808s as a peer of kicks rather than an afterthought; pick whichever fits the genre.
- Include 1-2 harmonic elements (keys, pads, strings, plucked)
- Optionally add melodic/color elements (lead, bells, brass, winds, atmospheres)
- Each description must be vivid, genre-specific, and give clear musical direction for MIDI generation
- Descriptions should reference the genre style and suggest rhythmic patterns, articulations, or textures
- Descriptions MUST NOT include any tonal or structural information: no keys, scales, modes, chords, chord progressions, time signatures, bar counts, or BPM — tonal context is injected separately during MIDI generation
- Each description MUST begin by naming the instrument role (e.g., "kicks: ..." or "bass: ...")
- Order tracks by priority: rhythm first (1-2), then bass (3), then harmony (4-5), then melody/color (6+)
- Priority values must be sequential starting from 1

Return ONLY valid JSON with no markdown formatting:
{"tracks":[{"role":"kicks","description":"kicks: punchy four-on-the-floor pattern with slight ghost notes on the offbeats","priority":1}]}`;
}

/**
 * Build the user prompt for arrangement planning
 */
function buildPlanningUserPrompt(request: Pick<BulkAddRequest, 'genre' | 'contractPrompt' | 'bpm'>): string {
  return `Genre: "${request.genre || 'electronic'}"
Prompt: "${request.contractPrompt}"
BPM: ${request.bpm}

Plan the arrangement.`;
}

/**
 * Parse and validate the LLM's track plan response
 */
function parsePlanResponse(response: string): BulkAddTrackPlan[] {
  // Strip markdown code fences if present
  let cleaned = response.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
  }

  const parsed: unknown = JSON.parse(cleaned);

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('LLM response is not a valid object');
  }

  const obj = parsed as Record<string, unknown>;
  const tracks = obj.tracks;

  if (!Array.isArray(tracks)) {
    throw new Error('LLM response missing "tracks" array');
  }

  const plans: BulkAddTrackPlan[] = [];
  for (const track of tracks) {
    if (typeof track !== 'object' || track === null) continue;
    const t = track as Record<string, unknown>;
    if (typeof t.role !== 'string' || typeof t.description !== 'string') continue;

    let role: string = t.role;

    // Defensive remapping: "drums" → "kicks"
    if (role === 'drums') {
      console.warn('[BulkAdd] LLM returned "drums" role — remapping to "kicks"');
      role = 'kicks';
    }

    // Defensive remapping: "arp" → "lead" (arpeggios are a playing style, not an instrument)
    if (role === 'arp') {
      console.warn('[BulkAdd] LLM returned "arp" role — remapping to "lead"');
      role = 'lead';
    }

    // Defensive remapping: "chords" → "keys" (chord stabs / comping are a playing style;
    // no Surge XT preset directory backs "chords", so the role label was misleading
    // — the user-visible "chords:" prefix would map to a Keys/Pianos preset anyway)
    if (role === 'chords') {
      console.warn('[BulkAdd] LLM returned "chords" role — remapping to "keys"');
      role = 'keys';
    }

    // Skip invalid roles
    if (!isValidInstrumentType(role)) {
      console.warn(`[BulkAdd] Skipping track with unknown role: "${role}"`);
      continue;
    }

    plans.push({
      role,
      description: t.description,
      priority: typeof t.priority === 'number' ? t.priority : plans.length + 1,
    });
  }

  // Clamp to valid range
  if (plans.length < MIN_TRACKS) {
    throw new Error(`LLM returned only ${plans.length} tracks (minimum ${MIN_TRACKS})`);
  }

  return plans.slice(0, MAX_TRACKS).sort((a, b) => a.priority - b.priority);
}

/**
 * J2 (S-871): the arrangement plan alone (the LLM's track list, parsed and clamped as executeBulkAdd plans it), for
 * the panels' composeScene on a project of the engine core (core-host-methods.ts), which creates the tracks through
 * the document instead. Throws when the plan cannot be parsed.
 */
export async function planBulkAddTracks(request: Pick<BulkAddRequest, 'genre' | 'contractPrompt' | 'bpm'>): Promise<BulkAddTrackPlan[]> {
  const planResponse = await LLMService.getInstance().generate({
    system: buildPlanningSystemPrompt(),
    user: buildPlanningUserPrompt(request),
  });
  return parsePlanResponse(planResponse);
}

/**
 * Execute bulk track generation for a scene
 */
export async function executeBulkAdd(
  request: BulkAddRequest,
  callbacks: {
    onProgress: (progress: BulkAddProgress) => void;
    onPlanned: (event: BulkAddPlannedEvent) => void;
    onTrackUpdate: (event: BulkAddTrackUpdateEvent) => void;
  }
): Promise<BulkAddResult> {
  const { onProgress, onPlanned, onTrackUpdate } = callbacks;
  // Deduplication guard
  if (activeGenerations.has(request.sceneId)) {
    return {
      success: false,
      tracksCreated: 0,
      tracksFailed: 0,
      errors: ['Bulk generation already in progress for this scene'],
    };
  }

  activeGenerations.add(request.sceneId);
  const bulkAddStartTime = Date.now();

  try {
    // Phase 1: Plan tracks via LLM
    onProgress({
      phase: 'planning',
      currentTrack: 0,
      totalTracks: 0,
      currentTrackDescription: '',
      message: 'Planning arrangement...',
      sceneId: request.sceneId,
    });

    const llm = LLMService.getInstance();
    const planResponse = await llm.generate({
      system: buildPlanningSystemPrompt(),
      user: buildPlanningUserPrompt(request),
    });

    console.log('[BulkAdd] LLM plan response:', planResponse);

    let plans: BulkAddTrackPlan[];
    try {
      plans = parsePlanResponse(planResponse);
    } catch (parseError) {
      console.error('[BulkAdd] Failed to parse LLM plan:', parseError);
      onProgress({
        phase: 'error',
        currentTrack: 0,
        totalTracks: 0,
        currentTrackDescription: '',
        message: 'Failed to plan arrangement',
        sceneId: request.sceneId,
      });
      return {
        success: false,
        tracksCreated: 0,
        tracksFailed: 0,
        errors: [`Failed to parse arrangement plan: ${parseError instanceof Error ? parseError.message : String(parseError)}`],
      };
    }

    console.log('[BulkAdd] Planned tracks:', plans.map(p => `${p.role}: ${p.description}`));
    trackBulkAddStarted(plans.length);

    // Notify renderer of planned tracks so it can create placeholder UI
    onPlanned({ plans, sceneId: request.sceneId });

    // Phase 2a: Create all tracks in the engine sequentially (fast engine calls)
    interface CreatedTrack {
      planIndex: number;
      plan: BulkAddTrackPlan;
      trackGuid: string;
      trackName: string;
    }
    const createdTracks: CreatedTrack[] = [];
    const errors: string[] = [];
    let tracksFailed = 0;

    // Resolve the engine scene ID ONCE before creating any tracks.
    // This is used for atomic scene assignment via createTrack(sceneId) and
    // as a fallback for pool tracks that need post-creation addTrackToScene().
    const engine = await getSharedEngine();
    let engineSceneId: string | undefined;
    try {
      let sceneResult: Awaited<ReturnType<typeof engine.getOrCreateScene>>;
      try {
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('bulk-add-service: the music DB rows');
      } catch {
        sceneResult = await engine.getOrCreateScene(request.sceneId);
      }
      if (sceneResult.ok && sceneResult.data) {
        engineSceneId = sceneResult.data.sceneId;
      }
    } catch (sceneError) {
      console.error(`[BulkAdd] CRITICAL: Failed to resolve engine scene ID:`, sceneError);
      // Cannot proceed without a valid scene — all tracks would be ROOT orphans
      throw new Error(`Failed to resolve engine scene: ${sceneError instanceof Error ? sceneError.message : String(sceneError)}`);
    }

    if (!engineSceneId) {
      throw new Error('Failed to resolve engine scene ID — aborting bulk add to prevent ROOT-level tracks');
    }

    console.log(`[BulkAdd] Resolved engine scene ID: ${engineSceneId}`);

    // Reserve a contiguous block of track_index slots for the tracks we're
    // about to create. Without this, each parallel/async DB insert would get
    // its index assigned at DB-write completion time — whichever track wins
    // the race lands first — so the final order drifts from the plan. We
    // compute MAX(track_index)+1 ONCE for the scene and hand out indices
    // base, base+1, ..., base+N-1 in plan order.
    const trackIndexBase = 0;
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('bulk-add-service: the music DB rows');
    } catch (err) {
      console.warn('[BulkAdd] Failed to compute track_index base, falling back to 0:', err);
    }

    // Assign scene to deck loop-a so newly created tracks are immediately playable.
    // Skip if another scene is already composing — avoids deck-stealing where the
    // second concurrent compose overwrites the first's deck assignment.
    if (activeGenerations.size <= 1) {
      try {
        await engine.assignSceneToDeck(engineSceneId, 'loop-a');
        console.log(`[BulkAdd] Assigned scene ${engineSceneId} to deck loop-a`);
      } catch (assignErr) {
        console.warn(`[BulkAdd] Failed to assign scene to deck (non-fatal):`, assignErr);
      }
    } else {
      console.log(`[BulkAdd] Skipping deck assignment — ${activeGenerations.size} concurrent compositions active`);
    }

    for (let i = 0; i < plans.length; i++) {
      const plan = plans[i];

      onProgress({
        phase: 'creating',
        currentTrack: i + 1,
        totalTracks: plans.length,
        currentTrackDescription: plan.description,
        message: `Creating track ${i + 1}/${plans.length}: ${plan.role}`,
        sceneId: request.sceneId,
      });

      try {
        onTrackUpdate({ planIndex: i, status: 'creating', sceneId: request.sceneId });

        // Use createTrackWithEngine directly with suppressScannerNotify to avoid
        // triggering renderer reloads during bulk generation (prevents duplicate tracks).
        // Pass sceneId (DB UUID) so DB persistence uses the correct scene.
        // Pass prompt here so the single saveTrackToDatabase call inside
        // createTrackWithEngine persists everything in one shot — a second
        // saveTrackToDatabase without an `id` would create a duplicate row.
        const createResult = await createTrackWithEngine({
          name: `Track ${i + 1}`,
          role: plan.role,
          sceneId: request.sceneId,
          engineSceneId: engineSceneId,
          suppressScannerNotify: true,
          pluginId: '@signalsandsorcery/synth-generator',
          contentType: 'midi',
          prompt: plan.description,
          trackIndex: trackIndexBase + i,
        });

        const trackGuid = createResult.engineTrackId;
        const trackName = createResult.trackName;

        console.log(`[BulkAdd] Created track ${i + 1}: "${trackName}" (${trackGuid})`);

        // Pool tracks bypass atomic scene assignment (they were created at ROOT
        // for pre-allocation). Explicitly move them into the scene and verify.
        // If this fails, DELETE the track to prevent ROOT-level audio bleed.
        const inScene = await assertTrackInScene(trackGuid, 'BulkAdd');
        if (!inScene) {
          console.warn(`[BulkAdd] Track ${trackName} not in scene after creation — attempting addTrackToScene`);
          const addResult = await engine.addTrackToScene(trackGuid, engineSceneId);
          if (!addResult.ok) {
            console.error(`[BulkAdd] CRITICAL: Failed to parent track ${trackName} in scene: ${addResult.error}`);
            // Delete the orphaned track to prevent it from playing in all scenes
            await engine.deleteTrack(trackGuid);
            throw new Error(`Track ${trackName} could not be assigned to scene — deleted to prevent audio bleed`);
          }
          // Verify again after the explicit move
          const verifiedInScene = await assertTrackInScene(trackGuid, 'BulkAdd-verify');
          if (!verifiedInScene) {
            console.error(`[BulkAdd] CRITICAL: Track ${trackName} STILL at ROOT after addTrackToScene — deleting`);
            await engine.deleteTrack(trackGuid);
            throw new Error(`Track ${trackName} stuck at ROOT level — deleted to prevent audio bleed`);
          }
        }

        // Add track to deck so it's immediately playable during compose
        try {
          await engine.deckAddTrack(trackGuid, 'loop-a');
        } catch (deckErr) {
          console.warn(`[BulkAdd] deckAddTrack failed for ${trackName} (non-fatal):`, deckErr);
        }

        createdTracks.push({ planIndex: i, plan, trackGuid, trackName });
      } catch (trackError) {
        const errorMsg = trackError instanceof Error ? trackError.message : String(trackError);
        console.error(`[BulkAdd] Failed to create track ${i + 1} (${plan.role}):`, errorMsg);
        errors.push(`${plan.role}: ${errorMsg}`);
        tracksFailed++;
        onTrackUpdate({ planIndex: i, status: 'failed', error: errorMsg, sceneId: request.sceneId });
      }
    }

    // Phase 2b: Generate MIDI for all tracks concurrently
    // The EngineClient write queue handles TCP backpressure, so concurrent
    // generateMidi() calls are safe. LLM HTTP calls (~80% of time) run in parallel.
    const chordProgressionStr = request.chords.join(' ');
    let tracksCreated = 0;

    onProgress({
      phase: 'creating',
      currentTrack: 0,
      totalTracks: createdTracks.length,
      currentTrackDescription: '',
      message: `Generating MIDI for ${createdTracks.length} tracks...`,
      sceneId: request.sceneId,
    });

    const midiTasks = createdTracks.map(({ planIndex, plan, trackGuid, trackName }: CreatedTrack) => {
      return async (): Promise<void> => {
        const midiResult = await generateMidi({
          track: trackName,
          trackGuid: trackGuid,
          role: plan.role,
          key: request.key.tonic,
          mode: request.key.mode,
          bars: request.bars,
          description: plan.description,
          chordProgression: chordProgressionStr,
        });

        if (!midiResult.success) {
          throw new Error(midiResult.error || 'MIDI generation failed');
        }

        console.log(`[BulkAdd] Generated MIDI for "${trackName}" (${plan.role})`);
        tracksCreated++;

        // The MIDI and preset went to the retired music DB (D-672): the scene's track rows came back empty from the
        // binding service (no project bound), so no row matched and nothing was persisted.

        // Look up the database UUID for this track so the renderer can enable controls
        // CRITICAL: scope by project_id to prevent cross-project track leakage
        let dbTrackId: string | undefined;
        try {
          // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
          throw new LegacyDatabaseRetiredError('bulk-add-service: the track row');
        } catch (dbLookupErr) {
          console.warn(`[BulkAdd] Failed to look up dbTrackId for ${trackGuid}:`, dbLookupErr);
        }

        // Report completion incrementally so loading bars clear as each track finishes
        onTrackUpdate({
          planIndex,
          status: 'completed',
          trackData: {
            trackId: trackName,
            trackGuid,
            trackName,
            role: plan.role,
            prompt: plan.description,
            dbTrackId,
          },
          sceneId: request.sceneId,
        });
      };
    });
    // Use adaptive concurrency based on engine stress level
    const { getAdaptiveConcurrencyLimit } = await import('./engine-load-guard');
    const effectiveLimit = getAdaptiveConcurrencyLimit(LLM_CONCURRENCY_LIMIT);
    if (effectiveLimit < LLM_CONCURRENCY_LIMIT) {
      console.log(`[BulkAdd] Reduced concurrency from ${LLM_CONCURRENCY_LIMIT} to ${effectiveLimit} due to engine stress`);
    }
    const midiResults = await runWithConcurrencyLimit(midiTasks, effectiveLimit);

    // Report failures for any tasks that threw
    for (let i = 0; i < midiResults.length; i++) {
      const result = midiResults[i];
      if (result.status === 'rejected') {
        const { planIndex, plan } = createdTracks[i];
        const errorMsg = result.reason instanceof Error ? result.reason.message : String(result.reason);
        console.error(`[BulkAdd] MIDI generation failed for ${plan.role}:`, errorMsg);
        errors.push(`${plan.role}: ${errorMsg}`);
        tracksFailed++;
        onTrackUpdate({ planIndex, status: 'failed', error: errorMsg, sceneId: request.sceneId });
      }
    }

    // Phase 3: Complete
    const success = tracksCreated > 0;
    onProgress({
      phase: 'complete',
      currentTrack: plans.length,
      totalTracks: plans.length,
      currentTrackDescription: '',
      message: success
        ? `Created ${tracksCreated} tracks${tracksFailed > 0 ? ` (${tracksFailed} failed)` : ''}`
        : 'All tracks failed to create',
      sceneId: request.sceneId,
    });

    if (success) {
      trackBulkAddCompleted(tracksCreated, Date.now() - bulkAddStartTime);
    } else {
      trackBulkAddFailed(errors.join('; '));
    }

    return { success, tracksCreated, tracksFailed, errors };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    console.error('[BulkAdd] Bulk generation failed:', errorMsg);
    trackBulkAddFailed(errorMsg);

    onProgress({
      phase: 'error',
      currentTrack: 0,
      totalTracks: 0,
      currentTrackDescription: '',
      message: `Bulk generation failed: ${errorMsg}`,
      sceneId: request.sceneId,
    });

    return {
      success: false,
      tracksCreated: 0,
      tracksFailed: 0,
      errors: [errorMsg],
    };
  } finally {
    activeGenerations.delete(request.sceneId);
  }
}

