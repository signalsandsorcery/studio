/**
 * S-639 B4 (D-499 headless parity): `dsl_place_riser` (riser-tools.ts) on a project of the engine core. The legacy
 * reply and timing (the one-shot ENDS at the scene end, or at the start of `endAtBar`), through the loops panel's own
 * buttons' path (core-sample-handlers.ts `add_sample_track`): its `createSampleTrack` (the clip at the scene start),
 * then its `setAudioOffsetSamples` (the clip moved to `end - duration`), in the call's plan group (one undo step).
 *
 * Differences, on purpose:
 *   - the timing reads the document: the tempo, the scene's meter and bar count, and the clip's own length at its
 *     own rate (the legacy read the DB scene row and the library's duration);
 *   - no fit: a one-shot is placed as it is (the legacy's createSampleTrackInScene did not fit either);
 *   - a refused move takes the new track out again (the loops panel's deleteSampleTrack, same group) and says so;
 *   - no music-DB row (D-488); the sample library is read only.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { PluginTrackHandle } from '../../../shared/types/plugin-sdk.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { coreScenes, findCoreTrack, type CoreDocument, type CoreScene } from '../../services/core-document';
import { projectSampleCandidates } from '../../services/core-project-samples';
import { findSampleBySelector } from '../lib/prerequisites';
import { ROLE_QUERIES } from '../riser-tools';
import { LOOPS_PLUGIN_ID, invokeHost } from './core-sample-handlers';
import { hostErrorText } from './core-panel-route';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

function refuse(action: string, message: string, error: string, reason: string, code: 'validation_failed' | 'track_not_found' | 'engine_unreachable' = 'validation_failed'): OperationResult {
  const base = mkRemediation(code, { reason });
  return { success: false, action, message, error, remediation: base, suggestion: remediationToSuggestion(base) };
}

function activeScene(doc: CoreDocument): CoreScene | null {
  const active = doc.session.decks['loop-a'].activeSceneId;
  const all = coreScenes(doc.project);
  return all.find((s) => s.scene.id === active)?.scene ?? all[0]?.scene ?? null;
}

const dslPlaceRiser: Handler = async (params) => {
  const action = 'dsl_place_riser';
  const role = typeof params.role === 'string' && ROLE_QUERIES[params.role] ? params.role : 'riser';
  const selector = typeof params.description === 'string' && params.description.trim().length > 0 ? params.description.trim() : (ROLE_QUERIES[role] as string);
  const doc = activeCoreDocument()?.doc;
  if (!doc) return refuse(action, 'The project document is not loaded yet.', 'not_loaded', 'The project document is not loaded yet.', 'engine_unreachable');
  const scene = activeScene(doc);
  if (!scene) return refuse(action, 'The project has no scene', 'no_scene', 'Create a scene first (scene_create).');

  const sampleGate = await findSampleBySelector(selector, action, { category: 'fx' }, await projectSampleCandidates());
  if (!sampleGate.ok) return sampleGate.errorResult;

  // the legacy timing, from the document: seconds per bar from the meter (a bar is num × 4/den quarter notes)
  const bpm = doc.project.tempo > 0 ? doc.project.tempo : 120;
  const barQn = (scene.meter.num * 4) / scene.meter.den;
  const loopQn = scene.lengthBars * barQn;
  const secondsPerBar = barQn * (60 / bpm);
  const loopSeconds = loopQn * (60 / bpm);
  let endsAtSeconds = loopSeconds;
  let endsAt = 'the scene end';
  if (typeof params.endAtBar === 'number' && Number.isFinite(params.endAtBar) && params.endAtBar >= 1) {
    endsAtSeconds = (params.endAtBar - 1) * secondsPerBar;
    endsAt = `the start of bar ${Math.floor(params.endAtBar)}`;
    if (loopSeconds > 0 && endsAtSeconds > loopSeconds) {
      return refuse(action, 'endAtBar is beyond the scene', 'Invalid input', `endAtBar=${params.endAtBar} is beyond the scene's ${Math.round(loopQn / barQn)} bars.`);
    }
  }
  if (loopSeconds <= 0 && endsAt === 'the scene end') {
    return refuse(action, 'Scene length unknown', 'Invalid input', 'The scene has no bar count yet — pass endAtBar explicitly.');
  }

  const name = `${role.charAt(0).toUpperCase()}${role.slice(1)}`;
  let handle: PluginTrackHandle;
  try {
    handle = await invokeHost<PluginTrackHandle>(LOOPS_PLUGIN_ID, 'createSampleTrack', [sampleGate.sampleId, { name }], scene.id);
  } catch (err: unknown) {
    return refuse(action, `Riser placement failed: ${hostErrorText(err)}`, hostErrorText(err), hostErrorText(err), 'engine_unreachable');
  }
  const clip = findCoreTrack(activeCoreDocument()?.doc.project ?? doc.project, handle.id)?.track.audioClips[0];
  if (!clip || clip.rate <= 0) {
    return refuse(action, 'Riser placement failed: the new track holds no audio clip', 'no_clip', 'The loops panel made the track but no clip is in the document.', 'engine_unreachable');
  }
  const durationSeconds = clip.lengthFrames / clip.rate;
  const startSeconds = Math.max(0, endsAtSeconds - durationSeconds);
  const offset = Math.round(startSeconds * clip.rate);
  if (offset > 0) {
    try {
      await invokeHost<unknown>(LOOPS_PLUGIN_ID, 'setAudioOffsetSamples', [handle.id, offset], undefined);
    } catch (err: unknown) {
      let out = 'the track was taken out again';
      try {
        await invokeHost<unknown>(LOOPS_PLUGIN_ID, 'deleteSampleTrack', [handle.id], undefined);
      } catch (delErr: unknown) {
        out = `the track could not be taken out (${hostErrorText(delErr)}); delete it or undo`;
      }
      return refuse(action, `Riser placement failed: the clip could not be moved to ${startSeconds.toFixed(2)}s (${hostErrorText(err)}); ${out}`, hostErrorText(err), hostErrorText(err), 'engine_unreachable');
    }
  }

  return {
    success: true,
    action,
    message: `Placed "${sampleGate.sampleFilename}" (${durationSeconds.toFixed(1)}s ${role}) on "${handle.name}", ending at ${endsAt} (starts ${startSeconds.toFixed(2)}s in).`,
    changes: {
      trackId: handle.id,
      engineTrackId: handle.id,
      trackName: handle.name,
      sample: sampleGate.sampleFilename,
      role,
      startSeconds,
      endsAtSeconds,
      endsAt,
    },
    events: [makeDomainEvent('track:created', { sceneId: scene.id, trackId: handle.id, displayName: handle.name, kind: 'sample' })],
    nextSteps: [
      {
        description: 'Trim the level if the one-shot is hot',
        cli: `sas run dsl_track_volume -p track=${JSON.stringify(handle.name)} -p volumeDb=-6`,
        mcp: { tool: 'dsl_track_volume', args: { track: handle.name, volumeDb: -6 } },
        priority: 'secondary',
      },
      {
        description: "Answer the build with an impact on the next scene's downbeat",
        cli: 'sas run dsl_place_riser -p role=impact -p endAtBar=1',
        mcp: { tool: 'dsl_place_riser', args: { role: 'impact', endAtBar: 1 } },
        priority: 'secondary',
      },
    ],
  };
};

/** The S-639 B4 riser tool's core handler (spread into CORE_TOOL_HANDLERS). */
export const CORE_RISER_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  dsl_place_riser: dslPlaceRiser,
};
