/**
 * Trial 1 round 2 (Steve's live trial, 2026-11-12, output.log ~1478 to 81k+): on a project of the engine core,
 * `synth-track:load-to-engine` and `audio-track:load-to-engine` answered "No project bound, returning early for retry"
 * (`success: false`). LoopWorkstation's initial-load effect retries a failed load on every project update, and every
 * failed pass reloads the tracks (a project update): about 13,800 pairs in an hour, the log growing without end.
 *
 * Those passes build the legacy-engine Edit from the music DB. A core project has no such Edit and no DB tracks: the core
 * loads its own document when it opens the package. So on an open core project the pass is not run, and
 * the answer is terminal: `success: true` with `coreProject: true`, nothing loaded, so no caller retries it. A
 * legacy-engine project never takes this path (D-418), nor does a legacy load during a core open or its rollback (the
 * rollback's reopen runs the S-242 post-load pass): only an ADOPTED core project skips.
 */

import { isCoreProjectOpen } from '../../services/core-project-state';

export interface CoreLoadSkip {
  success: true;
  tracksLoaded: 0;
  totalTracks: 0;
  /** The project is the engine core's: the core loads its own document; this pass has nothing to do. */
  coreProject: true;
  message: string;
}

/** The terminal answer of a legacy load-to-engine pass on a core project, or null on a legacy-engine project. */
export function coreLoadSkip(kind: 'synth' | 'audio', isCore: () => boolean = isCoreProjectOpen): CoreLoadSkip | null {
  if (!isCore()) return null;
  return {
    success: true,
    tracksLoaded: 0,
    totalTracks: 0,
    coreProject: true,
    message: `Not run on a new-engine project: the new engine loads the project's ${kind} tracks itself`,
  };
}
