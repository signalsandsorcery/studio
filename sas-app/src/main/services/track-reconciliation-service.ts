/**
 * Track reconciliation service — the missing ENGINE → DB diff.
 *
 * WHY THIS EXISTS
 * ---------------
 * Every other reconcile path in the app runs DB → engine ("for each DB row,
 * find its engine track" — engine-load.ts, engine-track-match.ts, the scanners).
 * Nothing runs the reverse. So an engine track with NO DB row (e.g. a stray
 * "808" left behind when a duplicate-track INSERT tripped the UNIQUE index and
 * the error was swallowed — see plugin-host-impl.ts) keeps playing forever: it
 * never enters `currentLoop.tracks` (a pure `SELECT ... WHERE project_id = ?`),
 * the per-plugin panel `continue`s past it, and the UI's "mute all" — a loop
 * over visible rows — never touches it. The track is audible but invisible, so
 * the user can't mute or delete it. This service is that missing reverse diff.
 *
 * It powers three surfaces that all share this one implementation:
 *   - the manual "Scan now" diagnostic in Settings → Troubleshooting,
 *   - the `sas_reconcile_*` agent tools, and
 *   - the automatic heal driver (surfaces a stably-orphaned ghost back into the
 *     UI so the user can manage it normally).
 *
 * CLASSIFICATION (per engine track):
 *   - deckClone : name starts with `perf_` (an ephemeral copy made by
 *                 cloneSceneToDeck) — never a ghost; collected as the
 *                 stale-deck signal instead.
 *   - container : a folder/scene/deck track (it is some other track's
 *                 `parentId`, or it is a known scene folder) — informational.
 *   - healthy   : matched to a DB row by sasTrackId, engine_track_id, or name.
 *   - ghost     : a leaf engine track matching none of the above.
 *
 * RACE-SAFETY NOTE: an engine track is created slightly BEFORE its DB row is
 * written (the normal track-creation flow). In a single snapshot that track is
 * (correctly) a ghost. The auto-heal DRIVER's stability gate — not this scan —
 * is what avoids acting on that transient: it only heals a ghost that has
 * stayed orphaned across multiple scans AND past a grace window, by which time
 * the normal flow has written the row and the entry is pruned.
 */

import { v4 as uuidv4 } from 'uuid';
import { getSharedEngine } from '../../audio-engine/engine-client';
import type { TrackInfo } from '../../audio-engine/bridge-interface';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { isEngineBoundTrack } from './engine-bound-track';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

/** Engine track names with this prefix are ephemeral deck clones, never ghosts. */
export const PERF_CLONE_PREFIX = 'perf_';

// ---------------------------------------------------------------------------
// Report shapes
// ---------------------------------------------------------------------------

/** Minimal DB-side row the diff needs, normalised across the three track tables. */
export interface DbTrackRow {
  id: string;
  engineTrackId: string | null;
  displayName: string;
  sceneId: string | null;
  table: 'tracks' | 'audio_tracks' | 'sample_tracks';
}

/** A scene folder track, keyed by its engine folder/item id. */
export interface SceneFolder {
  id: string;
  name: string;
}

/** An audible engine track with no DB row — the "808" case. */
export interface GhostTrack {
  engineId: string;
  sasTrackId: string | null;
  name: string;
  parentId: string | null;
  /** Resolved DB scene id when `parentId` maps to a known scene folder, else null. */
  sceneId: string | null;
  sceneName: string | null;
  muted: boolean;
}

/** An ephemeral `perf_*` deck clone — the stale-deck signal. */
export interface PerfClone {
  engineId: string;
  name: string;
  parentId: string | null;
}

/** A DB row whose engine track is absent (the existing "missing from engine" case). */
export interface DbOrphan {
  id: string;
  table: DbTrackRow['table'];
  displayName: string;
  engineTrackId: string | null;
  sceneId: string | null;
}

export interface ClassificationResult {
  ghostTracks: GhostTrack[];
  perfClones: PerfClone[];
  dbOrphans: DbOrphan[];
  healthyCount: number;
  containerCount: number;
}

