/**
 * Sound-history store (main-process).
 *
 * Canonical reader/writer for a track's per-track "sound history" — the SAME
 * `plugin_data` key (`track:<dbId>:soundHistory`, scope='scene') the renderer
 * `useSoundHistory` hook persists. Keeping ONE shape means an agent-recorded
 * entry shows up in the UI History tab (and vice-versa) after the renderer's
 * debounced reload re-seeds from persistence.
 *
 * These are thin pure functions over a `PluginDataService` (constructed with
 * the track's OWNING pluginId + projectId) — NOT a re-implementation of the
 * hook's React machinery. The dedup + favorite-aware eviction logic is ported
 * verbatim from `sas-plugin-sdk/src/hooks/useSoundHistory.ts` so the two stay
 * byte-compatible.
 */

import type { PluginDataService } from './plugin-data-service';

/** One entry in a track's sound history. Mirrors the SDK `SoundHistoryEntry`. */
export interface SoundHistoryEntry {
  /** Opaque, plugin-defined sound (synth `{state}` / drum samplePath / instrument `{zones}`). */
  descriptor: unknown;
  /** Human-readable name shown in the History row. */
  label: string;
  /** Starred entries are exempt from cap eviction. */
  favorite?: boolean;
}

/** A track's ordered sound history plus the index of the currently-applied sound. */
export interface TrackSoundHistory {
  entries: SoundHistoryEntry[];
  /** Index into `entries` of the current sound; -1 when empty. */
  cursor: number;
}

function historyKey(dbId: string): string {
  return `track:${dbId}:soundHistory`;
}

/** Structural equality used to skip re-recording the same sound (port of `sameDescriptor`). */
function sameDescriptor(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** The scene-data key of a track's history (`track:<dbId>:soundHistory`; on a core project dbId = the track id). */
export function soundHistoryKey(dbId: string): string {
  return historyKey(dbId);
}

/** A stored history value as a history (safe empty default, clamped cursor): the SDK hook's `restore` rule. */
export function normalizeHistory(raw: unknown): TrackSoundHistory {
  const r = raw as { entries?: unknown; cursor?: unknown } | null | undefined;
  if (!r || typeof r !== 'object' || !Array.isArray(r.entries)) return { entries: [], cursor: -1 };
  const entries = r.entries as SoundHistoryEntry[];
  const rawCursor = typeof r.cursor === 'number' ? r.cursor : entries.length - 1;
  const cursor = entries.length === 0 ? -1 : Math.min(Math.max(rawCursor, 0), entries.length - 1);
  return { entries, cursor };
}

/**
 * `h` with a sound appended and the cursor on it, or `h` itself (same object) when the descriptor equals the current
 * entry. Evicts the oldest NON-favorited entry past `max` (min 2). The SDK hook's `record`, verbatim.
 */
export function withAppended(h: TrackSoundHistory, descriptor: unknown, label: string, max: number): TrackSoundHistory {
  const cap = Math.max(2, max);
  const current = h.cursor >= 0 ? h.entries[h.cursor] : undefined;
  if (current && sameDescriptor(current.descriptor, descriptor)) return h;
  const entries: SoundHistoryEntry[] = [...h.entries, { descriptor, label }];
  while (entries.length > cap) {
    const victim = entries.findIndex((e) => !e.favorite);
    if (victim === -1) break; // everything favorited — keep it all
    entries.splice(victim, 1);
  }
  return { entries, cursor: entries.length - 1 };
}

/** `h` with the cursor on `index`, or `h` itself when out of range. */
export function withCursor(h: TrackSoundHistory, index: number): TrackSoundHistory {
  if (index < 0 || index >= h.entries.length) return h;
  return { entries: h.entries, cursor: index };
}

/** `h` with entry `index`'s favorite toggled (or set), or `h` itself when out of range. */
export function withFavorite(h: TrackSoundHistory, index: number, favorite?: boolean): TrackSoundHistory {
  if (index < 0 || index >= h.entries.length) return h;
  const entries = h.entries.map((e, i) => (i === index ? { ...e, favorite: favorite ?? !e.favorite } : e));
  return { entries, cursor: h.cursor };
}

/** Read a track's history (safe empty default, clamped cursor). */
export function readHistory(pds: PluginDataService, sceneId: string, dbId: string): TrackSoundHistory {
  return normalizeHistory(pds.get<unknown>('scene', sceneId, historyKey(dbId)));
}

function write(pds: PluginDataService, sceneId: string, dbId: string, next: TrackSoundHistory): TrackSoundHistory {
  pds.set('scene', sceneId, historyKey(dbId), next);
  return next;
}

/**
 * Append a sound (after shuffle / restore-from-elsewhere / import) and move the
 * cursor to it. No-ops (returns the current state) when the descriptor equals
 * the current cursor entry — mirrors the hook's `record` dedup so the agent and
 * panel agree on entry count. Evicts the oldest NON-favorited entry when over
 * `max` (favorites survive).
 */
export function appendEntry(
  pds: PluginDataService,
  sceneId: string,
  dbId: string,
  descriptor: unknown,
  label: string,
  max: number,
): TrackSoundHistory {
  const h = readHistory(pds, sceneId, dbId);
  const next = withAppended(h, descriptor, label, max);
  return next === h ? h : write(pds, sceneId, dbId, next);
}

/** Move the cursor to an existing entry (used by restore / undo). No-op when out of range. */
export function setCursor(
  pds: PluginDataService,
  sceneId: string,
  dbId: string,
  index: number,
): TrackSoundHistory {
  const h = readHistory(pds, sceneId, dbId);
  const next = withCursor(h, index);
  return next === h ? h : write(pds, sceneId, dbId, next);
}

/** Toggle (or explicitly set) the favorite flag on an entry. No-op when out of range. */
export function setFavorite(
  pds: PluginDataService,
  sceneId: string,
  dbId: string,
  index: number,
  favorite?: boolean,
): TrackSoundHistory {
  const h = readHistory(pds, sceneId, dbId);
  const next = withFavorite(h, index, favorite);
  return next === h ? h : write(pds, sceneId, dbId, next);
}
