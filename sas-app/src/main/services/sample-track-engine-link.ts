/**
 * Sample-track (loop) ↔ live engine track linking — S-019, 2026-09-26.
 *
 * WHY THIS EXISTS
 * ---------------
 * A loop track's FX chain, volume and pan live on its ENGINE track, and the
 * engine track is saved into the project's `.sasproj` edit file (stamped with
 * `sasTrackId` = the `sample_tracks` row UUID). `sample_tracks` only keeps a
 * volume/pan copy — there is no FX table. So the loop's mix survives a reopen
 * ONLY if the app re-uses the engine track the `.sasproj` brought back.
 *
 * It didn't: project open NULLs `sample_tracks.engine_track_id`, and the
 * SampleTrackLoader treated "no stored id" (or a `track.list` that TIMED OUT
 * while a plugin-heavy load kept the engine busy) as "missing" and created a
 * fresh, bare engine track next to the restored one — and the synth full
 * reload deleted every engine track that wasn't a custom-instrument `tracks`
 * row, restored loops included. Result (Steve, yapyap, 2026-09-26): the loop's
 * TDR Nova, pan and volume were gone after every reload, and duplicate loop
 * tracks piled up in the saved file.
 *
 * The rule this module enforces: before any sample-track (re)create, look for
 * the live engine track that already IS this row — by the stable `sasTrackId`
 * (Track Identity Rule: never by display name) — and link to it. Create only
 * when the engine genuinely has none; never decide that from a failed list.
 */

import type { BridgeResult, PluginInfo, TrackInfo } from '../../audio-engine/bridge-interface';

/** The engine surface the lookup needs (structural, so tests stay light). */
export interface SampleLinkEngine {
  getTrackList(): Promise<BridgeResult<TrackInfo[]>>;
  getPluginList(trackId: string): Promise<BridgeResult<PluginInfo[]>>;
}

export type LiveSampleTrackLookup =
  /**
   * The engine already holds this row's track. `duplicates` are OTHER live
   * engine tracks stamped with the same row id (left behind by the pre-fix
   * loader); only populated when every candidate's chain could be read, so a
   * caller that removes them never guesses.
   */
  | { status: 'found'; engineTrackId: string; duplicates: string[] }
  /** The engine has no track for this row — creating one is correct. */
  | { status: 'absent' }
  /** The track list could not be read. NOT evidence of absence: never create. */
  | { status: 'unavailable'; error: string };

/**
 * User FX on a track: every plugin that isn't engine-internal (Volume & Pan,
 * Level Meter, sampler …). A loop track has no instrument, so any external
 * plugin on it is an insert the user put there.
 */
export function userFxCount(plugins: ReadonlyArray<Pick<PluginInfo, 'type'>>): number {
  return plugins.filter((p) => p.type !== 'internal').length;
}

/**
 * Pure: which of several engine tracks stamped with the same row id is THE
 * track. The one carrying the most user FX wins (the pre-fix duplicates were
 * always created bare, so the restored track with the user's chain is the one
 * to keep); ties go to the caller's preferred id (the stored link), then to
 * engine track order.
 */
export function pickSampleTrackKeeper(
  candidateIds: readonly string[],
  fxCountById: ReadonlyMap<string, number>,
  preferredId?: string | null,
): string {
  let best = candidateIds[0];
  let bestCount = fxCountById.get(best) ?? 0;
  for (const id of candidateIds.slice(1)) {
    const count = fxCountById.get(id) ?? 0;
    if (count > bestCount) {
      best = id;
      bestCount = count;
    }
  }
  if (preferredId && preferredId !== best && candidateIds.includes(preferredId)) {
    if ((fxCountById.get(preferredId) ?? 0) === bestCount) return preferredId;
  }
  return best;
}

/**
 * Find the live engine track for a `sample_tracks` row.
 *
 * Match order:
 *   1. `sasTrackId === sampleTrackId` (the stable app id stamped at creation
 *      and carried by the `.sasproj`). One hit → that track. Several → the
 *      keeper by {@link pickSampleTrackKeeper}, the rest reported as duplicates.
 *   2. No stamped hit: the stored `engine_track_id` when it is live AND
 *      unstamped (a pre-`sasTrackId` legacy track in the same session). A live
 *      id stamped for a DIFFERENT row is a reused itemID — not ours.
 *
 * @param trackList an already-fetched engine track list (a loop over many
 *   rows passes one list); omitted → fetched here.
 */
