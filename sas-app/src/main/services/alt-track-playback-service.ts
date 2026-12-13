/**
 * Alt-track playback service — the central round-robin engine for alt groups
 * (Migration 080). One UNIT of each group (members sharing one
 * `alt_group_order` — a multi-sound drum fill; unique orders degenerate to
 * single members) plays per loop-a loop cycle; inactive members are
 * ENGINE-muted only (never `tracks.muted` — the arranger push drops DB-muted
 * layers, and every group member must keep reaching the cloud palette).
 *
 * Timing signal: the engine's per-loop-cycle `deckBoundary` push notification
 * (C++ DeckManager → IPCServer broadcastEvent → onSharedEngineEvent), the
 * same signal sas-recorder uses for chunk boundaries. loop-a only: LOOP-B's
 * SimpleLoopPlayer plays a pre-rendered mixdown with no per-track control —
 * its bake captures exactly one member via computeRenderTrackFilter().
 *
 * Rotation pauses while (a) any solo is active among the scene's tracks
 * (auditioning a member in isolation) or (b) a group is pinned via
 * setPinned() (holding a member inside the full mix). Pointer + pin state
 * are in-memory, transient performance state — reset on app relaunch.
 *
 * DELIBERATE dual-input-rule exception: these per-loop engine mute flips do
 * NOT broadcast `mutations:tool-executed`. They are transient playback state,
 * not a persistent mutation, and a broadcast would trigger LoopWorkstation's
 * debounced full reload on every loop cycle. UI reactivity rides the engine's
 * own `trackStateChanged` push → SDK `onTrackStateChange` instead.
 *
 * S-728 (S-674 app follow-up #5): Legacy projects only. On a project of the
 * engine core the core rotates alt groups itself (its rotors, ADR 0003
 * amendment S-674 §10) and emits the loop-a `deckBoundary` too, so this
 * service must not act there: no boundary advance, no enforce, no mute plan
 * (see {@link coreOwnsRotation}).
 *
 * S-733 (S-674 app follow-up #3): the transient pin store and the actives
 * (setPinned / getPinStates / getActiveStates) also belong to the legacy engine only. On a
 * core project the pins and the unit sounding are the core's
 * (`altGroups.setPinned` / `altGroups.getState`, core-alt-rotation.ts): the
 * core pin host methods and the core `track_alternatives` go there, so here a
 * pin is not stored and the reads answer empty while a core project is open or
 * opening (a stray caller then cannot hold a pin the core never hears).
 */

import {
  onSharedEngineEvent,
  getSharedEngine,
  type EngineEvent,
} from '../../audio-engine/engine-client';
import {
  normalizeActive,
  advanceActive,
  mutePlan,
  type ActiveByGroup,
  type AltRotationGroup,
} from '../../shared/alt-tracks/rotation';
import { loadAltGroupsForScene, type AltGroup } from './alt-track-group-service';
import { getSceneLoopRangeService } from './scene-loop-range-service';
import { isCoreProjectOpenOrOpening } from './core-project-state';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

/**
 * S-728: true while a core project is open or being opened. The core owns the
 * rotation there (and its engine track ids are not the music DB's), so every
 * v1 rotation path returns without touching the engine. The opening window
 * counts too: the outgoing legacy project is already released, so a boundary
 * then must not send legacy engine ids into the incoming core.
 */
function coreOwnsRotation(): boolean {
  return isCoreProjectOpenOrOpening();
}

interface LoopAContext {
  projectId: string;
  sceneId: string;
}

function scopeKey(projectId: string, sceneId: string): string {
  return `${projectId}|${sceneId}`;
}

function toRotationGroups(groups: readonly AltGroup[]): AltRotationGroup[] {
  return groups.map((g) => ({
    groupId: g.groupId,
    members: g.members.map((m) => ({
      dbId: m.dbId,
      engineTrackId: m.engineTrackId,
      order: m.order,
      dbMuted: m.dbMuted,
    })),
  }));
}

export class AltTrackPlaybackService {
  /** scopeKey → (groupId → active dbId). */
  private readonly activeByScope = new Map<string, ActiveByGroup>();
  /** scopeKey → set of pinned groupIds. */
  private readonly pinnedByScope = new Map<string, Set<string>>();
  /** Last engine mute value this service applied, keyed by engine track id. */
  private readonly appliedMutes = new Map<string, boolean>();
  /** The scene currently on loop-a (set by the deck load/play enforce hooks). */
  private loopAContext: LoopAContext | null = null;
  private unsubscribe: (() => void) | null = null;
  /** Serializes boundary handling — a slow engine call must not interleave. */
  private processing = false;

