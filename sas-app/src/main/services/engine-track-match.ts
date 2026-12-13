/**
 * Pure helpers for re-linking a database track row to its live engine track
 * after a project (re)open.
 *
 * WHY THIS EXISTS
 * ---------------
 * The legacy engine assigns a FRESH numeric `itemID` to every track on each
 * project open, so the `engine_track_id` stored in the DB goes stale and the app
 * must re-link DB rows to engine tracks. Historically that re-link matched on the
 * track's `display_name` — which is fragile and violates the repo rule "track
 * names are for DISPLAY ONLY, never for lookups":
 *   - the legacy engine truncates track names to 64 chars, so a long sample filename
 *     (e.g. 92 chars) never `===` its own truncated engine-track name.
 *   - The user can rename a track, decoupling DB name from engine name.
 *
 * The durable fix is `sasTrackId`: the app stamps the row's DB UUID onto the
 * engine track's ValueTree at creation (survives save/reload) and re-links on it.
 * `matchEngineTrackByAppId` is that primary path. `matchEngineTrackByName` remains
 * ONLY as the one-time migration fallback for tracks created before `sasTrackId`
 * existed (no id stamped yet); callers should stamp the id after a successful name
 * match so subsequent opens use the stable path.
 *
 * Both functions are PURE (no I/O) so they unit-test trivially: the caller
 * pre-loads the engine track list and passes it in.
 */

/** Minimal shape these matchers need from an engine track. */
export interface EngineTrackLike {
  id: string;
  name: string;
  sasTrackId?: string;
}

/**
 * Primary reconnection: match a DB row to its live engine track by the stable
 * app id (`sasTrackId` === the row's DB UUID).
 *
 * Requires a NON-EMPTY id and a UNIQUE match:
 *   - empty/undefined id must never match (every legacy track has `''`, so an
 *     empty query would match the first legacy track), and
 *   - a duplicate id is ambiguous (should never happen for canonical tracks;
 *     ephemeral perf_* clones carry no `sasTrackId`, so they are excluded
 *     naturally), so we refuse rather than guess.
 *
 * @param exclude engine ids already claimed earlier in the same adoption pass.
 * @returns the matched engine track id, or null when absent/ambiguous.
 */
export function matchEngineTrackByAppId(
  engineTracks: ReadonlyArray<EngineTrackLike>,
  appId: string | null | undefined,
  exclude?: ReadonlySet<string>,
): string | null {
  if (!appId) return null;
  const hits = engineTracks.filter(
    (t) => t.sasTrackId === appId && (exclude ? !exclude.has(t.id) : true),
  );
  return hits.length === 1 ? hits[0].id : null;
}

/**
 * LEGACY/migration fallback: match a stored `display_name` against the live
 * engine track list, tolerating engine-side name truncation, and ONLY when the
 * winner is unambiguous.
 *
 * Match order:
 *   1. Exact name equality (short names that were never truncated).
 *   2. Unique truncation prefix: exactly one engine track whose (strictly
 *      shorter) name is a prefix of the stored `display_name`. Two or more
 *      candidates → no match (we refuse to guess), zero → no match.
 *
 * @param exclude engine ids already claimed earlier in the same adoption pass.
 * @returns the matched engine track id, or null when absent/ambiguous.
 */
export function matchEngineTrackByName(
  engineTracks: ReadonlyArray<EngineTrackLike>,
  displayName: string | null | undefined,
  exclude?: ReadonlySet<string>,
): string | null {
  if (!displayName) return null;
  const avail =
    exclude && exclude.size > 0
      ? engineTracks.filter((t) => !exclude.has(t.id))
      : engineTracks;

  // 1. Exact match — UNIQUE only. Scene duplication copies display_name
  //    verbatim, so two same-named tracks in different scenes is the normal
  //    case; first-match-wins here let heal sites stamp this row's UUID onto
  //    another scene's track. Refuse to guess (two-plus exact hits are
  //    ambiguous by definition — don't fall through to the prefix branch),
  //    mirroring matchEngineTrackByAppId and the prefix branch below.
  const exactHits = avail.filter((t) => t.name === displayName);
  if (exactHits.length === 1) return exactHits[0].id;
  if (exactHits.length > 1) return null;

  // 2. Unique truncation-tolerant prefix match. The engine name must be a STRICT
  //    prefix of the full stored name (genuinely shorter) — the signature of
  //    engine-side truncation. Require exactly one winner to avoid mis-binding
  //    two tracks that happen to share a long common prefix.
  const prefixHits = avail.filter(
    (t) =>
      t.name.length > 0 &&
      t.name.length < displayName.length &&
      displayName.startsWith(t.name),
  );
  return prefixHits.length === 1 ? prefixHits[0].id : null;
}