export async function findLiveSampleEngineTrack(
  engine: SampleLinkEngine,
  sampleTrackId: string,
  storedEngineTrackId: string | null | undefined,
  trackList?: ReadonlyArray<TrackInfo>,
): Promise<LiveSampleTrackLookup> {
  let tracks: ReadonlyArray<TrackInfo>;
  if (trackList) {
    tracks = trackList;
  } else {
    let listed: BridgeResult<TrackInfo[]>;
    try {
      listed = await engine.getTrackList();
    } catch (err: unknown) {
      return { status: 'unavailable', error: err instanceof Error ? err.message : String(err) };
    }
    if (!listed.ok || !listed.data) {
      return { status: 'unavailable', error: listed.error ?? 'track list unavailable' };
    }
    tracks = listed.data;
  }

  const candidates = tracks.filter((t) => !!sampleTrackId && t.sasTrackId === sampleTrackId).map((t) => t.id);

  if (candidates.length === 0) {
    const stored = storedEngineTrackId ? tracks.find((t) => t.id === storedEngineTrackId) : undefined;
    if (stored && !stored.sasTrackId) {
      return { status: 'found', engineTrackId: stored.id, duplicates: [] };
    }
    return { status: 'absent' };
  }

  if (candidates.length === 1) {
    return { status: 'found', engineTrackId: candidates[0], duplicates: [] };
  }

  // Several engine tracks claim this row. Read each chain; if any read fails
  // we cannot tell which one carries the user's FX, so link without naming
  // duplicates (nothing gets removed on a guess).
  const fxCountById = new Map<string, number>();
  let allRead = true;
  for (const id of candidates) {
    try {
      const plugins = await engine.getPluginList(id);
      if (plugins.ok && plugins.data) {
        fxCountById.set(id, userFxCount(plugins.data));
      } else {
        allRead = false;
      }
    } catch {
      allRead = false;
    }
  }
  if (!allRead) {
    const fallback = storedEngineTrackId && candidates.includes(storedEngineTrackId) ? storedEngineTrackId : candidates[0];
    return { status: 'found', engineTrackId: fallback, duplicates: [] };
  }
  const keeper = pickSampleTrackKeeper(candidates, fxCountById, storedEngineTrackId);
  return { status: 'found', engineTrackId: keeper, duplicates: candidates.filter((id) => id !== keeper) };
}

export interface LoopTrackPreservationPlan {
  /** sample_tracks row id → the engine track kept for it. */
  keepers: Map<string, string>;
  /** Engine tracks that must survive a destructive reload (keepers + any
   *  same-row tracks the lookup could not rank). */
  preserved: Set<string>;
  /** Same-row duplicates the lookup named — safe to delete. */
  duplicates: Set<string>;
}

/**
 * Which engine tracks a destructive full reload must keep so the project's
 * loop tracks survive with their FX (S-019). Only tracks stamped with one of
 * `projectSampleRowIds` qualify — by stable id, never by name, and never
 * another project's rows. One keeper per row; named duplicates are left for
 * the caller to delete (they were always deleted before this fix).
 */
export async function planLoopTrackPreservation(
  engine: SampleLinkEngine,
  engineTracks: ReadonlyArray<TrackInfo>,
  projectSampleRowIds: ReadonlySet<string>,
): Promise<LoopTrackPreservationPlan> {
  const keepers = new Map<string, string>();
  const duplicates = new Set<string>();
  const preserved = new Set<string>();
  for (const t of engineTracks) {
    const rowId = t.sasTrackId;
    if (!rowId || !projectSampleRowIds.has(rowId) || keepers.has(rowId)) continue;
    const live = await findLiveSampleEngineTrack(engine, rowId, null, engineTracks);
    if (live.status !== 'found') continue;
    keepers.set(rowId, live.engineTrackId);
    for (const dup of live.duplicates) duplicates.add(dup);
  }
  for (const t of engineTracks) {
    if (t.sasTrackId && keepers.has(t.sasTrackId) && !duplicates.has(t.id)) preserved.add(t.id);
  }
  return { keepers, preserved, duplicates };
}