  /** Subscribe to engine events. Idempotent; called once at app startup. */
  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = onSharedEngineEvent((event: EngineEvent): void => {
      if (event.eventName !== 'deckBoundary') return;
      const deckId = String((event.params as Record<string, unknown>).deckId ?? '');
      if (deckId !== 'loop-a') return;
      // S-728: the core's own loop-a boundary (its rotors already advanced).
      if (coreOwnsRotation()) return;
      void this.handleLoopBoundary();
    });
  }

  stop(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  // ── Pinning (transient; consumed by the PluginHost mixin) ─────────────────

  setPinned(projectId: string, sceneId: string, groupId: string, pinned: boolean): void {
    // S-733: a core project's pins are the core's (altGroups.setPinned); never stored here.
    if (coreOwnsRotation()) {
      console.warn(`[AltTrackPlayback] setPinned ignored on a core project (the core holds the pins): ${groupId}`);
      return;
    }
    const key = scopeKey(projectId, sceneId);
    const set = this.pinnedByScope.get(key) ?? new Set<string>();
    if (pinned) {
      set.add(groupId);
    } else {
      set.delete(groupId);
    }
    this.pinnedByScope.set(key, set);
  }

  getPinStates(projectId: string, sceneId: string): Record<string, boolean> {
    // S-733: a core project's pins are read from the core (altGroups.getState).
    if (coreOwnsRotation()) return {};
    const set = this.pinnedByScope.get(scopeKey(projectId, sceneId));
    const out: Record<string, boolean> = {};
    if (set) {
      for (const groupId of set) out[groupId] = true;
    }
    return out;
  }

  /** Current rotation actives (groupId → representative dbId of the active
   *  UNIT — its order identifies which unit is audible) for one scene. */
  getActiveStates(projectId: string, sceneId: string): ActiveByGroup {
    // S-733: a core project's sounding unit is the core's (altGroups.getState `current`).
    if (coreOwnsRotation()) return {};
    return { ...(this.activeByScope.get(scopeKey(projectId, sceneId)) ?? {}) };
  }

  // ── Playback enforcement ──────────────────────────────────────────────────

  /**
   * Called after a scene is loaded/prepared on loop-a: remember the scene as
   * the rotation context and apply the current (normalized) actives WITHOUT
   * advancing — pressing play repeatedly must not skip members.
   */
  async enforceForScene(projectId: string, sceneId: string): Promise<void> {
    // S-728: a core project's play path is core-deck-play.ts; never claim loop-a for it.
    if (coreOwnsRotation()) return;
    this.loopAContext = { projectId, sceneId };
    await this.applyForScene(projectId, sceneId);
  }

  /**
   * Normalize + apply the scene's group mute plans without advancing and
   * WITHOUT claiming the loop-a rotation context. Used after group edits from
   * a panel (which may be viewing a different scene than the one playing) so
   * engine mute state reflects the group immediately — the ● indicator and
   * audible state are the un-muted member.
   */
  async applyForScene(projectId: string, sceneId: string): Promise<void> {
    // S-728: the core's rotors decide what sounds; a v1 mute plan would fight them.
    if (coreOwnsRotation()) return;
    try {
      const groups = this.loadGroups(projectId, sceneId);
      if (groups.length === 0) return;
      const key = scopeKey(projectId, sceneId);
      const { active } = normalizeActive(this.activeByScope.get(key) ?? {}, groups);
      this.activeByScope.set(key, active);
      await this.applyMutePlan(active, groups, { force: true });
    } catch (error: unknown) {
      console.warn('[AltTrackPlayback] applyForScene failed (non-fatal):', error);
    }
  }

  /**
   * Engine track ids to EXCLUDE from a scene render: every alt-group member
   * outside its BAKE UNIT. Empty when the scene has no multi-member groups.
   *
   * The bake unit is DB-deterministic — the order of the first non-DB-muted
   * member in (order, dbId) sort (lowest order when the whole group is
   * DB-muted) — because the render cache hash is computed from the DB alone;
   * the in-memory rotation pointer and pin state must not leak into cached
   * artifacts. A DB-muted member INSIDE the bake unit is still excluded: the
   * C++ SceneRenderer force-unmutes everything, so leaving it in would
   * resurrect user-muted audio.
   */
  computeRenderExclusions(projectId: string, sceneId: string): Set<string> {
    const excluded = new Set<string>();
    let groups: AltGroup[];
    try {
      groups = this.loadGroups(projectId, sceneId);
    } catch (error: unknown) {
      console.warn('[AltTrackPlayback] computeRenderExclusions failed (non-fatal):', error);
      return excluded;
    }
    for (const group of groups) {
      if (group.members.length < 2) continue;
      const ordered = [...group.members].sort(
        (a, b) => a.order - b.order || (a.dbId < b.dbId ? -1 : a.dbId > b.dbId ? 1 : 0)
      );
      const allDbMuted = ordered.every((m) => m.dbMuted);
      const bakeOrder = (ordered.find((m) => !m.dbMuted) ?? ordered[0]).order;
      for (const m of ordered) {
        const inBakeUnit = m.order === bakeOrder && (allDbMuted || !m.dbMuted);
        if (!inBakeUnit && m.engineTrackId) excluded.add(m.engineTrackId);
      }
    }
    return excluded;
  }

  /** Every engine track id this scene owns, per the DB (all three tables). */
  sceneEngineTrackIdsFromDb(projectId: string, sceneId: string): string[] {
    return [...this.loadSceneEngineIds(projectId, sceneId)];
  }

  /** One loop-a loop cycle completed: advance the rotation and apply it. */
  private async handleLoopBoundary(): Promise<void> {
    if (this.processing) return;
    const ctx = this.loopAContext;
    if (!ctx) return;
    // Sub-loop window active (loop markers) → hold the current member steady:
    // the user is tweaking one part and needs a stable reference, and a short
    // window would otherwise rotate members many times per scene. EXPLICIT
    // structural check — today's DeckClock also stops emitting boundaries
    // while a sub-loop is active (its wrap detector never sees the short
    // jump), but the pause must not depend on that accident.
    if (getSceneLoopRangeService().get(ctx.sceneId)) return;
    this.processing = true;
    try {
      // Fresh DB read every boundary — groups may be edited (or members
      // deleted) while the loop plays.
      const groups = this.loadGroups(ctx.projectId, ctx.sceneId);
      if (groups.length === 0) return;

      // Solo anywhere among this scene's tracks pauses rotation: the user is
      // auditioning a member (or any layer) in isolation.
      const engine = await getSharedEngine();
      const listResult = await engine.getTrackList();
      const engineTracks = listResult.ok && listResult.data ? listResult.data : [];
      const sceneEngineIds = this.loadSceneEngineIds(ctx.projectId, ctx.sceneId);
      const soloActive = engineTracks.some(
        (t: { id: string; solo?: boolean }) => t.solo === true && sceneEngineIds.has(t.id)
      );
      if (soloActive) return;

      const key = scopeKey(ctx.projectId, ctx.sceneId);
      const pinned = this.pinnedByScope.get(key) ?? new Set<string>();
      const { active: current } = normalizeActive(this.activeByScope.get(key) ?? {}, groups);
      const next = advanceActive(current, groups, pinned);
      this.activeByScope.set(key, next);
      await this.applyMutePlan(next, groups, { force: false });
    } catch (error: unknown) {
      console.warn('[AltTrackPlayback] loop-boundary rotation failed (non-fatal):', error);
    } finally {
      this.processing = false;
    }
  }

  /**
   * Apply a mute plan through the engine, diffed against what this service
   * last applied so steady-state loops send only the flips of an actual
   * swap (two for single-member units, up to member-count for fills). `force` re-sends everything (deck load/prepare paths reset engine
   * mute state underneath us).
   */
  private async applyMutePlan(
    active: ActiveByGroup,
    groups: readonly AltGroup[],
    options: { force: boolean }
  ): Promise<void> {
    const rotationGroups = toRotationGroups(groups);
    const plan = mutePlan(active, rotationGroups);
    const engineIdByDbId = new Map<string, string>();
    for (const group of groups) {
      for (const m of group.members) {
        if (m.engineTrackId) engineIdByDbId.set(m.dbId, m.engineTrackId);
      }
    }
    const engine = await getSharedEngine();
    for (const [dbId, muted] of Object.entries(plan)) {
      // S-728: a core project opened while this plan was in flight: stop before the next engine write.
      if (coreOwnsRotation()) return;
      const engineId = engineIdByDbId.get(dbId);
      if (!engineId) continue;
      if (!options.force && this.appliedMutes.get(engineId) === muted) continue;
      const result = await engine.setTrackMute(engineId, muted);
      if (result.ok) {
        this.appliedMutes.set(engineId, muted);
      } else {
        // Stale engine id (track deleted mid-play) — drop it and move on.
        this.appliedMutes.delete(engineId);
        console.warn(`[AltTrackPlayback] setTrackMute(${engineId}) failed: ${result.error}`);
      }
    }
  }

  private loadGroups(projectId: string, sceneId: string): AltGroup[] {
    return loadAltGroupsForScene(this.getDb(), projectId, sceneId);
  }

  private loadSceneEngineIds(projectId: string, sceneId: string): Set<string> {
    const db = this.getDb();
    const ids = new Set<string>();
    for (const table of ['tracks', 'audio_tracks', 'sample_tracks']) {
      const rows = db
        .prepare(
          `SELECT engine_track_id FROM ${table}
           WHERE project_id = ? AND scene_id = ? AND engine_track_id IS NOT NULL`
        )
        .all(projectId, sceneId) as Array<{ engine_track_id: string }>;
      for (const row of rows) ids.add(row.engine_track_id);
    }
    return ids;
  }

  private getDb(): import('better-sqlite3').Database {
    // Lazy require keeps module load side-effect free for tests.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('alt-track-playback-service: the music DB rows');
  }
}

let instance: AltTrackPlaybackService | null = null;

export function getAltTrackPlaybackService(): AltTrackPlaybackService {
  if (!instance) {
    instance = new AltTrackPlaybackService();
  }
  return instance;
}