export interface TrackSyncReport {
  ghostTracks: GhostTrack[];
  dbOrphans: DbOrphan[];
  healthyCount: number;
  containerCount: number;
  deckState: { perfClones: PerfClone[]; transportPlaying: boolean };
  scannedAt: string;
  projectId: string;
}

// ---------------------------------------------------------------------------
// Pure classification (unit-tested without I/O)
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/**
 * Conservative inverse name match: is there a DB row whose `display_name`
 * corresponds to this (possibly engine-truncated) track name? Used ONLY as a
 * fallback when neither sasTrackId nor engine_track_id link, to avoid falsely
 * flagging a legacy track (no sasTrackId + stale engine id) as a ghost. Leaning
 * toward "healthy" on ambiguity is deliberate: a false ghost would be
 * auto-surfaced into a duplicate row, which is worse than a missed detection.
 */
function findDbRowByName(
  dbRows: readonly DbTrackRow[],
  engineName: string,
): DbTrackRow | undefined {
  if (!engineName) return undefined;
  const exact = dbRows.find((r) => r.displayName === engineName);
  if (exact) return exact;
  // Engine names truncate to 64 chars, so the engine name can be a strict prefix
  // of the full DB display_name. Accept only a UNIQUE prefix hit.
  const prefixHits = dbRows.filter(
    (r) => r.displayName.length > engineName.length && r.displayName.startsWith(engineName),
  );
  return prefixHits.length === 1 ? prefixHits[0] : undefined;
}

/**
 * Build an engine-track-id → scene map from the engine's scene list. Each
 * `SceneInfo.trackIds` is membership-derived engine-side (ancestor walk), so
 * this resolves a track's scene even when its DIRECT parent folder is not the
 * scene folder itself (e.g. a panel-bus submix folder nested under the scene).
 * PURE — the caller passes the scene list in.
 */
export function buildSceneMembership(
  engineScenes: ReadonlyArray<{ id: string; trackIds?: readonly string[] }>,
  sceneFolders: ReadonlyMap<string, SceneFolder>,
): Map<string, SceneFolder> {
  const membership = new Map<string, SceneFolder>();
  for (const s of engineScenes) {
    const scene = sceneFolders.get(s.id);
    if (!scene) continue; // engine folder unknown to the DB (e.g. perf_ clone)
    for (const trackId of s.trackIds ?? []) {
      if (!membership.has(trackId)) membership.set(trackId, scene);
    }
  }
  return membership;
}

/**
 * Diff the engine track list against the DB rows. PURE — the caller pre-loads
 * both lists plus the scene-folder map and passes them in, so this unit-tests
 * with plain fixtures.
 */
