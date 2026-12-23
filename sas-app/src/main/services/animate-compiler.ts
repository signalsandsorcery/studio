/**
 * Animate compiler — pure mapping from persisted AnimationSpecs to declarative
 * engine pushes. No I/O, no engine access: the animate host mixin derives the
 * scene shape (barQn/loopLengthQn/bpm) and listen onsets, then calls
 * `compileAnimation` per spec and applies the returned pushes.
 *
 * Mechanism mapping (slice 1):
 *   - cyclic + sweep types  → track Motion Filter (per-sample, QN-domain —
 *     bit-identical live vs render via ScenePhaseSource)
 *   - pumper / duck         → track Ducker (onset CSV, same parity contract)
 *   - fade-in / fade-out    → volume automation curve (the transition-fade
 *     mechanism; seconds-domain, so re-pushed on bpm:changed)
 *
 * Slot model: each (target, slot) is exclusive because the engine mechanisms
 * are find-or-create singletons per track (one Motion Filter, one Ducker, one
 * absolute volume curve). Conflicts are REJECTED at set time, naming the
 * claiming animation — surfacing the engine's real constraint instead of
 * silently last-writer-wins.
 */

import { createHash } from 'crypto';
import type Database from 'better-sqlite3';
import { ANIMATE_KEY, ANIMATE_PLUGIN_ID } from '../../shared/audio/animations';

export * from '../../shared/audio/animations';

/**
 * Canonical digest of the ENABLED animate specs targeting one track, or null
 * when none — the shared input for the freeze hash and the layer-stems
 * content hash (track-scoped animate DSP renders INTO both, unlike bus FX).
 * Enabled-only and spec-only: the digest answers "would this track SOUND
 * different", and a disabled animation doesn't. Never throws — a malformed
 * blob reads as "no animations" (hash bookkeeping must not break renders).
 */
export function animateDigestForTrack(
  db: Database.Database,
  projectId: string,
  sceneId: string,
  trackDbId: string
): string | null {
  try {
    const row = db
      .prepare(
        `SELECT value FROM plugin_data
          WHERE plugin_id = ? AND project_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`
      )
      .get(ANIMATE_PLUGIN_ID, projectId, sceneId, ANIMATE_KEY) as { value: string } | undefined;
    if (!row) return null;
    const blob = JSON.parse(row.value) as {
      animations?: Array<{ enabled?: boolean; targets?: string[] }>;
    };
    const relevant = (blob.animations ?? []).filter(
      (a) => a?.enabled === true && Array.isArray(a.targets) && a.targets.includes(trackDbId)
    );
    if (relevant.length === 0) return null;
    return createHash('md5').update(JSON.stringify(relevant)).digest('hex');
  } catch {
    return null;
  }
}
