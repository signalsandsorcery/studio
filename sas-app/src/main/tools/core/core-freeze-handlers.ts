/**
 * S-578 (ADR 0006 amendment FZ1-FZ3): `track_freeze` / `track_unfreeze` on a project of the engine core. Tool = button,
 * as on the legacy engine: they run the same service calls the drawer's Freeze tab runs (`freezeTrackByEngineId` /
 * `unfreezeTrackByEngineId`, which fork to core-track-freeze.ts: one render, then ONE `track.freezeSwap`; ONE
 * `track.unfreezeSwap`), as async jobs with the legacy tools' envelopes. The legacy handlers' pre-checks read the
 * music DB (the track kind, a doubled Sampler); here the document answers: every core track is a MIDI track, and a
 * transition scene is refused up front. Nothing here reads or writes the music DB.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreTrack } from '../../services/core-document';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { findTrackBySelector } from '../lib/prerequisites';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

function dependsOnOf(params: Record<string, unknown>): string[] | undefined {
  const d = params.dependsOn;
  return Array.isArray(d) && d.every((x) => typeof x === 'string') ? (d as string[]) : undefined;
}

/** The track (the selector through the prerequisites helpers, which S3 routes to the document), or the refusal. */
async function resolve(
  action: string,
  selector: unknown
): Promise<{ ok: true; projectId: string; trackId: string; trackName: string } | { ok: false; fail: OperationResult }> {
  const a = activeCoreDocument();
  if (!a) return { ok: false, fail: { success: false, action, message: 'The project document is not loaded yet.', error: 'project_not_loaded' } };
  const sel = typeof selector === 'string' ? selector.trim() : '';
  if (!sel) {
    const remediation = mkRemediation('validation_failed', { reason: 'a track selector is required', fix: 'Pass track="<name or id>".', retryable: false });
    return { ok: false, fail: { success: false, action, message: 'a track selector is required', error: 'missing_track', remediation, suggestion: remediationToSuggestion(remediation) } };
  }
  const found = await findTrackBySelector(sel, action);
  if (!found.ok) return { ok: false, fail: found.errorResult };
  const now = activeCoreDocument();
  const place = now ? findCoreTrack(now.doc.project, found.trackId) : null;
  if (!now || !place) return { ok: false, fail: { success: false, action, message: `Track not found: ${sel}`, error: 'track_not_found', remediation: mkRemediation('track_not_found') } };
  if (place.scene.kind.type === 'transition') {
    const remediation = mkRemediation('unsupported_value', {
      reason: `"${found.trackName}" belongs to a TRANSITION scene: transition fades are live volume automation, and a frozen stem would apply them twice. Freeze the source/target scenes instead.`,
    });
    return { ok: false, fail: { success: false, action, message: remediation.reason, error: 'transition_unsupported', remediation, suggestion: remediationToSuggestion(remediation) } };
  }
  return { ok: true, projectId: now.state.id, trackId: found.trackId, trackName: found.trackName };
}

const trackFreeze: Handler = async (params) => {
  const action = 'track_freeze';
  const t = await resolve(action, params.track);
  if (!t.ok) return t.fail;
  const force = params.force === true;
  const [{ startAsyncJob }, { freezeTrackByEngineId }, { freezeFailure, freezeStateChanges }] = await Promise.all([
    import('../../services/async-job-helper'),
    import('../../services/track-freeze-service'),
    import('../track-freeze-tools'),
  ]);
  return startAsyncJob(
    {
      toolName: action,
      metadata: { projectId: t.projectId, trackId: t.trackId, trackName: t.trackName },
      etaSeconds: { min: 5, max: 90 },
      blockingDownstream: ['play_scene'],
      resultLabel: 'track freeze',
      dependsOn: dependsOnOf(params),
    },
    async (reportProgress) => {
      try {
        reportProgress(10, `Rendering fader-neutral stem for "${t.trackName}"…`);
        const { state, rendered, warnings } = await freezeTrackByEngineId(t.trackId, { force });
        reportProgress(100, 'Track frozen');
        // S-821: what the stem's render named (a built-in passed through, the track's audio not heard), never a failure
        const noted = warnings && warnings.length > 0 ? warnings : null;
        return {
          ok: true,
          data: {
            success: true,
            action,
            message:
              (rendered
                ? `Froze "${t.trackName}": stem rendered; plugins disabled; mix controls stay live.`
                : `"${t.trackName}" is frozen (its stem is up to date).`) +
              (noted ? ` Note: ${noted.map((w) => w.replace(/^[A-Z_]+: /, '')).join(' ')}` : ''),
            changes: { ...freezeStateChanges(t.trackName, t.trackId, state), rendered, ...(noted ? { warnings: noted } : {}) },
            events: [makeDomainEvent('track:frozen', { trackId: t.trackId, rendered })],
            nextSteps: [
              {
                description: 'Unfreeze to edit the sound again',
                cli: `sas track_unfreeze --track ${t.trackId}`,
                mcp: { tool: 'track_unfreeze', args: { track: t.trackId } },
                priority: 'secondary' as const,
              },
            ],
          },
        };
      } catch (error: unknown) {
        return freezeFailure(error, `Failed to freeze "${t.trackName}"`);
      }
    }
  );
};

const trackUnfreeze: Handler = async (params) => {
  const action = 'track_unfreeze';
  const t = await resolve(action, params.track);
  if (!t.ok) return t.fail;
  const [{ startAsyncJob }, { unfreezeTrackByEngineId }, { freezeFailure, freezeStateChanges }] = await Promise.all([
    import('../../services/async-job-helper'),
    import('../../services/track-freeze-service'),
    import('../track-freeze-tools'),
  ]);
  return startAsyncJob(
    {
      toolName: action,
      metadata: { projectId: t.projectId, trackId: t.trackId, trackName: t.trackName },
      etaSeconds: { min: 1, max: 10 },
      blockingDownstream: [],
      resultLabel: 'track unfreeze',
      dependsOn: dependsOnOf(params),
    },
    async (reportProgress) => {
      try {
        reportProgress(20, `Restoring "${t.trackName}" plugin chain…`);
        const state = await unfreezeTrackByEngineId(t.trackId);
        reportProgress(100, 'Track unfrozen');
        return {
          ok: true,
          data: {
            success: true,
            action,
            message: `Unfroze "${t.trackName}": plugin chain restored.`,
            changes: freezeStateChanges(t.trackName, t.trackId, state),
            events: [makeDomainEvent('track:unfrozen', { trackId: t.trackId })],
            nextSteps: [
              {
                description: 'Freeze again after editing',
                cli: `sas track_freeze --track ${t.trackId}`,
                mcp: { tool: 'track_freeze', args: { track: t.trackId } },
                priority: 'secondary' as const,
              },
            ],
          },
        };
      } catch (error: unknown) {
        return freezeFailure(error, `Failed to unfreeze "${t.trackName}"`);
      }
    }
  );
};

export const CORE_FREEZE_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  track_freeze: trackFreeze,
  track_unfreeze: trackUnfreeze,
};
