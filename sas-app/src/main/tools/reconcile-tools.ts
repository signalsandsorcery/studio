/**
 * Reconcile tools — the agent-facing surface for the engine ↔ DB track-sync
 * diagnostic + repair. Both are `deferLoading` (reached via tool_search): a
 * buried recovery capability, not part of every agent's default prompt.
 *
 *   - sas_reconcile_scan    : read-only. Lists "ghost" tracks (audible in the
 *                             engine, no DB row → invisible/unmutable in the UI),
 *                             the stale performance-deck signal, and DB orphans.
 *   - sas_reconcile_surface : materialises a DB row for a ghost so it appears in
 *                             the UI and can be managed normally. The agent
 *                             equivalent of the Settings "Surface into UI" action.
 *
 * Both gate on requireProjectAsync so the AST prerequisite walker records
 * `['project_bound']` for each (see prerequisite-graph.generated.ts).
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { requireProjectAsync } from './lib/prerequisites';
import { scanTrackSync, surfaceGhostTrack } from '../services/track-reconciliation-service';

export const sas_reconcile_scan: ToolDefinition = {
  name: 'sas_reconcile_scan',
  deferLoading: true,
  scope: 'project',
  cli: {
    command: 'reconcile scan',
    examples: ['sas run sas_reconcile_scan', 'sas reconcile scan'],
  },
  description: `Diagnose engine↔UI track desync. Lists "ghost" tracks — tracks PLAYING in the audio engine that have NO row in the project DB, so they're invisible in the UI and can't be muted or deleted (e.g. a stray 808 still audible after muting every visible track). Also reports a stale performance-deck signal (leftover deck clones) and DB rows missing from the engine. READ-ONLY.

WHEN TO USE: The user reports a sound they can't see / mute / stop ("I muted all the tracks but still hear an 808", "there's audio I can't find", "clean up the project state"). Run this FIRST to confirm what's actually wrong before repairing.
WHEN NOT TO USE: To list the normal visible tracks, use sas_inspect_scene / sas_inspect_project.
INPUTS: none (operates on the bound project).
OUTPUTS: changes.report = { ghostTracks[], deckState{ perfClones[], transportPlaying }, dbOrphans[], healthyCount, containerCount }. Each ghost carries { engineId, name, sceneName, muted } — pass its engineId to sas_reconcile_surface to recover it. perfClones indicate a stale performance-deck render (stop/reset the deck to clear that; it is NOT a track and cannot be surfaced).`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'reconcile_scan';
    const gate = await requireProjectAsync('reconcile_scan');
    if (!gate.ok) return gate.errorResult;
    try {
      const report = await scanTrackSync(gate.project.id);
      const ghosts = report.ghostTracks.length;
      const stale = report.deckState.perfClones.length;
      const message =
        ghosts === 0 && stale === 0
          ? 'No out-of-sync tracks found — engine and UI are in sync.'
          : `Found ${ghosts} ghost track(s)${stale ? ` and ${stale} stale deck clone(s)` : ''}.`;
      return { success: true, action, message, changes: { report } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const remediation = mkRemediation('engine_unreachable', { reason: msg });
      return {
        success: false,
        action,
        message: 'Track-sync scan failed',
        error: msg,
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }
  },
};

export const sas_reconcile_surface: ToolDefinition = {
  name: 'sas_reconcile_surface',
  deferLoading: true,
  scope: 'project',
  emits: ['track:created'],
  cli: {
    command: 'reconcile surface',
    examples: ['sas run sas_reconcile_surface -p engineId=1025'],
  },
  description: `Recover a ghost track by materialising a DB row for it, so it appears in the UI and can be muted/deleted normally. The agent equivalent of the Settings → Troubleshooting "Surface into UI" button. Safe + reversible (delete the now-visible track to undo).

WHEN TO USE: After sas_reconcile_scan lists a ghost track the user wants back under control. Pass the ghost's engineId.
WHEN NOT TO USE: For a stale performance-deck render (deckState.perfClones) — that is not a track; stop/reset the deck instead.
INPUTS: engineId="1025" (the ghost's engine track id from the scan — required).
OUTPUTS: success → { changes: { trackId, sceneId, name }, events: [track:created] }. Failure → a reason in error (no_scene = the track isn't in a scene; not_a_ghost = already has a row / gone; project_changed = re-scan and retry).`,
  inputSchema: {
    type: 'object',
    properties: {
      engineId: {
        type: 'string',
        description: "The ghost track's engine id, taken from sas_reconcile_scan's ghostTracks[].engineId.",
      },
    },
    required: ['engineId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'reconcile_surface';
    const gate = await requireProjectAsync('reconcile_surface');
    if (!gate.ok) return gate.errorResult;

    const engineId = String(params.engineId ?? '').trim();
    if (!engineId) {
      const remediation = mkRemediation('unsupported_value', {
        reason: 'engineId is required — get it from sas_reconcile_scan.',
      });
      return {
        success: false,
        action,
        message: 'engineId is required',
        error: 'missing_engineId',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    try {
      const result = await surfaceGhostTrack(gate.project.id, engineId);
      if (!result.surfaced) {
        const reason = result.reason ?? 'unknown';
        const remediation = mkRemediation(
          reason === 'no_scene' ? 'unsupported_value' : 'clarification_needed',
          {
            reason:
              reason === 'no_scene'
                ? 'That engine track is not inside a scene, so it cannot be surfaced into the UI. Stop/reset the performance deck, or delete it from the engine instead.'
                : reason === 'not_a_ghost'
                  ? 'That engine track is not a ghost (it already has a UI row, or no longer exists). Re-run sas_reconcile_scan.'
                  : 'The bound project changed during the operation. Re-run sas_reconcile_scan and retry.',
          },
        );
        return {
          success: false,
          action,
          message: `Could not surface track (${reason})`,
          error: reason,
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      return {
        success: true,
        action,
        message: `Surfaced '${result.name}' into the UI — it now appears in its scene and can be muted or deleted.`,
        changes: { trackId: result.trackId, sceneId: result.sceneId, name: result.name },
        events: [
          makeDomainEvent('track:created', {
            sceneId: result.sceneId ?? '',
            trackId: engineId,
            engineTrackId: engineId,
            role: 'unclassified',
            displayName: result.name ?? '',
            kind: 'synth',
          }),
        ],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const remediation = mkRemediation('engine_unreachable', { reason: msg });
      return {
        success: false,
        action,
        message: 'Failed to surface track',
        error: msg,
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }
  },
};

export const reconcileTools: ToolDefinition[] = [sas_reconcile_scan, sas_reconcile_surface];