export function classifyTracks(
  engineTracks: readonly TrackInfo[],
  dbRows: readonly DbTrackRow[],
  sceneFolders: ReadonlyMap<string, SceneFolder>,
  sceneMembership?: ReadonlyMap<string, SceneFolder>,
): ClassificationResult {
  const dbByAppId = new Map<string, DbTrackRow>(); // tracks.id  === engine sasTrackId
  const dbByEngineId = new Map<string, DbTrackRow>(); // tracks.engine_track_id === itemID
  for (const row of dbRows) {
    dbByAppId.set(row.id, row);
    if (row.engineTrackId) dbByEngineId.set(row.engineTrackId, row);
  }

  // Name-fallback candidates: a row whose engine_track_id points at a LIVE
  // engine track is spoken for — it must never satisfy ANOTHER track's name
  // match. (Two same-named ghosts otherwise mask each other the moment the
  // first one heals: the healed row prefix-matches the second ghost's name
  // and the second is misclassified healthy forever — the dark174 twins.)
  // Rows with a stale/absent engine id remain eligible, preserving the
  // legacy-track lean-healthy intent.
  const liveEngineIds = new Set(engineTracks.map((t) => t.id));
  const nameFallbackRows = dbRows.filter(
    (r) => !r.engineTrackId || !liveEngineIds.has(r.engineTrackId),
  );

  // Any track that is some OTHER track's parent is a folder/container. This
  // catches scene folders and deck folders generically.
  const parentIds = new Set<string>();
  for (const t of engineTracks) {
    if (t.parentId) parentIds.add(t.parentId);
  }

  const matchedDbRowIds = new Set<string>();
  const ghostTracks: GhostTrack[] = [];
  const perfClones: PerfClone[] = [];
  let healthyCount = 0;
  let containerCount = 0;

  for (const t of engineTracks) {
    // 1. Ephemeral deck clone.
    if (t.name.startsWith(PERF_CLONE_PREFIX)) {
      perfClones.push({ engineId: t.id, name: t.name, parentId: t.parentId ?? null });
      continue;
    }
    // 2. Container (folder / scene / deck). Empty scene folders aren't a parent
    //    of anything, so also check the scene-folder map.
    if (parentIds.has(t.id) || sceneFolders.has(t.id)) {
      containerCount++;
      continue;
    }
    // 3. Healthy — matched to a DB row.
    const byAppId = t.sasTrackId ? dbByAppId.get(t.sasTrackId) : undefined;
    const byEngineId = dbByEngineId.get(t.id);
    const match = byAppId ?? byEngineId ?? findDbRowByName(nameFallbackRows, t.name);
    if (match) {
      healthyCount++;
      matchedDbRowIds.add(match.id);
      continue;
    }
    // 4. Ghost — audible, no DB row. Scene attribution: direct parent first,
    //    then engine-reported scene membership (covers tracks whose direct
    //    parent is a nested folder — e.g. a panel bus — rather than the scene).
    const scene =
      (t.parentId ? sceneFolders.get(t.parentId) : undefined) ?? sceneMembership?.get(t.id);
    ghostTracks.push({
      engineId: t.id,
      sasTrackId: t.sasTrackId ?? null,
      name: t.name,
      parentId: t.parentId ?? null,
      sceneId: scene?.id ?? null,
      sceneName: scene?.name ?? null,
      muted: t.muted,
    });
  }

  // DB orphans: DB rows whose engine track is absent (the inverse — the existing
  // "track not found in audio engine" banner case).
  const engineItemIds = new Set(engineTracks.map((t) => t.id));
  const engineAppIds = new Set(
    engineTracks.map((t) => t.sasTrackId).filter((v): v is string => !!v),
  );
  const dbOrphans: DbOrphan[] = [];
  for (const row of dbRows) {
    const present =
      matchedDbRowIds.has(row.id) ||
      engineAppIds.has(row.id) ||
      (row.engineTrackId != null && engineItemIds.has(row.engineTrackId));
    if (!present) {
      dbOrphans.push({
        id: row.id,
        table: row.table,
        displayName: row.displayName,
        engineTrackId: row.engineTrackId,
        sceneId: row.sceneId,
      });
    }
  }

  return { ghostTracks, perfClones, dbOrphans, healthyCount, containerCount };
}

/** Load the normalised track rows for a project across all three track tables. */
export function loadDbTrackRows(_projectId: string): DbTrackRow[] {
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('track-reconciliation-service: the music DB rows');
}

/** Build the engine-folder-id → scene map (matches either engine id column). */
export function loadSceneFolders(_projectId: string): Map<string, SceneFolder> {
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('track-reconciliation-service: the music DB rows');
}

// ---------------------------------------------------------------------------
// Scan (I/O wrapper)
// ---------------------------------------------------------------------------

function emptyReport(scannedAt: string, projectId: string): TrackSyncReport {
  return {
    ghostTracks: [],
    dbOrphans: [],
    healthyCount: 0,
    containerCount: 0,
    deckState: { perfClones: [], transportPlaying: false },
    scannedAt,
    projectId,
  };
}

/**
 * Snapshot the engine ↔ DB track sync state for a project. Read-only.
 * Defaults to the currently-bound project when `projectIdArg` is omitted.
 */
