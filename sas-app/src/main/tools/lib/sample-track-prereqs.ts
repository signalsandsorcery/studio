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
  | { ok: true; trackId: string; trackName: string; role: string | null }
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
    role: readTrackRole(gate.trackId),
  };
}

/**
 * Read `tracks.role` for an engine track id, scoped to the current project.
 *
 * On a core project, the document's role; otherwise none (the retired music DB held it).
 */
function readTrackRole(engineTrackId: string): string | null {
  // S-639 B6: on a core project the role is the document's (the panel's `app.role`, else the insert's), never the DB.
  if (isCoreProjectOpen()) {
    const doc = activeCoreDocument()?.doc;
    const place = doc ? findCoreTrack(doc.project, engineTrackId) : null;
    const role = place ? coreTrackRole(place.track) : null;
    return role && role.length > 0 ? role : null;
  }
  // Off a core project the role was the retired music DB's (D-672), whose read threw and answered null.
  return null;
}
