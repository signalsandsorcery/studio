/**
 * Sample-track prerequisite helper for the drum/instrument plugin-skill
 * shuffle handlers.
 *
 * Those handlers live in src/main/services/plugin-skill-handlers.ts and need to
 * (a) resolve a track selector through the shared EntityResolver (so ambiguity
 * yields a clarification envelope) and (b) read that track's persisted
 * role/category. `findTrackBySelector` may only be imported from
 * src/main/tools/** and src/main/workflows/** — the no-restricted-imports lint
 * rule + the prerequisite-graph AST walker enforce that — so this thin wrapper
 * lives here and the services-layer handlers consume its typed result.
 */

import { findTrackBySelector } from './prerequisites';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { isCoreProjectOpen } from '../../services/core-project-state';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreTrack } from '../../services/core-document';
import { coreTrackRole } from '../../services/core-meta';

export type ResolvedSampleTrack =
  | { ok: true; trackId: string; trackName: string; role: string | null; sceneId: string | null }
  | { ok: false; errorResult: OperationResult };

/**
 * Resolve a track selector to its engine id + display name (via the shared
 * resolver) and read its persisted role/category from the DB. On an
 * unresolvable / ambiguous selector, returns the resolver's structured
 * `errorResult` (which carries the clarification or not_found remediation).
 */
export async function resolveSampleTrack(
  selector: string,
  action: string,
): Promise<ResolvedSampleTrack> {
  const gate = await findTrackBySelector(selector, action);
  if (!gate.ok) return { ok: false, errorResult: gate.errorResult };
  return {
    ok: true,
    trackId: gate.trackId,
    trackName: gate.trackName,
    ...readTrackPlace(gate.trackId),
  };
}

/**
 * The role and scene of a track in the open core project's document; none without one. The document id of a track is
 * also the id the panels save its data under.
 */
function readTrackPlace(trackId: string): { role: string | null; sceneId: string | null } {
  const doc = isCoreProjectOpen() ? activeCoreDocument()?.doc : undefined;
  const place = doc ? findCoreTrack(doc.project, trackId) : null;
  return { role: (place && coreTrackRole(place.track)) || null, sceneId: place?.scene.id ?? null };
}
