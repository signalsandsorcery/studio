/**
 * Track Freeze Tools — the agent surface over track-freeze-service
 * (deep-freeze-and-export.md Phase 1; §9 "one primitive, two surfaces").
 *
 * `track_freeze` / `track_unfreeze` are the primitive: render a
 * fader-neutral stem onto the SAME track and disable its sound chain (or the
 * reverse). Volume / pan / mute / solo stay live in both states — freezing
 * never moves the user's mix. `scene_freeze` is deliberately just a BATCH
 * over the same per-track service (scene ❄️ state is derived, never stored);
 * per-track failures report individually.
 *
 * Renders take seconds-to-minutes, so mutations ride startAsyncJob like
 * every other long-running tool.
 */

import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import type { Remediation } from '../../shared/types/tool-result';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { findTrackBySelector, findSceneBySelector, requireProjectAsync } from './lib/prerequisites';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { startAsyncJob } from '../services/async-job-helper';
import {
  doubledSamplerFreezeRefusal,
  doubledSamplerUnfreezeRefusal,
  freezeTrackByEngineId,
  unfreezeTrackByEngineId,
  TrackFreezeError,
  type TrackFreezeState,
} from '../services/track-freeze-service';

/**
 * v1 freezes synth tracks only, and never in TRANSITION scenes (their fades
 * are live volume automation — a stem would apply them twice). Verified
 * synchronously (cheap DB read) so bad selections fail fast with a typed
 * remediation instead of a queued job that errors later.
 */
async function precheckSynthKind(
  action: string,
  engineTrackId: string,
  trackName: string
): Promise<OperationResult | null> {
  const { projectBindingService } = await import('../../music-engine/services/project-binding-service');
  const projectId = projectBindingService.getCurrentProject()?.id;
  if (!projectId) return null; // requireProjectAsync already gated this
  // The track's kind and scene type were the retired music DB's (D-672); the freeze tools are core-routed on a core
  // project.
  throw new LegacyDatabaseRetiredError(`${action}: kind of ${engineTrackId} (${trackName})`);
}

/** The operation a `duplicate_sampler` refusal stopped (the service's typed `details.trigger`). */
type DuplicateSamplerTrigger = 'freeze' | 're-render' | 'unfreeze';

function duplicateSamplerTriggerOf(error: TrackFreezeError): DuplicateSamplerTrigger {
  const trigger = error.details?.trigger;
  return trigger === 'unfreeze' || trigger === 'sound-edit' ? 'unfreeze' : trigger === 're-render' ? 're-render' : 'freeze';
}

/** What doubles it (the service's typed `details.basis`, S-042): the live chain or the freeze snapshot. */
type DuplicateSamplerBasis = 'chain' | 'snapshot';

function duplicateSamplerBasisOf(error: TrackFreezeError): DuplicateSamplerBasis | undefined {
  const basis = error.details?.basis;
  return basis === 'chain' || basis === 'snapshot' ? basis : undefined;
}

/**
 * S-039 (Steve, D-026): a track with a doubled Sampler is refused, and the
 * repair is the USER's alone — a click on Fix in the app's duplicate-Sampler
 * repair card. No tool, CLI or MCP call runs it, so the agent is told to hand
 * it to the user, never to look for a way to fix it or to retry blindly.
 * S-040 (D-027): the same for an unfreeze or re-render whose freeze snapshot
 * would restore a doubled Sampler; the track stays frozen.
 * S-042 (D-028): an unfreeze is also refused when the live chain itself is
 * doubled (`basis` 'chain', often with no snapshot at all), so the unfreeze
 * cause names the snapshot only when the snapshot is what doubles it (a scene
 * batch, which mixes tracks, names neither).
 */
function duplicateSamplerRemediation(
  trigger: DuplicateSamplerTrigger = 'freeze',
  basis?: DuplicateSamplerBasis
): Remediation {
  const unfreezeCause =
    basis === 'snapshot'
      ? ' (the freeze snapshot holds more Samplers than the freeze recorded)'
      : basis === 'chain'
        ? " (the track's live chain holds more Samplers than it should)"
        : '';
  const consequence =
    trigger === 'unfreeze'
      ? `Unfreezing would restore the doubled sound${unfreezeCause}, so nothing was changed and the track stays frozen.`
      : trigger === 're-render'
        ? 'Re-rendering would bake the doubled sound into the stem, so nothing was changed and the track stays frozen.'
        : 'Freezing would bake the doubled sound into the stem, so nothing was changed.';
  const again = trigger === 'unfreeze' ? 'Unfreeze' : trigger === 're-render' ? 'Re-render' : 'Freeze';
  return mkRemediation('validation_failed', {
    reason: `The track has a doubled Sampler (more Samplers than it should, or an extra one switched on). ${consequence}`,
    fix:
      'Tell the user to click Fix on the duplicate-Sampler repair card in the app; only they can run that repair ' +
      `(no tool does). ${again} again after they have. Do not retry before that.`,
    retryable: false,
  });
}