export async function scanTrackSync(projectIdArg?: string): Promise<TrackSyncReport> {
  const projectId = projectIdArg ?? projectBindingService.getCurrentProject()?.id ?? '';
  const scannedAt = new Date().toISOString();
  if (!projectId) return emptyReport(scannedAt, '');

  const engine = await getSharedEngine();
  const listResult = await engine.getTrackList();
  const engineTracks: TrackInfo[] = listResult.ok && listResult.data ? listResult.data : [];

  const dbRows = loadDbTrackRows(projectId);
  const sceneFolders = loadSceneFolders(projectId);

  // Membership map for scene attribution of tracks nested below the scene
  // folder (panel buses). Best-effort: on RPC failure classification falls
  // back to direct-parent attribution only.
  let sceneMembership: Map<string, SceneFolder> | undefined;
  try {
    const sceneListResult = await engine.getSceneList();
    if (sceneListResult.ok && sceneListResult.data) {
      sceneMembership = buildSceneMembership(sceneListResult.data, sceneFolders);
    }
  } catch {
    sceneMembership = undefined;
  }

  const classification = classifyTracks(engineTracks, dbRows, sceneFolders, sceneMembership);

  let transportPlaying = false;
  try {
    const tr = await engine.transportGetStatePolled();
    transportPlaying = tr.ok && tr.data ? !!tr.data.isPlaying : false;
  } catch {
    transportPlaying = false;
  }

  return {
    ghostTracks: classification.ghostTracks,
    dbOrphans: classification.dbOrphans,
    healthyCount: classification.healthyCount,
    containerCount: classification.containerCount,
    deckState: { perfClones: classification.perfClones, transportPlaying },
    scannedAt,
    projectId,
  };
}

// ---------------------------------------------------------------------------
// Surface (the repair primitive)
// ---------------------------------------------------------------------------

export interface SurfaceResult {
  surfaced: boolean;
  /** Present on failure: 'not_a_ghost' | 'no_scene' | 'project_changed' | 'db_write_failed'. */
  reason?: string;
  trackId?: string;
  sceneId?: string;
  name?: string;
  /** True when the ghost was muted in the engine as part of quarantine. */
  muted?: boolean;
}

/**
 * Quarantine + materialise a ghost engine track: MUTE it first (audibility is
 * the harm — a ghost plays sound the user cannot reach), then create a DB row
 * so it appears in the UI and can be managed normally. Reversible — unmute to
 * keep it, or delete it like any track.
 *
 * Refuses when the track is no longer a ghost (already got a row) or has no
 * scene (`parentId` is ROOT/deck — nothing to attach it to).
 *
 * Hard-won details (dark174 incident, docs/atomic-track-birth.md):
 *  - the row write is VERIFIED — saveTrackToDatabase historically swallowed
 *    failures, so "surfaced" used to be reported even when nothing landed;
 *  - `role` stays NULL: 'unclassified' is not a taxonomy role, and a non-NULL
 *    role makes the row eligible for the UNIQUE(project, scene, name, role)
 *    index — two same-named ghosts in one scene could then never both heal;
 *  - the display name gets a "(recovered <engineId>)" suffix so same-named
 *    twins stay distinguishable and collision-proof.
 */
export async function surfaceGhostTrack(
  projectId: string,
  engineId: string,
): Promise<SurfaceResult> {
  // Guard against a project switch between selection and write: saveTrackToDatabase
  // writes to whatever project is CURRENTLY bound, so they must agree.
  if (projectBindingService.getCurrentProject()?.id !== projectId) {
    return { surfaced: false, reason: 'project_changed' };
  }

  // Re-scan so we act on current state, not a stale snapshot.
  const report = await scanTrackSync(projectId);
  const ghost = report.ghostTracks.find((g) => g.engineId === engineId);
  if (!ghost) return { surfaced: false, reason: 'not_a_ghost' };
  if (!ghost.sceneId) return { surfaced: false, reason: 'no_scene' };

  const engine = await getSharedEngine();

  // QUARANTINE FIRST. The stability gate already filtered the create-race
  // transient, so anything reaching here has been audible-but-unreachable for
  // ≥1 minute. Best-effort: a mute failure must not block the surface step.
  let muted = ghost.muted;
  if (!muted) {
    try {
      const muteResult = await engine.setTrackMute(engineId, true);
      muted = muteResult.ok;
    } catch {
      muted = false;
    }
  }

  // Reuse the engine track's stamped app id when it's a valid UUID; else mint one
  // and stamp it onto the engine track so future reopens re-link stably.
  let appId = isUuid(ghost.sasTrackId) ? ghost.sasTrackId : null;
  if (!appId) {
    appId = uuidv4();
    try {
      await engine.setTrackAppId(engineId, appId);
    } catch {
      // Best effort — the row still resolves via engine_track_id this session.
    }
  }

  // The recovered row went to the retired music DB (D-672) through the binding service, which binds no project and
  // saved nothing; the verify read below refuses.
  // Verify the row actually landed; the save path cannot be trusted to throw.
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('track-reconciliation-service: the music DB rows');
}

