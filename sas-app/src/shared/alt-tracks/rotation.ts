/**
 * Alt-track round-robin rotation — pure logic, no I/O.
 *
 * Generalizes the mix-assets `round-robin.ts` shape to arbitrary alt groups
 * (Migration 080): every group of alternatives has exactly ONE ACTIVE UNIT
 * at a time; the rest are engine-muted. The pointer advances one step per
 * loop-a loop cycle (alt-track-playback-service), so successive loops cycle
 * the pool — "synchronous variations" of the same part.
 *
 * UNITS (drum fills, 2026-08): members sharing one `alt_group_order` form a
 * UNIT — tracks that sound TOGETHER as one alternative (e.g. the kick + tom
 * layers of one drum fill). Rotation steps between DISTINCT order values,
 * and the whole active unit is unmuted at once. The active pointer stays a
 * single member dbId (its ORDER identifies the unit; the canonical pointer
 * is the unit's representative — lowest-dbId eligible member). Groups with
 * unique orders (every alt group before units existed) degenerate to
 * exactly the old one-member-per-loop behavior, bit for bit.
 *
 * DB-muted members (explicit user intent, `tracks.muted = 1`) are excluded
 * from the pool AND from every mute plan: rotation never overrides a user
 * mute in either direction — a DB-muted track inside an otherwise-active
 * unit stays silent while the rest of its unit plays. Sole eligible units
 * always play. Engine mutes applied from these plans are deliberately NEVER
 * persisted to `tracks.muted` — the arranger push drops DB-muted layers,
 * and every group member must keep reaching the cloud palette.
 */

export interface AltRotationMember {
  /** tracks.id (DB UUID) — the stable rotation key. */
  dbId: string;
  /** Engine itemID for applying mutes; null when not engine-bound. */
  engineTrackId: string | null;
  /** Rotation order within the group (lowest plays first). Members sharing an order form a UNIT. */
  order: number;
  /** Persisted user-mute intent — excluded from rotation entirely. */
  dbMuted: boolean;
}

export interface AltRotationGroup {
  groupId: string;
  members: AltRotationMember[];
}

/** groupId → dbId of a member of the unit that plays this loop. */
export type ActiveByGroup = Record<string, string>;

/**
 * Eligible rotation pool of a group: non-DB-muted members ordered by
 * `order`, dbId tiebreak (deterministic within a unit; the tiebreak never
 * fires for unique-order groups).
 */
function pool(group: AltRotationGroup): AltRotationMember[] {
  return [...group.members]
    .filter((m) => !m.dbMuted)
    .sort((a, b) => a.order - b.order || (a.dbId < b.dbId ? -1 : a.dbId > b.dbId ? 1 : 0));
}

/** Ascending distinct order values of the group's eligible pool. */
export function distinctOrders(group: AltRotationGroup): number[] {
  const orders: number[] = [];
  for (const m of pool(group)) {
    if (orders.length === 0 || orders[orders.length - 1] !== m.order) orders.push(m.order);
  }
  return orders;
}

/** Eligible members of one unit (the group's members with `order`). */
export function unitMembers(group: AltRotationGroup, order: number): AltRotationMember[] {
  return pool(group).filter((m) => m.order === order);
}

/**
 * The order value of the group's active unit, per the pointer — undefined
 * when the group has no (live, eligible) active member.
 */
export function activeOrderOf(
  active: ActiveByGroup,
  group: AltRotationGroup
): number | undefined {
  const a = active[group.groupId];
  if (a === undefined) return undefined;
  return pool(group).find((m) => m.dbId === a)?.order;
}

/**
 * Ensure every group with an eligible pool points at a LIVE eligible member
 * (stale dbIds — deletions, group edits, freshly DB-muted actives — reset to
 * the first in order), and groups without eligible members carry no entry.
 * An active member that was just muted hands over to an eligible sibling of its
 * unit, if there is one: the rest of the unit keeps playing.
 * A pointer at any live member of a unit is kept as-is (the unit is derived
 * from its order) — no forced canonicalization, no spurious `changed` flips.
 */
export function normalizeActive(
  stored: ActiveByGroup,
  groups: readonly AltRotationGroup[]
): { active: ActiveByGroup; changed: boolean } {
  const active: ActiveByGroup = {};
  let changed = false;
  const knownGroups = new Set(groups.map((g) => g.groupId));
  for (const key of Object.keys(stored)) {
    if (!knownGroups.has(key)) changed = true;
  }
  for (const group of groups) {
    const eligible = pool(group);
    const current = stored[group.groupId];
    if (eligible.length === 0) {
      if (current !== undefined) changed = true;
      continue;
    }
    if (current && eligible.some((m) => m.dbId === current)) {
      active[group.groupId] = current;
    } else {
      const order = group.members.find((m) => m.dbId === current)?.order;
      active[group.groupId] = (eligible.find((m) => m.order === order) ?? eligible[0]).dbId;
      changed = true;
    }
  }
  return { active, changed };
}

/**
 * Advance every group one step around its eligible pool of UNITS (distinct
 * order values). A group whose active unit was muted steps on from that
 * unit's place. Groups with a single eligible unit stay put;
 * `pinnedGroupIds` hold their current member (and thereby its unit). The
 * returned pointer is the next unit's representative (lowest-dbId eligible
 * member).
 */
export function advanceActive(
  current: ActiveByGroup,
  groups: readonly AltRotationGroup[],
  pinnedGroupIds?: ReadonlySet<string>
): ActiveByGroup {
  const next: ActiveByGroup = {};
  for (const group of groups) {
    const eligible = pool(group);
    if (eligible.length === 0) continue;
    const currentDbId = current[group.groupId];
    if (pinnedGroupIds?.has(group.groupId) && currentDbId !== undefined) {
      const held = eligible.find((m) => m.dbId === currentDbId);
      next[group.groupId] = held ? held.dbId : eligible[0].dbId;
      continue;
    }
    const orders = distinctOrders(group);
    const currentOrder = group.members.find((m) => m.dbId === currentDbId)?.order;
    const nextOrder =
      currentOrder === undefined ? orders[0] : (orders.find((o) => o > currentOrder) ?? orders[0]);
    // Representative of the next unit: first pool member with that order.
    next[group.groupId] = eligible.find((m) => m.order === nextOrder)!.dbId;
  }
  return next;
}

/**
 * dbId → should-be-engine-muted, covering ONLY eligible (non-DB-muted)
 * members: a member is muted exactly when its group has an active unit and
 * the member's order differs from it (unit siblings of the active member
 * stay unmuted — they sound together). DB-muted members are absent —
 * rotation never touches a user-muted track's engine state. A stale active
 * pointer (defined but not in the pool) mutes every eligible member, same
 * as before units existed — normalizeActive prevents this in practice.
 */
export function mutePlan(
  active: ActiveByGroup,
  groups: readonly AltRotationGroup[]
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const group of groups) {
    const a = active[group.groupId];
    const eligible = pool(group);
    const activeOrder =
      a !== undefined ? eligible.find((m) => m.dbId === a)?.order : undefined;
    for (const m of eligible) {
      out[m.dbId] = a !== undefined && m.order !== activeOrder;
    }
  }
  return out;
}

export function sameActive(a: ActiveByGroup, b: ActiveByGroup): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((k) => a[k] === b[k]);
}
