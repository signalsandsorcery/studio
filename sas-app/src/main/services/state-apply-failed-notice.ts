/**
 * S-277 — the user hears about a plugin that ignored the state it was given.
 *
 * The engine's deferred verdict (S-275) raises `pluginStateApplyFailed` when a large state the host
 * wrote (a sound broadcast's "→ All", a preset, a restore) is still near-empty ~20 s later: the
 * plugin is empty / silent while every layer said ok (S-273: three Kontakt voices). One notice per
 * failed apply: `<plugin> on "<track>" didn't load its sound; try again`. The panel that wrote the
 * state also gets the verdict (`host.awaitStateApplied`) and retries once; this is the word for
 * everyone else (a restore, an agent's write) — and the record when the retry fails too.
 */
import type Database from 'better-sqlite3';

import { parseStateApplyFailed, STATE_APPLY_FAILED_EVENT, type EngineEventListener } from './state-apply-verdict';

export interface StateApplyFailedNoticeDeps {
  onEngineEvent(listener: EngineEventListener): () => void;
  /** The bound project (track names are project-scoped). */
  currentProjectId(): string | null;
  db(): Database.Database;
  notify(message: string): void;
}

/** The track's display name for an engine track id (project-scoped; any of the three tables). */
function trackName(db: Database.Database, projectId: string | null, engineTrackId: string | null): string | null {
  if (!projectId || !engineTrackId) return null;
  for (const table of ['tracks', 'sample_tracks', 'audio_tracks'] as const) {
    try {
      const row = db
        .prepare(`SELECT display_name FROM ${table} WHERE engine_track_id = ? AND project_id = ?`)
        .get(engineTrackId, projectId) as { display_name: string | null } | undefined;
      if (row?.display_name) return row.display_name;
    } catch {
      /* a table this schema lacks */
    }
  }
  return null;
}

export function stateApplyFailedMessage(plugin: string, track: string | null): string {
  return track ? `${plugin} on "${track}" didn't load its sound; try again` : `${plugin} didn't load its sound; try again`;
}

/** Start listening; returns the unsubscribe. One notice per failed apply (an event repeated for the same apply is said once). */
export function startStateApplyFailedNotice(deps: StateApplyFailedNoticeDeps): () => void {
  const said = new Set<string>();
  return deps.onEngineEvent((event): void => {
    if (event.eventName !== STATE_APPLY_FAILED_EVENT) return;
    const e = parseStateApplyFailed(event.params);
    if (!e) return;
    const key = `${e.trackId ?? '?'}|${e.pluginIndex ?? '?'}|${String(event.params?.applyId ?? '?')}|${String(event.params?.instanceId ?? '?')}`;
    if (said.has(key)) return;
    said.add(key);
    let track: string | null = null;
    try {
      track = trackName(deps.db(), deps.currentProjectId(), e.trackId);
    } catch {
      track = null;
    }
    const message = stateApplyFailedMessage(e.name, track);
    console.warn(`[StateApply] ${message} (${e.appliedBytes ?? '?'} B given, ${e.liveBytes ?? '?'} B held after ${Math.round(e.waitedMs ?? 0)} ms)`);
    try {
      deps.notify(message);
    } catch {
      /* no window (headless) */
    }
  });
}