// ---------------------------------------------------------------------------
// Auto-heal driver — stability gate
// ---------------------------------------------------------------------------

export interface StabilityGateConfig {
  /** Consecutive scans a ghost must persist before it's healable. */
  minScans: number;
  /** Wall-clock a ghost must persist before it's healable (ms). */
  minAgeMs: number;
}

export const DEFAULT_STABILITY: StabilityGateConfig = { minScans: 2, minAgeMs: 60_000 };

interface OrphanAge {
  firstSeenAt: number;
  scanCount: number;
}

/**
 * Update the orphan-age map against the current ghost set and return which
 * ghosts are stable enough to auto-heal. PURE given `now`; mutates `ageMap` in
 * place (prunes entries that are no longer ghosts, increments survivors).
 *
 * A ghost is healable only when it has persisted across `minScans` scans AND
 * `minAgeMs`, AND maps to a real scene (a ROOT/deck-parented ghost can't be
 * surfaced). Pruning on disappearance is what makes the normal track-creation
 * race safe: a freshly-created track gets its DB row within the window, stops
 * being a ghost, and is dropped from the map before it's ever healed.
 */
export function selectHealableGhosts(
  ghosts: readonly GhostTrack[],
  ageMap: Map<string, OrphanAge>,
  now: number,
  config: StabilityGateConfig = DEFAULT_STABILITY,
): GhostTrack[] {
  const currentIds = new Set(ghosts.map((g) => g.engineId));
  for (const id of Array.from(ageMap.keys())) {
    if (!currentIds.has(id)) ageMap.delete(id);
  }

  const healable: GhostTrack[] = [];
  for (const g of ghosts) {
    const prev = ageMap.get(g.engineId);
    const age: OrphanAge = prev
      ? { firstSeenAt: prev.firstSeenAt, scanCount: prev.scanCount + 1 }
      : { firstSeenAt: now, scanCount: 1 };
    ageMap.set(g.engineId, age);

    const stable = age.scanCount >= config.minScans && now - age.firstSeenAt >= config.minAgeMs;
    if (stable && g.sceneId) healable.push(g);
  }
  return healable;
}

// Driver state (module singleton).
const orphanAgeMap = new Map<string, OrphanAge>();
let healTimer: ReturnType<typeof setInterval> | null = null;
let autoHealEnabled = true;
let tickInFlight = false;
let autoHealedListener: ((healed: GhostTrack[]) => void) | null = null;
let rowsOrphanedListener: ((rows: DbOrphan[]) => void) | null = null;

/** Default poll cadence — aligned with the existing 30s health-check feel. */
export const DEFAULT_HEAL_INTERVAL_MS = 30_000;

/** Toggle the auto-heal driver. Disabling clears accrued orphan ages. */
export function setAutoHealEnabled(enabled: boolean): void {
  autoHealEnabled = enabled;
  if (!enabled) {
    orphanAgeMap.clear();
    enginelessAgeMap.clear();
  }
}

export function isAutoHealEnabled(): boolean {
  return autoHealEnabled;
}

/** Clear accrued orphan ages — call on project switch so ages don't carry over. */
export function resetOrphanAges(): void {
  orphanAgeMap.clear();
  enginelessAgeMap.clear();
}

/** Notified after a tick heals ≥1 ghost (used to emit a toast + UI reload). */
export function setAutoHealedListener(fn: ((healed: GhostTrack[]) => void) | null): void {
  autoHealedListener = fn;
}

/** Notified after a tick reclassifies ≥1 engineless 'bound' row as orphaned (toast + UI reload). */
export function setRowsOrphanedListener(fn: ((rows: DbOrphan[]) => void) | null): void {
  rowsOrphanedListener = fn;
}

