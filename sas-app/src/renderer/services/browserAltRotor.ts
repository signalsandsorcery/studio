/**
 * Whose turn it is in each group of alternatives, loop by loop. Only the plan is made here: the mixer opens and closes
 * the tracks on the audio clock, so a late page timer does not make a turn late.
 *
 * The rotation is Desktop's shared one (shared/alt-tracks/rotation.ts). A pinned group keeps its alternative. While
 * anything is soloed every group waits, and a soloed alternative is heard. A member the musician muted takes no turn; if
 * it was playing alone, the next alternative comes in when the next loop starts, not in the middle of this one.
 */

import { advanceActive, mutePlan, normalizeActive, type ActiveByGroup, type AltRotationGroup } from '../../shared/alt-tracks/rotation';

export interface AltTrackState {
  altGroupId?: string;
  altOrder?: number;
  /** The track's own Mute and Solo buttons. */
  ownMuted?: boolean;
  ownSolo?: boolean;
  /** Soloed in the mix, by itself or through its panel's bus. */
  solo: boolean;
}

/** Where playback is, on the audio clock. */
export interface LoopClock {
  /** The loop playing now, counted from the start of playback. */
  loop: number;
  /** When the next loop starts, in seconds. */
  nextAt: number;
  loopSeconds: number;
  /** Plan every turn before this time. */
  until: number;
}

/** A track's gate: how it is now and when it changes. */
export interface TrackTurns {
  open: boolean;
  later: Array<{ at: number; open: boolean }>;
}

export interface TurnPlan {
  /** Every track in a group, and once more, open, every track that just left one. */
  turns: Map<string, TrackTurns>;
  /** The tracks that began or stopped waiting: their rows show it. */
  changed: string[];
}

function groupsOf(tracks: ReadonlyMap<string, AltTrackState>): AltRotationGroup[] {
  const groups = new Map<string, AltRotationGroup>();
  for (const [id, t] of tracks) {
    if (!t.altGroupId || t.altOrder === undefined) continue;
    const group = groups.get(t.altGroupId) ?? { groupId: t.altGroupId, members: [] };
    group.members.push({ dbId: id, engineTrackId: id, order: t.altOrder, dbMuted: t.ownMuted === true });
    groups.set(t.altGroupId, group);
  }
  return Array.from(groups.values());
}

export class BrowserAltRotor {
  private active: ActiveByGroup = {};
  private loop: number | null = null;
  private waiting = new Set<string>();
  private gated = new Set<string>();

  /** The track is in a group and another alternative plays now. */
  isWaiting(id: string): boolean { return this.waiting.has(id); }

  /** The next loop number is a new count, not a turn: the loop length changed. */
  restart(): void { this.loop = null; }

  /** `clock` is null while nothing plays: the turn is kept, so Play goes on with the same alternative. */
  plan(tracks: ReadonlyMap<string, AltTrackState>, isPinned: (groupId: string) => boolean, clock: LoopClock | null): TurnPlan {
    const groups = groupsOf(tracks);
    const pinned = new Set(groups.map(g => g.groupId).filter(isPinned));
    const held = Array.from(tracks.values()).some(t => t.solo);
    const next = (active: ActiveByGroup): ActiveByGroup => (held ? active : { ...active, ...advanceActive(active, groups, pinned) });

    // The other scenes' groups keep their turn for when they play again.
    const before = this.loop;
    const live = normalizeActive(this.active, groups).active;
    if (clock && before !== null && clock.loop >= before) {
      for (const { groupId, members } of groups) {
        const orderOf = (id?: string) => members.find(m => m.dbId === id)?.order;
        const playing = orderOf(this.active[groupId]);
        if (playing !== undefined && playing !== orderOf(live[groupId])) live[groupId] = this.active[groupId];
      }
    }
    this.active = { ...this.active, ...live };
    this.loop = clock?.loop ?? null;
    // Going back (a new start, a seek) begins a count, it is no turn.
    const passed = before !== null && this.loop !== null ? Math.max(0, this.loop - before) : 0;
    for (let i = 0; i < passed; i += 1) this.active = next(this.active);

    const silent = (active: ActiveByGroup): Set<string> => new Set(
      Object.entries(mutePlan(active, groups)).filter(([id, muted]) => muted && tracks.get(id)?.ownSolo !== true).map(([id]) => id));
    const now = silent(this.active);
    const turns = new Map<string, TrackTurns>();
    for (const id of this.gated) turns.set(id, { open: true, later: [] });
    for (const group of groups) for (const { dbId } of group.members) turns.set(dbId, { open: !now.has(dbId), later: [] });

    if (clock && clock.loopSeconds > 0 && groups.length > 0) {
      let coming = this.active;
      let was = now;
      for (let at = clock.nextAt; at < clock.until; at += clock.loopSeconds) {
        coming = next(coming);
        const then = silent(coming);
        for (const [id, turn] of turns) if (was.has(id) !== then.has(id)) turn.later.push({ at, open: !then.has(id) });
        was = then;
      }
    }

    const changed = Array.from(turns.keys()).filter(id => now.has(id) !== this.waiting.has(id));
    this.waiting = now;
    this.gated = new Set(groups.flatMap(g => g.members.map(m => m.dbId)));
    return { turns, changed };
  }
}
