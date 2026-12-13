/**
 * Scene loop-range service — EPHEMERAL per-scene sub-loop windows (loop
 * markers). In-memory only by design (Steve, 2026-08-21): markers reset on
 * app relaunch, are not copied by scene duplication, and never ride
 * undo/checkpoint — the same transient-playback-state posture as the
 * alt-track rotation pointer/pins.
 *
 * Keyed by the scene's DB UUID (loop_sections.id), which is globally unique
 * across projects — entries for scenes of a non-current project are inert
 * (nothing consults them until that scene is live on a deck again), so no
 * project-switch cleanup is required.
 *
 * HARD INVARIANT: this state is playback-only. It feeds ONLY the LOOP-A
 * transport loop window (loop-bars-sync.applyTransportLoopWindow) and the
 * alt-track rotation pause. It must NEVER be consulted by any render, bounce,
 * freeze, export, or arranger-push path — a bounced track is ALWAYS the full
 * scene length. A guard test enforces the no-import rule.
 *
 * Pure module: no electron, no DB, no engine imports — trivially unit-testable
 * and safe to import statically from side-effect-free modules.
 */

import {
  normalizeLoopRange,
  type SceneLoopRange,
} from '../../shared/utils/scene-loop-range';

export type { SceneLoopRange } from '../../shared/utils/scene-loop-range';

export type SetLoopRangeResult =
  | { ok: true; range: SceneLoopRange | null }
  | { ok: false; error: string };

export class SceneLoopRangeService {
  /** dbSceneId → active sub-loop window. Absent = full-scene loop. */
  private readonly rangeByScene = new Map<string, SceneLoopRange>();

  /** The active sub-loop for a scene, or null when it loops the full scene. */
  get(dbSceneId: string): SceneLoopRange | null {
    return this.rangeByScene.get(dbSceneId) ?? null;
  }

  /**
   * Set (or clear, with null) a scene's sub-loop window. Validates against
   * the scene's current bar count; a range covering the whole scene
   * normalizes to cleared so "no sub-loop" has exactly one representation.
   */
  set(
    dbSceneId: string,
    range: { startBar: number; endBar: number } | null,
    sceneBars: number
  ): SetLoopRangeResult {
    if (range === null) {
      this.rangeByScene.delete(dbSceneId);
      return { ok: true, range: null };
    }
    const normalized = normalizeLoopRange(range.startBar, range.endBar, sceneBars);
    if (normalized.kind === 'invalid') {
      return { ok: false, error: normalized.error };
    }
    if (normalized.kind === 'full') {
      this.rangeByScene.delete(dbSceneId);
      return { ok: true, range: null };
    }
    this.rangeByScene.set(dbSceneId, normalized.range);
    return { ok: true, range: normalized.range };
  }

  /**
   * Re-fit a stored range after the scene's bar count changed
   * (scene:setBars). Shrinks the window to stay inside the new length;
   * clears it when nothing sensible survives (or it now covers the whole
   * scene). Returns the post-clamp value plus whether anything changed.
   */
  clampToBars(
    dbSceneId: string,
    newSceneBars: number
  ): { changed: boolean; range: SceneLoopRange | null } {
    const existing = this.rangeByScene.get(dbSceneId);
    if (!existing) return { changed: false, range: null };

    const startBar = Math.min(existing.startBar, Math.max(newSceneBars - 1, 0));
    const endBar = Math.min(existing.endBar, newSceneBars);
    const normalized = normalizeLoopRange(startBar, endBar, newSceneBars);
    const next = normalized.kind === 'range' ? normalized.range : null;

    if (next === null) {
      this.rangeByScene.delete(dbSceneId);
      return { changed: true, range: null };
    }
    const changed = next.startBar !== existing.startBar || next.endBar !== existing.endBar;
    if (changed) this.rangeByScene.set(dbSceneId, next);
    return { changed, range: next };
  }

  clear(dbSceneId: string): void {
    this.rangeByScene.delete(dbSceneId);
  }

  clearAll(): void {
    this.rangeByScene.clear();
  }

  /** Snapshot lookup for a batch of scenes (renderer hydration). */
  getMany(dbSceneIds: readonly string[]): Record<string, SceneLoopRange | null> {
    const out: Record<string, SceneLoopRange | null> = {};
    for (const id of dbSceneIds) out[id] = this.get(id);
    return out;
  }
}

let instance: SceneLoopRangeService | null = null;

export function getSceneLoopRangeService(): SceneLoopRangeService {
  if (!instance) {
    instance = new SceneLoopRangeService();
  }
  return instance;
}