/** The synchronous `track_freeze` / `track_unfreeze` refusal for a doubled Sampler (typed error `duplicate_sampler`). */
function duplicateSamplerResult(action: string, refusal: TrackFreezeError): OperationResult {
  const remediation = duplicateSamplerRemediation(duplicateSamplerTriggerOf(refusal), duplicateSamplerBasisOf(refusal));
  return {
    success: false,
    action,
    message: refusal.message,
    error: 'duplicate_sampler',
    remediation,
    suggestion: remediationToSuggestion(remediation),
  };
}

/**
 * Freezing is engine surgery on a live track, so the service stops playback
 * first and REFUSES (`playback_active`) when it cannot. Lift that into a typed
 * remediation so the agent tells the user "stop playback and retry" instead of
 * re-running a call that will keep failing.
 */
export function freezeFailure(error: unknown, prefix: string): { ok: false; error: string; remediation?: Remediation } {
  const msg = error instanceof Error ? error.message : String(error);
  // S-039: a doubled Sampler (the job path; the handler's pre-check usually catches it first).
  if (error instanceof TrackFreezeError && error.code === 'duplicate_sampler') {
    return {
      ok: false,
      error: `${prefix}: ${msg}`,
      remediation: duplicateSamplerRemediation(duplicateSamplerTriggerOf(error), duplicateSamplerBasisOf(error)),
    };
  }
  // S-036: the unfreeze pre-flight refusals and the version-change confirm.
  // None of these is fixed by retrying — and a retry after a declined confirm
  // would put the same question to the user again.
  if (error instanceof TrackFreezeError && error.code === 'unfreeze_declined') {
    return {
      ok: false,
      error: `${prefix}: ${msg}`,
      remediation: mkRemediation('approval_denied', {
        reason:
          'A plugin changed version since the freeze. Only the user can confirm unfreezing it, in the app\'s ' +
          'dialog, and it was not confirmed. The track is still frozen and still plays.',
        fix: 'Tell the user; do not retry. They can unfreeze the track themselves and confirm the version change.',
        retryable: false,
      }),
    };
  }
  if (error instanceof TrackFreezeError && (error.code === 'preflight_failed' || error.code === 'missing_deps')) {
    return {
      ok: false,
      error: `${prefix}: ${msg}`,
      remediation: mkRemediation('validation_failed', {
        reason: 'The unfreeze pre-flight found something the frozen sound depends on missing or changed. Nothing was changed.',
        fix: 'Tell the user what the message names (the sample file, plugin or frozen audio), then retry once it is back.',
        retryable: false,
      }),
    };
  }
  if (error instanceof TrackFreezeError && error.code === 'rollback_failed') {
    return {
      ok: false,
      error: `${prefix}: ${msg}`,
      remediation: mkRemediation('unknown', {
        reason: 'The restore failed and putting the frozen audio back also failed: the track may be in neither state.',
        fix: 'Tell the user to check the track now; do not retry automatically.',
        retryable: false,
      }),
    };
  }
  if (error instanceof TrackFreezeError && error.code === 'playback_active') {
    return {
      ok: false,
      error: `${prefix}: ${msg}`,
      remediation: mkRemediation('unknown', {
        reason:
          'Freezing swaps the track\'s audio on the engine, which is unsafe under a running deck. ' +
          'Playback could not be stopped automatically — stop playback (deck_stop_all), then retry.',
        retryable: true,
      }),
    };
  }
  if (error instanceof TrackFreezeError && error.code === 'render_failed' && error.details?.cause === 'no-sound') {
    // S-262b: the instrument made no sound for the track's notes (an empty / unloaded patch) — a retry
    // renders the same silence; the user has to look.
    return {
      ok: false,
      error: `${prefix}: ${msg}`,
      remediation: mkRemediation('unknown', {
        reason: 'The track has notes but its instrument rendered pure silence (no patch / samples loaded?). Nothing was frozen; the track stays live.',
        fix: 'Tell the user to open the track\'s instrument and check that it plays (load its patch or preset). Do not retry until then.',
        retryable: false,
      }),
    };
  }
  if (error instanceof TrackFreezeError && error.code === 'plugin_not_ready') {
    // S-299: the plugin did not confirm its fresh prepare — twice (the engine refused both renders
    // before rendering anything); nothing was installed. Same shape as S-262's drop-out.
    return {
      ok: false,
      error: `${prefix}: ${msg}`,
      remediation: mkRemediation('unknown', {
        reason:
          "A sandboxed plugin on this track didn't confirm it was ready for the offline render (its plugin host " +
          'was busy), so the engine rendered nothing. The freeze already retried once; nothing was changed.',
        fix: "Retry the same call once more. If it isn't ready again, tell the user which plugin the message names.",
        retryable: true,
      }),
    };
  }
  if (error instanceof TrackFreezeError && error.code === 'plugin_dropped_out') {
    // S-262: the plugin dropped out twice (the engine refused both renders); nothing was installed.
    return {
      ok: false,
      error: `${prefix}: ${msg}`,
      remediation: mkRemediation('unknown', {
        reason:
          'A sandboxed plugin on this track dropped out during the offline render, so the engine refused it ' +
          '(it never installs silence). The freeze already retried once; nothing was changed.',
        fix: 'Retry the same call once more. If it drops out again, tell the user which plugin the message names.',
        retryable: true,
      }),
    };
  }
  return { ok: false, error: `${prefix}: ${msg}` };
}

