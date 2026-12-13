/**
 * S-639 (D-499 headless parity): what the instrument / FX / generation tools share on a project of the engine core.
 *
 * On a core project a track's sound is changed through the panel that owns it (`meta['app.owner']`, S-497): the tool
 * calls that panel's ROUTED host method (core-plugin-hosting.ts and the other core host handlers), so an agent's edit
 * takes the panel's path exactly (the same intent, ownership rule, freeze lift and notices), as S-572's fx_* tools do.
 * Nothing here reads or writes the music DB (D-488) or touches a v1 project (D-452).
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { PluginError } from '../../../shared/types/plugin-sdk.types';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreTrack, type CoreDocument, type CoreTrack } from '../../services/core-document';
import { coreTrackOwner } from '../../services/core-host-methods';

export const CORE_NOT_LOADED = 'The project document is not loaded yet.';

/** The held document, or the tool's failure. */
export function coreDocOr(action: string): { ok: true; doc: CoreDocument } | { ok: false; fail: OperationResult } {
  const a = activeCoreDocument();
  if (!a) return { ok: false, fail: { success: false, action, message: CORE_NOT_LOADED, error: CORE_NOT_LOADED, suggestion: 'Retry in a moment; if it persists, reopen the project.' } };
  return { ok: true, doc: a.doc };
}

/** A track of the document and the panel that owns it, or the tool's failure in words. */
export function coreOwnedTrack(action: string, trackId: string): { ok: true; track: CoreTrack; owner: string } | { ok: false; fail: OperationResult } {
  const d = coreDocOr(action);
  if (!d.ok) return d;
  const place = findCoreTrack(d.doc.project, trackId);
  if (!place) return { ok: false, fail: { success: false, action, message: `Track not found: ${trackId}`, error: 'track_not_found', remediation: mkRemediation('track_not_found') } };
  const owner = coreTrackOwner(place.track);
  if (!owner) {
    const remediation = mkRemediation('unsupported_value', {
      reason: `'${place.track.name || trackId}' belongs to no panel, so its sound has no panel to change it on projects made with the new engine.`,
      fix: 'Use a track a panel made (drums, synths, ...).',
      retryable: false,
    });
    return { ok: false, fail: { success: false, action, message: remediation.reason, error: 'track_not_owned', remediation, suggestion: remediationToSuggestion(remediation) } };
  }
  return { ok: true, track: place.track, owner };
}

/**
 * The owning panel's host method (`pluginHost:invoke`'s path: the write gate, the core handler, the panel's actor).
 * `sceneId` undefined leaves the panels' active scene where it is (an edit on a background scene never moves it).
 */
export async function invokeOwnerHost<T>(pluginId: string, method: string, args: unknown[], sceneId?: string): Promise<T> {
  const { invokePluginHostMethod } = await import('../../ipc-plugin-host');
  return (await invokePluginHostMethod(pluginId, method, args, sceneId)) as T;
}

/** A host refusal's words (a PluginError's message, else the thrown text). */
export function hostErrorText(err: unknown): string {
  if (err instanceof PluginError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

/** A PluginError's code, when it is one (NOT_OWNED, VALIDATION_ERROR, ...). */
export function hostErrorCode(err: unknown): string | undefined {
  return err instanceof PluginError ? err.code : undefined;
}