// Rate limit for heal-failure logging: once per ghost per session. A silent
// forever-retry loop is how the dark174 ghosts survived for days unlogged.
const loggedHealFailures = new Set<string>();

/** Age (ms) past which a 'creating' row with no engine track is saga debris. */
export const CREATING_ROW_GC_AGE_MS = 10 * 60 * 1000;

/**
 * Complete or collect atomic-birth saga leftovers (docs/atomic-track-birth.md):
 *  - REPAIR: a 'creating' row whose birth-stamped engine track exists but whose
 *    finalize UPDATE failed → finish the finalize (engine_track_id + 'bound').
 *  - GC: a 'creating' row with NO engine track, older than the GC age, is
 *    debris from a crashed/compensated birth — never user content (user rows
 *    are 'bound') — and is deleted. Exported for tests.
 */
export function sweepCreatingRows(
  projectId: string,
  engineTracks: readonly TrackInfo[],
  _now: number = Date.now(),
): { repaired: number; collected: number } {
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('track-reconciliation-service: the music DB rows');
}

/** How long a 'bound' `tracks` row must stay engineless before it is reclassified. */
export const ENGINELESS_ROW_ORPHAN_GRACE_MS = 5 * 60 * 1000;
/** And across how many consecutive scans — survives a project load's id refresh. */
export const ENGINELESS_ROW_MIN_SCANS = 3;

/** Per-row observation ages for the engineless sweep (module singleton). */
const enginelessAgeMap = new Map<string, OrphanAge>();

/**
 * Reclassify zombie rows: a `tracks` row that says `binding_status='bound'`
 * but has NO engine track id (NULL or '') can never be played, rendered,
 * frozen, or pushed — yet the UI lists it as a live track and, until
 * 2026-08-29, the arranger freshness diff counted it as a layer (yapyap:
 * two June drum rows blanked on 07-26 kept "2 layer(s) out of sync" lit
 * forever). Nothing in the live path ever re-examined such a row: the
 * atomic-birth sweeper only handles 'creating', the legacy name-match
 * rebind never runs under the legacy engine.
 *
 * Rules (deliberately conservative — a wrongly-hidden real track is worse
 * than a lingering zombie):
 *  - `tracks` only. `sample_tracks` with a NULL engine id are legitimately
 *    "not loaded to the engine yet"; `audio_tracks` are out of scope.
 *  - Empty/NULL engine id ONLY. A row with a stale non-empty id is the
 *    load-time id-refresh case and heals on its own (load-watch 08-22).
 *  - Stability gate like the ghost driver: observed engineless across
 *    ≥ minScans ticks AND ≥ minAgeMs, so a project load or a legacy
 *    save-before-bind window never trips it.
 *  - Reclassify, never delete: the row flips to 'orphaned' (hidden from the
 *    workstation, still listed by the Troubleshooting scan / sas_reconcile_scan,
 *    never auto-deleted — the standing orphan rule). The UPDATE re-checks the
 *    engineless condition so a row that got bound between scan and write is
 *    left alone.
 *
 * Exported for tests; `ageMap`/`now`/`config` are injectable.
 */
export function sweepEnginelessBoundRows(
  projectId: string,
  dbOrphans: readonly DbOrphan[],
  ageMap: Map<string, OrphanAge> = enginelessAgeMap,
  _now: number = Date.now(),
  _config: { minScans: number; minAgeMs: number } = {
    minScans: ENGINELESS_ROW_MIN_SCANS,
    minAgeMs: ENGINELESS_ROW_ORPHAN_GRACE_MS,
  },
): DbOrphan[] {
  const candidates = dbOrphans.filter(
    (o) => o.table === 'tracks' && !isEngineBoundTrack(o.engineTrackId),
  );
  // Forget rows that are no longer engineless orphans (bound, deleted, or
  // already reclassified) so a later relapse starts its clock afresh.
  const candidateIds = new Set(candidates.map((c) => c.id));
  for (const key of Array.from(ageMap.keys())) {
    if (!candidateIds.has(key)) ageMap.delete(key);
  }
  if (candidates.length === 0) return [];

  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('track-reconciliation-service: the music DB rows');
}

