/**
 * dsl_place_riser — drop an FX one-shot (riser / sweep / downlifter / impact /
 * sub-drop) into the active scene, timed so it ENDS at the scene boundary (or
 * an explicit bar) — the festival build gesture the v3 pack's ~1,400 FX
 * one-shots have been waiting for.
 *
 * Placement math: end-at-seconds − sample duration = clip start. Resolution
 * rides `findSampleBySelector` (EntityResolver, category-hinted to 'fx') so
 * "long white-noise uplifter" picks a real asset with clarification envelopes
 * on ambiguity. No new engine surface — createSampleTrackInScene grew a
 * clipPositionSeconds offset.
 */

import type {
  OperationResult,
  ToolDefinition,
} from '../../shared/types/tool-registry.types';
import { getSharedEngine } from '../../audio-engine/engine-client';
import {
  findSampleBySelector,
  requireActiveSceneAsync,
  requireProjectAsync,
} from './lib/prerequisites';
import { engineFailureRemediation, mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

export const ROLE_QUERIES: Readonly<Record<string, string>> = {
  riser: 'riser uplifter build tension',
  sweep: 'sweep whoosh transition',
  downlifter: 'downlifter fall descend',
  impact: 'impact boom hit',
  'sub-drop': 'sub drop bass fall',
};

const dsl_place_riser: ToolDefinition = {
  name: 'dsl_place_riser',
  cli: {
    command: 'riser',
    examples: [
      'sas riser',
      'sas run dsl_place_riser -p description="long white-noise uplifter"',
      'sas run dsl_place_riser -p role=impact -p endAtBar=1',
      'sas run dsl_place_riser -p role=downlifter',
    ],
  },
  description: `Place an FX one-shot (riser / sweep / downlifter / impact / sub-drop) on a new audio track in the active scene, timed to END exactly at the scene boundary — so the build resolves ON the next drop. endAtBar retimes it (e.g. impact ON bar 1: endAtBar=1 lands the hit at the top).

WHEN TO USE: "add a riser", "build into the drop", "put an impact on the downbeat", "sweep out of this section". The sample comes from the library's FX one-shots (v3 drum pack ships risers/downlifters/impacts/sub-drops/sweeps); description refines the pick ("long white-noise uplifter", "808 sub drop").
WHEN NOT TO USE: For a generated riser matched to key/BPM use audio_texture_generate (async, Lyria). For filter-sweeping an EXISTING track use dsl_animate_add (type dj-filter or riser); for a whole panel use dsl_bus_motion (preset sweep-up or sweep-down).
INPUTS: role = riser | sweep | downlifter | impact | sub-drop (default riser — sets the search flavor and the default timing). description (optional) — free-text pick refinement, overrides the role's default query. endAtBar (optional) — the 1-BASED bar the one-shot should finish at the START of; default = the scene end (loops seamlessly into the next pass/scene).
OUTPUTS: success → { changes: { trackId, trackName, sample, startSeconds, endsAtSeconds, endsAt } } + track:created event. Failure → 'no_project_bound', 'sample_lib_not_indexed' / 'track_not_found' (no matching FX one-shot — install the v3 drum pack or import_samples), 'clarification_needed', 'engine_unreachable'.`,
  inputSchema: {
    type: 'object',
    properties: {
      role: {
        type: 'string',
        enum: Object.keys(ROLE_QUERIES),
        description: 'FX one-shot flavor (default riser).',
      },
      description: {
        type: 'string',
        description: 'Free-text refinement for the sample pick, e.g. "long white-noise uplifter".',
      },
      endAtBar: {
        type: 'number',
        description: '1-based bar whose START the one-shot ends at (default: the scene end).',
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_place_riser';

    const role = typeof params.role === 'string' && ROLE_QUERIES[params.role] ? params.role : 'riser';
    const selector =
      typeof params.description === 'string' && params.description.trim().length > 0
        ? params.description.trim()
        : ROLE_QUERIES[role];

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const sceneGate = await requireActiveSceneAsync(action);
    if (!sceneGate.ok) return sceneGate.errorResult;

    const sampleGate = await findSampleBySelector(selector, action, { category: 'fx' });
    if (!sampleGate.ok) return sampleGate.errorResult;

    try {
      const { getSampleLibraryService } = await import('../services/sample-library-service');
      const sampleRow = getSampleLibraryService().getSampleById(sampleGate.sampleId);
      if (!sampleRow) {
        const base = mkRemediation('track_not_found', {
          reason: `Sample ${sampleGate.sampleFilename} vanished from the library.`,
        });
        return {
          success: false,
          action,
          message: 'Resolved sample no longer exists',
          error: 'sample_missing',
          remediation: base,
          suggestion: remediationToSuggestion(base),
        };
      }

      // Scene shape → where "the end" is, in seconds.
      const engine = await getSharedEngine();
      const bpmResult = await engine.transportGetBPM();
      const bpm = bpmResult.ok && typeof bpmResult.data === 'number' && bpmResult.data > 0
        ? bpmResult.data
        : 120;
      // A core project takes the core route (tool-core-classification). The rest of this legacy body (the scene's
      // bar shape and the riser placement) needed the retired music DB (D-672): it throws as getDatabase() did there,
      // and the catch below answers it as before.
      throw new LegacyDatabaseRetiredError(`${action}: scene ${sceneGate.sceneId} at ${bpm} bpm`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const base = engineFailureRemediation(err, { reason: msg });
      return {
        success: false,
        action,
        message: `Riser placement failed: ${msg}`,
        error: msg,
        remediation: base,
        suggestion: remediationToSuggestion(base),
      };
    }
  },
};

export const riserTools: ToolDefinition[] = [dsl_place_riser];
