/**
 * Alternatives on Web: the panel host's `groupTrackAlternatives`, `removeTrackAlternative`, `setAltGroupPinned` and
 * `getAltGroupPinStates`. A group is several tracks of one panel and scene of which one plays per loop.
 *
 * The rules, codes and words are Desktop's (main/services/core-alt-groups.ts and core-alt-group-host.ts);
 * browserAltGroups.test.ts runs the same cases through both planners. The membership is stored on the tracks, so it
 * travels with a copied scene. A group edit is one Undo step. A pin lasts for the session: never stored, never undone.
 */

import { PluginError } from '../../shared/types/plugin-sdk.types';
import { newBrowserEntityId } from './browserIds';
import type { AltMembershipWrite, BrowserPluginStateStore, BrowserPluginTrack } from './browserPluginState';

export const MAX_ALT_ORDER = 1023;
export const MAX_ALT_GROUPS_PER_SCENE = 32;

/** One group edit, as the edit history holds it. */
export interface AltGroupStep {
  pluginId: string;
  sceneId: string;
  before: AltMembershipWrite[];
  after: AltMembershipWrite[];
}

const refuse = (code: string, message: string): never => {
  throw new PluginError('VALIDATION_ERROR', message, { code });
};

/** A track's group, or null when it is in none (the id and the order are set together or not at all). */
function membership(track: BrowserPluginTrack): { groupId: string; order: number } | null {
  return track.altGroupId && typeof track.altGroupOrder === 'number'
    ? { groupId: track.altGroupId, order: track.altGroupOrder } : null;
}

/** Plan a grouping over one scene's tracks. Throws before anything is written, so there is never half a group. */
export function planAltGroup(
  scene: readonly BrowserPluginTrack[],
  members: ReadonlyArray<string | readonly string[]>,
  mintId: () => string = newBrowserEntityId,
): AltMembershipWrite[] {
  const units: string[][] = [];
  const single = new Set<string>();
  const seen = new Set<string>();
  for (const input of members) {
    // A track named twice by itself counts once; a track in two units is a mistake.
    if (typeof input === 'string' && single.has(input)) continue;
    const ids = typeof input === 'string' ? [input] : Array.from(new Set(input));
    if (ids.length === 0) continue;
    for (const id of ids) {
      if (seen.has(id)) refuse('DUPLICATE_TRACK', `Track "${id}" appears in more than one unit`);
      seen.add(id);
    }
    if (typeof input === 'string') single.add(input);
    units.push(ids);
  }
  const tooFew = (): never => refuse('TOO_FEW_TRACKS', 'An alternatives group needs at least 2 units');
  if (units.length === 0) tooFew();

  const unitTracks = units.map(ids => ids.map((id) => {
    // A Loops panel sample is no generated part, so it cannot be an alternative.
    const track = scene.find(t => t.id === id && t.contentType !== 'sample');
    return track ?? refuse('TRACK_NOT_FOUND', `Track "${id}" not found in this scene — alternatives must all live in one scene`);
  }));
  const tracks = unitTracks.flat();
  if (new Set(tracks.map(t => t.pluginId)).size > 1) {
    refuse('CROSS_PANEL', 'Alternatives must belong to the same panel (v1 groups are same-panel only)');
  }
  const groupsOf = (list: readonly BrowserPluginTrack[]): string[] =>
    Array.from(new Set(list.flatMap(t => membership(t)?.groupId ?? [])));
  const existing = groupsOf(tracks);
  if (existing.length > 1) {
    refuse('SPANS_MULTIPLE_GROUPS', 'Tracks span two existing alternatives groups — remove members from one group first');
  }
  if (existing.length === 0) {
    if (units.length < 2) tooFew();
    const held = groupsOf(scene).length;
    if (held >= MAX_ALT_GROUPS_PER_SCENE) {
      refuse('TOO_MANY_GROUPS', `The scene already holds ${held} alternatives groups, the most a scene can hold — remove one first`);
    }
  }

  const altGroupId = existing[0] ?? mintId();
  const ordersIn = (list: readonly BrowserPluginTrack[]): number[] =>
    list.flatMap((t) => { const m = membership(t); return m?.groupId === altGroupId ? [m.order] : []; });
  let nextOrder = Math.max(-1, ...ordersIn(scene)) + 1;
  return unitTracks.flatMap((unit) => {
    const orders = new Set(ordersIn(unit));
    if (orders.size > 1) refuse('UNIT_SPANS_ORDERS', 'A unit mixes members of two existing alternatives — split them first');
    const altGroupOrder = Array.from(orders)[0] ?? nextOrder++;
    if (altGroupOrder > MAX_ALT_ORDER) refuse('ORDER_LIMIT', `An alternatives group holds at most ${MAX_ALT_ORDER + 1} units`);
    return unit.filter(t => membership(t)?.groupId !== altGroupId).map(t => ({ trackId: t.id, altGroupId, altGroupOrder }));
  });
}

/** Plan a track (or its whole unit) leaving its group. One alternative left is no group, so the rest is cleared too. */
export function planAltRemoval(scene: readonly BrowserPluginTrack[], trackId: string, unit: boolean): AltMembershipWrite[] {
  const track = scene.find(t => t.id === trackId) ?? refuse('TRACK_NOT_FOUND', `Track "${trackId}" not found`);
  const own = membership(track);
  if (!own) return [];
  const members = scene.filter(t => membership(t)?.groupId === own.groupId);
  const leaves = (t: BrowserPluginTrack): boolean => t.id === trackId || (unit && membership(t)?.order === own.order);
  const leaving = [track, ...members.filter(t => t.id !== trackId && leaves(t))];
  const left = members.filter(t => !leaves(t));
  const dissolves = new Set(left.map(t => membership(t)?.order)).size <= 1;
  return [...leaving, ...(dissolves ? left : [])].map(t => ({ trackId: t.id, altGroupId: null, altGroupOrder: null }));
}