export function freezeStateChanges(trackName: string, engineTrackId: string, state: TrackFreezeState): Record<string, unknown> {
  return {
    track: trackName,
    trackId: engineTrackId,
    frozen: state.frozen,
    stale: state.stale,
    staleReasons: state.staleReasons,
    missingDeps: state.missingDeps,
    wavPath: state.wavPath,
  };
}

export const track_freeze: ToolDefinition = {
  name: 'track_freeze',
  scope: 'scene',
  emits: ['track:frozen'],
  cli: {
    command: 'track freeze',
    examples: ['sas track_freeze --track Bass', 'sas track_freeze --track "the synth lead"'],
  },
  description: `Freeze a track: render its full sound chain (instrument + FX) to a FADER-NEUTRAL audio stem, place the stem on the same track, and disable the plugins. The track keeps playing identically — and volume, pan, mute, solo stay fully live (freezing never changes the mix). Frozen tracks survive missing/uninstalled plugins and cost ~zero CPU. Re-running on a stale freeze re-renders it.

PLAYBACK: freezing swaps the track's audio on the engine, so it STOPS PLAYBACK first (the user gets a toast). If playback cannot be stopped it fails with error \`playback_active\` — tell the user to stop playback, then retry.
WHEN TO USE: "freeze the bass", protecting third-party-synth tracks before archiving, cutting CPU on a heavy track, preparing a portable backup.
INPUTS: track (selector — name, GUID, or engine id); force (optional, default false).
FORCE: staleness is detected from what reaches the database, so a sound the app cannot see changing — a third-party instrument's patch edited in ITS OWN window (Massive X, Kontakt, Diva…), or a built-in FX knob — leaves the freeze looking fresh and the OLD stem playing. Pass force=true when the user says the frozen sound is wrong/outdated ("this is the old sound", "re-render the freeze", "it didn't pick up my change"); it re-renders unconditionally.
OUTPUTS: async job → { changes: { track, trackId, frozen, stale, missingDeps, wavPath } }. Sound edits (MIDI, preset, FX) while frozen mark the freeze stale; mixing never does.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track selector — name, GUID, or engine id' },
      force: {
        type: 'boolean',
        description:
          'Re-render the stem even when nothing detectable changed (default false). Use when the frozen sound is known to be out of date — e.g. the instrument was edited in its own plugin window, which the staleness check cannot see.',
      },
      dependsOn: { type: 'array', items: { type: 'string' }, description: 'Job ids to wait for' },
    },
    required: ['track'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string' },
      trackId: { type: 'string' },
      frozen: { type: 'boolean' },
      stale: { type: 'boolean' },
      wavPath: { type: 'string' },
      rendered: { type: 'boolean', description: 'true = a new stem was rendered' },
    },
    required: ['track', 'trackId', 'frozen'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'track_freeze';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(params.track as string, action);
    if (!trackGate.ok) return trackGate.errorResult;
    const { trackId: engineTrackId, trackName } = trackGate;

    const kindFailure = await precheckSynthKind(action, engineTrackId, trackName);
    if (kindFailure) return kindFailure;

    // S-039: a doubled Sampler fails fast with a typed error (read-only check).
    const doubled = await doubledSamplerFreezeRefusal(engineTrackId, { force: params.force === true });
    if (doubled) return duplicateSamplerResult(action, doubled);

    const depsRaw = params.dependsOn;
    const dependsOn =
      Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string') ? (depsRaw as string[]) : undefined;

    return startAsyncJob(
      {
        toolName: 'track_freeze',
        metadata: { projectId: projectGate.project.id, trackId: engineTrackId, trackName },
        etaSeconds: { min: 5, max: 90 },
        blockingDownstream: ['play_scene'],
        resultLabel: 'track freeze',
        dependsOn,
      },
      async (reportProgress) => {
        try {
          reportProgress(10, `Rendering fader-neutral stem for "${trackName}"…`);
          const { state, rendered } = await freezeTrackByEngineId(engineTrackId, {
            force: params.force === true,
          });
          reportProgress(100, 'Track frozen');
          return {
            ok: true,
            data: {
              success: true,
              action,
              message: rendered
                ? `Froze "${trackName}" — stem rendered; plugins disabled; mix controls stay live.`
                : `"${trackName}" is frozen (reused an existing fresh stem).`,
              changes: { ...freezeStateChanges(trackName, engineTrackId, state), rendered },
              events: [makeDomainEvent('track:frozen', { trackId: engineTrackId, rendered })],
              nextSteps: [
                {
                  description: 'Unfreeze to edit the sound again',
                  cli: `sas track_unfreeze --track ${engineTrackId}`,
                  mcp: { tool: 'track_unfreeze', args: { track: engineTrackId } },
                  priority: 'secondary' as const,
                },
                {
                  description: 'Export a portable backup now that the track is frozen',
                  cli: 'sas project_export --output-path ~/Backups/song.sasproj --freeze',
                  mcp: {
                    tool: 'project_export',
                    args: { outputPath: '~/Backups/song.sasproj', freeze: true },
                  },
                  priority: 'secondary' as const,
                },
              ],
            },
          };
        } catch (error: unknown) {
          return freezeFailure(error, `Failed to freeze "${trackName}"`);
        }
      }
    );
  },
};

export const track_unfreeze: ToolDefinition = {
  name: 'track_unfreeze',
  scope: 'scene',
  emits: ['track:unfrozen'],
  cli: {
    command: 'track unfreeze',
    examples: ['sas track_unfreeze --track Bass'],
  },
  description: `Unfreeze a frozen track: remove its stem and re-enable the instrument + FX chain exactly as it was (including per-FX bypass flags). Volume, pan, mute, solo were live the whole time and are untouched. The freeze stem is KEPT on disk — re-freezing an unchanged track is instant. Refuses (with the plugin list) when the track's plugins are missing on this machine — install them, or rescan plugins if they were blacklisted, then retry.

PLAYBACK: restoring the live chain is the same engine surgery as freezing, so it STOPS PLAYBACK first (toast); \`playback_active\` means it could not, and the user must stop playback and retry.
WHEN TO USE: "unfreeze the bass", editing a frozen track's sound (MIDI, preset, FX).
INPUTS: track (selector).
OUTPUTS: async job → { changes: { track, trackId, frozen: false } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track selector — name, GUID, or engine id' },
      dependsOn: { type: 'array', items: { type: 'string' }, description: 'Job ids to wait for' },
    },
    required: ['track'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string' },
      trackId: { type: 'string' },
      frozen: { type: 'boolean' },
    },
    required: ['track', 'trackId', 'frozen'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'track_unfreeze';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(params.track as string, action);
    if (!trackGate.ok) return trackGate.errorResult;
    const { trackId: engineTrackId, trackName } = trackGate;

    const kindFailure = await precheckSynthKind(action, engineTrackId, trackName);
    if (kindFailure) return kindFailure;

    // S-040: a freeze snapshot that would restore a doubled Sampler fails fast
    // with the typed error (read-only check; the job path maps it the same way).
    const doubled = await doubledSamplerUnfreezeRefusal(engineTrackId);
    if (doubled) return duplicateSamplerResult(action, doubled);

    const depsRaw = params.dependsOn;
    const dependsOn =
      Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string') ? (depsRaw as string[]) : undefined;

    return startAsyncJob(
      {
        toolName: 'track_unfreeze',
        metadata: { projectId: projectGate.project.id, trackId: engineTrackId, trackName },
        etaSeconds: { min: 1, max: 10 },
        blockingDownstream: [],
        resultLabel: 'track unfreeze',
        dependsOn,
      },
      async (reportProgress) => {
        try {
          reportProgress(20, `Restoring "${trackName}" plugin chain…`);
          const state = await unfreezeTrackByEngineId(engineTrackId);
          reportProgress(100, 'Track unfrozen');
          return {
            ok: true,
            data: {
              success: true,
              action,
              message: `Unfroze "${trackName}" — plugin chain restored; the freeze stem is kept for instant re-freeze.`,
              changes: freezeStateChanges(trackName, engineTrackId, state),
              events: [makeDomainEvent('track:unfrozen', { trackId: engineTrackId })],
              nextSteps: [
                {
                  description: 'Re-freeze after editing (instant if nothing changed)',
                  cli: `sas track_freeze --track ${engineTrackId}`,
                  mcp: { tool: 'track_freeze', args: { track: engineTrackId } },
                  priority: 'secondary' as const,
                },
              ],
            },
          };
        } catch (error: unknown) {
          return freezeFailure(error, `Failed to unfreeze "${trackName}"`);
        }
      }
    );
  },
};

export const scene_freeze: ToolDefinition = {
  name: 'scene_freeze',
  scope: 'scene',
  deferLoading: true,
  emits: ['track:frozen', 'track:unfrozen'],
  cli: {
    command: 'scene freeze',
    examples: ['sas scene_freeze --scene verse', 'sas scene_freeze --scene verse --unfreeze true'],
  },
  description: `Freeze (or unfreeze, with unfreeze=true) EVERY synth track in a scene — a batch over the per-track freeze primitive; the scene stores no freeze state of its own. Tracks already in the requested state are skipped; per-track failures are reported individually and do not stop the batch. Transition scenes are REFUSED (error transition_unsupported) — their live fades cannot ride a frozen stem.

PLAYBACK: stops playback ONCE for the whole batch before touching the engine; \`playback_active\` means it could not, and the user must stop playback and retry.
WHEN TO USE: "freeze the chorus", archiving/CPU-relieving a whole scene at once.
INPUTS: scene (selector); unfreeze (boolean, optional — default false); force (boolean, optional — default false).
FORCE: re-renders EVERY track's stem even when nothing detectable changed, and skips nothing. Use when the scene's frozen sound is known to be out of date — e.g. third-party instruments were edited in their own windows, which the staleness check cannot see. Expect one render per track.
OUTPUTS: async job → { changes: { scene, frozen[], skipped[], failed[] } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      scene: { type: 'string', description: 'Scene selector — name or id' },
      unfreeze: { type: 'boolean', description: 'true = unfreeze the scene instead (default false)' },
      force: {
        type: 'boolean',
        description:
          're-render every track\'s stem even when nothing detectable changed (default false). Ignored when unfreeze=true.',
      },
      dependsOn: { type: 'array', items: { type: 'string' }, description: 'Job ids to wait for' },
    },
    required: ['scene'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      scene: { type: 'string' },
      frozen: { type: 'array', description: 'Track names newly frozen/unfrozen' },
      skipped: { type: 'array', description: 'Tracks already in the requested state' },
      failed: { type: 'array', description: 'Per-track failures ("name: reason")' },
    },
    required: ['scene', 'frozen', 'skipped', 'failed'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'scene_freeze';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const sceneGate = await findSceneBySelector(params.scene as string, action);
    if (!sceneGate.ok) return sceneGate.errorResult;
    const { sceneName, dbSceneId } = sceneGate;
    const unfreeze = params.unfreeze === true;

    // The scene's row and members were the retired music DB's (D-672); scene_freeze is core-routed on a core project.
    // The refusal is the job's: the definition keeps its async-job shape, which the tool manifest reads (asyncJob).
    const sceneId = dbSceneId ?? sceneGate.sceneId;
    return startAsyncJob(
      {
        toolName: 'scene_freeze',
        metadata: { projectId: projectGate.project.id, sceneId, sceneName, unfreeze },
        etaSeconds: { min: 5, max: 60 },
        blockingDownstream: ['play_scene'],
        resultLabel: unfreeze ? 'scene unfreeze' : 'scene freeze',
      },
      async () => {
        throw new LegacyDatabaseRetiredError(`${action}: ${sceneId} (${sceneName}, unfreeze=${unfreeze})`);
      },
    );
  },
};

export const trackFreezeTools: ToolDefinition[] = [track_freeze, track_unfreeze, scene_freeze];