/**
 * One auto-heal pass: scan the bound project, age the ghosts, surface the stable
 * ones, and sweep atomic-birth saga leftovers. Never throws — engine/DB hiccups
 * skip the tick. Exported for tests.
 */
export async function runAutoHealTick(): Promise<GhostTrack[]> {
  if (!autoHealEnabled) return [];
  // Re-entrancy guard: never let a slow tick (e.g. during an engine stall)
  // overlap the next interval and double-scan.
  if (tickInFlight) return [];
  tickInFlight = true;
  try {
    const project = projectBindingService.getCurrentProject();
    if (!project?.id) {
      orphanAgeMap.clear();
      enginelessAgeMap.clear();
      return [];
    }

    let report: TrackSyncReport;
    try {
      report = await scanTrackSync(project.id);
    } catch {
      return [];
    }

    // Saga-leftover sweep (repair pending finalizes, GC crash debris). Uses
    // its own engine-list fetch; best-effort per tick.
    try {
      const engine = await getSharedEngine();
      const listResult = await engine.getTrackList();
      if (listResult.ok && listResult.data) {
        sweepCreatingRows(project.id, listResult.data);
      }
    } catch {
      // Next tick retries.
    }

    // Zombie-row sweep: 'bound' rows with no engine track, stable across the
    // gate → reclassified 'orphaned' (never deleted). Best-effort per tick.
    try {
      const orphanedRows = sweepEnginelessBoundRows(project.id, report.dbOrphans);
      if (orphanedRows.length > 0 && rowsOrphanedListener) {
        try {
          rowsOrphanedListener(orphanedRows);
        } catch {
          // A listener error must not break the driver.
        }
      }
    } catch {
      // Next tick retries.
    }

    const healable = selectHealableGhosts(report.ghostTracks, orphanAgeMap, Date.now());
    const healed: GhostTrack[] = [];
    for (const ghost of healable) {
      try {
        const res = await surfaceGhostTrack(project.id, ghost.engineId);
        if (res.surfaced) {
          healed.push(ghost);
          loggedHealFailures.delete(ghost.engineId);
          // Stop re-attempting a healed ghost: it now has a row, so the next scan
          // won't list it — drop its age entry proactively.
          orphanAgeMap.delete(ghost.engineId);
        } else if (!loggedHealFailures.has(ghost.engineId)) {
          loggedHealFailures.add(ghost.engineId);
          console.error(
            `[TrackReconciliation] Auto-heal could not surface ghost ${ghost.engineId} ` +
              `("${ghost.name}", scene "${ghost.sceneName}"): ${res.reason} — retrying each tick.`,
          );
        }
      } catch (err) {
        // Leave it in the map; a later tick retries. Log once per ghost —
        // an eternally-silent retry loop is how ghosts survive for days.
        if (!loggedHealFailures.has(ghost.engineId)) {
          loggedHealFailures.add(ghost.engineId);
          console.error(
            `[TrackReconciliation] Auto-heal threw for ghost ${ghost.engineId} ("${ghost.name}"):`,
            err,
          );
        }
      }
    }

    if (healed.length > 0 && autoHealedListener) {
      try {
        autoHealedListener(healed);
      } catch {
        // A listener error must not break the driver.
      }
    }
    return healed;
  } finally {
    tickInFlight = false;
  }
}

/** Start the background auto-heal interval (idempotent). */
export function startAutoHeal(intervalMs: number = DEFAULT_HEAL_INTERVAL_MS): void {
  if (healTimer) return;
  healTimer = setInterval(() => {
    void runAutoHealTick();
  }, intervalMs);
  // Don't keep the process alive for the heal timer.
  if (typeof healTimer.unref === 'function') healTimer.unref();
}

/** Stop the background auto-heal interval and clear accrued ages. */
export function stopAutoHeal(): void {
  if (healTimer) {
    clearInterval(healTimer);
    healTimer = null;
  }
  orphanAgeMap.clear();
  enginelessAgeMap.clear();
}
