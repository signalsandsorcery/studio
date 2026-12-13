/**
 * S-259 — a freeze knows the tempo, length, meter and sample rate it was rendered at.
 *
 * A frozen track plays a fixed WAV: no time-stretch. Before this the freeze hash had no tempo in it
 * and nothing invalidated a freeze when the tempo changed, so after a tempo change a frozen track
 * kept playing its old-tempo stem behind a fresh ❄, a re-freeze was a no-op, and unfreeze→freeze
 * reinstalled the old WAV. Worse, the freeze rendered at `projects.tempo`, which
 * set_musical_context / deck_set_global_bpm never write (they set the ENGINE tempo).
 *
 * Now:
 *   - the freeze renders at the ENGINE's tempo (transport.getBPM — deck.setGlobalBPM and
 *     transport.setBPM both set it) and the scene's meter, and records `{ bpm, bars, timeSignature,
 *     sampleRate }` in its recipe (a conditional append — rows without it keep their hash);
 *   - the engine tempo is cached here (seeded by every freeze and kept current by bpm:changed and
 *     the engine's own bpm event), so the ❄ staleness check stays synchronous and RPC-free;
 *   - a tempo change marks the project's freezes stale (those that recorded a tempo by comparison;
 *     older rows are upgraded with the tempo in effect before the change), and keeps
 *     `projects.tempo` in step with the engine.
 */

import type Database from 'better-sqlite3';

/** What a freeze was rendered at. `bpm: null` = unknown (a pre-S-259 freeze upgraded on a tempo change). */
export interface FreezeTempo {
  bpm: number | null;
  bars: number | null;
  timeSignature: string | null;
  sampleRate: number | null;
}

let cache: { projectId: string; bpm: number } | null = null;

const validBpm = (bpm: unknown): bpm is number => typeof bpm === 'number' && Number.isFinite(bpm) && bpm > 0;

/** Remember the engine tempo for this project (a freeze read it, or it changed). */
export function noteEngineBpm(projectId: string, bpm: number): void {
  if (validBpm(bpm)) cache = { projectId, bpm };
}

/** The last engine tempo seen for this project, or null. */
export function cachedEngineBpm(projectId: string): number | null {
  return cache && cache.projectId === projectId ? cache.bpm : null;
}

/** The project's tempo as the app knows it: the engine's (cached), else `projects.tempo`. */
export function knownProjectBpm(db: Database.Database, projectId: string): number | null {
  const cached = cachedEngineBpm(projectId);
  if (cached !== null) return cached;
  try {
    const row = db.prepare('SELECT tempo FROM projects WHERE id = ?').get(projectId) as { tempo: number | null } | undefined;
    return validBpm(row?.tempo) ? row.tempo : null;
  } catch {
    return null;
  }
}

/** The engine's tempo, read now (null when the engine can't say). Remembered on success. */
export async function readEngineBpm(
  projectId: string,
  engine: { transportGetBPM?: () => Promise<{ ok: boolean; data?: number | null }> }
): Promise<number | null> {
  try {
    const result = await engine.transportGetBPM?.();
    if (result?.ok && validBpm(result.data)) {
      noteEngineBpm(projectId, result.data);
      return result.data;
    }
  } catch {
    /* the engine can't say — the caller falls back */
  }
  return null;
}

/** The scene's loop length and meter (scoped to the project). */
export function sceneBarsAndMeter(
  db: Database.Database,
  projectId: string,
  sceneId: string | null
): { bars: number | null; timeSignature: string | null } {
  if (!sceneId) return { bars: null, timeSignature: null };
  try {
    const row = db
      .prepare('SELECT length_bars, time_signature FROM loop_sections WHERE id = ? AND project_id = ?')
      .get(sceneId, projectId) as { length_bars: number | null; time_signature: string | null } | undefined;
    return { bars: row?.length_bars ?? null, timeSignature: row?.time_signature ?? null };
  } catch {
    return { bars: null, timeSignature: null };
  }
}

/** Tests only. */
export function resetFreezeTempoForTests(): void {
  cache = null;
}