interface AltGroupHost {
  store: BrowserPluginStateStore;
  projectId(): string;
  /** Run one edit through the project's write gate. */
  write<T>(apply: () => T): Promise<T>;
  /** Record the edit as one Undo step. */
  record(label: string, step: AltGroupStep): void;
  /** The tracks of a panel changed: the engine, the rows and the document hear of it. */
  changed(method: string, step: AltGroupStep): void;
}

const METHODS = new Set(['groupTrackAlternatives', 'removeTrackAlternative', 'setAltGroupPinned', 'getAltGroupPinStates']);

export class BrowserAltGroups {
  private readonly pins = new Set<string>();

  constructor(private readonly host: AltGroupHost) {}

  handles(method: string): boolean { return METHODS.has(method); }

  isPinned(sceneId: string, groupId: string): boolean { return this.pins.has(this.pinKey(sceneId, groupId)); }

  async invoke(pluginId: string, method: string, args: readonly unknown[], sceneId?: string | null): Promise<unknown> {
    if (method === 'getAltGroupPinStates') {
      if (!sceneId) return {};
      return Object.fromEntries(this.groupIds(sceneId).filter(id => this.isPinned(sceneId, id)).map(id => [id, true]));
    }
    if (method === 'setAltGroupPinned') return this.setPinned(this.activeScene(pluginId, sceneId), args[0], Boolean(args[1]));
    if (method === 'groupTrackAlternatives') {
      const scene = this.activeScene(pluginId, sceneId);
      const members = this.memberIds(args[0]);
      const ids = members.flat();
      if (ids.length < 2) throw new PluginError('VALIDATION_ERROR', 'groupTrackAlternatives needs at least 2 engine track ids');
      for (const id of ids) this.owned(pluginId, id);
      return this.edit('Group alternatives', method, pluginId, scene, tracks => planAltGroup(tracks, members));
    }
    // The track's own scene is edited, but an active scene is still required, as on Desktop.
    const track = this.owned(pluginId, args[0]);
    this.activeScene(pluginId, sceneId);
    const unit = (args[1] as { unit?: unknown } | null | undefined)?.unit === true;
    return this.edit('Remove alternative', method, pluginId, track.sceneId, tracks => planAltRemoval(tracks, track.id, unit));
  }

  private pinKey(sceneId: string, groupId: string): string { return JSON.stringify([this.host.projectId(), sceneId, groupId]); }

  private sceneTracks(sceneId: string): BrowserPluginTrack[] {
    return this.host.store.listAllTracks().filter(t => t.sceneId === sceneId);
  }

  private groupIds(sceneId: string): string[] {
    return Array.from(new Set(this.sceneTracks(sceneId).flatMap(t => membership(t)?.groupId ?? [])));
  }

  private activeScene(pluginId: string, sceneId?: string | null): string {
    if (!sceneId) {
      throw new PluginError('NO_ACTIVE_SCENE', 'No active scene selected. Select a scene before creating tracks.', { pluginId });
    }
    return sceneId;
  }

  private owned(pluginId: string, trackId: unknown): BrowserPluginTrack {
    const track = this.host.store.listAllTracks().find(t => t.id === trackId && t.pluginId === pluginId);
    if (!track) {
      throw new PluginError('NOT_OWNED', `Plugin "${pluginId}" does not own track "${String(trackId ?? '')}"`, {
        pluginId, trackId, reason: 'NOT_OWNED',
      });
    }
    return track;
  }

  private memberIds(members: unknown): Array<string | string[]> {
    if (!Array.isArray(members) || members.length === 0) {
      throw new PluginError('VALIDATION_ERROR', 'groupTrackAlternatives needs engine track ids (strings or unit arrays)');
    }
    return members.map((member: unknown) => {
      if (typeof member === 'string') return member;
      if (Array.isArray(member) && member.every((id): id is string => typeof id === 'string')) return [...member];
      throw new PluginError('VALIDATION_ERROR', 'groupTrackAlternatives members must be engine track ids or arrays of them');
    });
  }

  private async edit(
    label: string, method: string, pluginId: string, sceneId: string,
    plan: (tracks: BrowserPluginTrack[]) => AltMembershipWrite[],
  ): Promise<void> {
    // The plan is made inside the write gate, on the tracks it is applied to.
    const step = await this.host.write((): AltGroupStep | null => {
      const tracks = this.sceneTracks(sceneId);
      const after = plan(tracks);
      if (after.length === 0) return null;
      const before = after.map(({ trackId }) => {
        const track = tracks.find(t => t.id === trackId);
        return { trackId, altGroupId: track?.altGroupId ?? null, altGroupOrder: track?.altGroupOrder ?? null };
      });
      this.host.store.setAltMemberships(sceneId, after);
      const made = { pluginId, sceneId, before, after };
      this.host.record(label, made);
      return made;
    });
    if (step) this.host.changed(method, step);
  }

  private setPinned(sceneId: string, groupId: unknown, pinned: boolean): void {
    if (typeof groupId !== 'string' || !this.groupIds(sceneId).includes(groupId)) {
      throw new PluginError('VALIDATION_ERROR', `setAltGroupPinned: no alt group "${String(groupId)}" in the active scene`);
    }
    if (pinned) this.pins.add(this.pinKey(sceneId, groupId));
    else this.pins.delete(this.pinKey(sceneId, groupId));
  }
}
