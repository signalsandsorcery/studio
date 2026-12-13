/**
 * S-733: a fake of the core's alt-group rotation wire, `altGroups.getState` / `altGroups.setPinned`, in the exact shapes
 * of sas-engine-core l2-package 47ec4151 (`crates/core/src/alt_rotation.rs` `serve` / `AltRotation::state`,
 * `crates/compile/src/alt.rs` `pools` / `solo_holds`; ADR 0003 amendment S-674 §9 and §14):
 *   - groups by id ascending; `units` = the pool (the orders of heard-eligible members: the track not muted and its bus
 *     not muted), ascending; `members` = every member `{trackId, order, eligible}` in the scene's track order;
 *   - `current` = the pointer when it is in the pool, else the pool's first; null for a pool of one or none;
 *   - `held` (null when `current` is null) = deck A's static hold when the scene is deck A's and the schedule holds
 *     (`solo` when a track is soloed itself or through its bus, else `loopRange`), else `pin` when pinned, else null;
 *   - S-726 (l2-package 6a8b044d, `sas_compile::alt::bakes`): `bakeOrder` / `bakeExcluded`, v1's bake rule: a group of 2+
 *     members, sorted by (order, track id); the bake order is the first member not muted (the TRACK mute only), else
 *     the lowest; every member outside that unit is excluded, and a muted member inside it unless all are muted; a
 *     group of one member has `bakeOrder: null`, `bakeExcluded: []`;
 *   - errors: SCENE_NOT_FOUND (an unknown scene), INTERNAL_ERROR (no playback; `groupId is required`), INVALID_PARAMS
 *     (`pinned` not a boolean), ALT_GROUP_NOT_FOUND (no such group in the scene).
 * The scene is read from the fake core's own model (`sceneOf`), so a group the app wrote is the group the core holds.
 */

import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import type { CoreAltGroupState, CoreAltGroupsState, CoreAltSetPinnedReply } from '../../../../audio-engine/engine-mixins/scene-project-midi';
import type { CoreScene } from '../../core-document';
import type { CoreAltRotationEngine } from '../../core-alt-rotation';

export interface FakeAltCall {
  method: 'altGroups.getState' | 'altGroups.setPinned';
  params: Record<string, unknown>;
}

function fail<T>(errorCode: string, error: string): BridgeResult<T> {
  return { ok: false, error, errorCode } as BridgeResult<T>;
}

export class FakeCoreAltRotation implements CoreAltRotationEngine {
  readonly calls: FakeAltCall[] = [];
  /** `(scene|group)` → the pointer's order (control's `pointers`). */
  private readonly pointers = new Map<string, number>();
  private readonly pins = new Set<string>();
  /** Deck A's active scene (null: none). */
  deckAScene: string | null = null;
  /** Deck A's schedule holds by a loop window (the solo hold is read from the scene). */
  loopWindow = false;
  /** False: the core runs without playback (`c.play` is None). */
  playing = true;

  constructor(private readonly sceneOf: (id: string) => CoreScene | null) {}

  /** Move a group's pointer (a wrap of the core's rotor, as read back by control). */
  setPointer(sceneId: string, groupId: string, order: number): void {
    this.pointers.set(`${sceneId}|${groupId}`, order);
  }

  private pools(scene: CoreScene): Array<{ groupId: string; pool: number[]; members: CoreAltGroupState['members'] }> {
    const out: Array<{ groupId: string; pool: number[]; members: CoreAltGroupState['members'] }> = [];
    for (const t of scene.tracks) {
      if (typeof t.altGroupId !== 'string' || typeof t.altOrder !== 'number') continue;
      const busMuted = t.busId !== null && scene.buses.some((b) => b.id === t.busId && b.muted);
      const eligible = !t.muted && !busMuted;
      let e = out.find((p) => p.groupId === t.altGroupId);
      if (!e) {
        e = { groupId: t.altGroupId, pool: [], members: [] };
        out.push(e);
      }
      e.members.push({ trackId: t.id, order: t.altOrder, eligible });
      if (eligible && !e.pool.includes(t.altOrder)) e.pool.push(t.altOrder);
    }
    for (const p of out) p.pool.sort((a, b) => a - b);
    return out.sort((a, b) => (a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0));
  }

  /** S-726's bake of one group (v1's `computeRenderExclusions`). */
  private bake(scene: CoreScene, groupId: string): { bakeOrder: number | null; bakeExcluded: string[] } {
    const members = scene.tracks
      .filter((t) => t.altGroupId === groupId && typeof t.altOrder === 'number')
      .map((t) => ({ id: t.id, order: t.altOrder as number, muted: t.muted }))
      .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (members.length < 2) return { bakeOrder: null, bakeExcluded: [] };
    const allMuted = members.every((m) => m.muted);
    const bakeOrder = (members.find((m) => !m.muted) ?? members[0]).order;
    return { bakeOrder, bakeExcluded: members.filter((m) => !(m.order === bakeOrder && (allMuted || !m.muted))).map((m) => m.id) };
  }

  private soloHolds(scene: CoreScene): boolean {
    return scene.tracks.some((t) => t.soloed || (t.busId !== null && scene.buses.some((b) => b.id === t.busId && b.soloed)));
  }

  private sceneParam(p: Record<string, unknown>): CoreScene | BridgeResult<never> {
    const id = typeof p.sceneId === 'string' ? p.sceneId : '';
    const sid = id === '' ? this.deckAScene : id;
    const scene = sid ? this.sceneOf(sid) : null;
    if (!scene) return fail('SCENE_NOT_FOUND', id === '' ? 'No scene is active on deck A' : `No scene '${id}'`);
    return scene;
  }

  async altGroupsGetState(sceneId: string): Promise<BridgeResult<CoreAltGroupsState>> {
    const params = { sceneId };
    this.calls.push({ method: 'altGroups.getState', params });
    const scene = this.sceneParam(params);
    if ('ok' in scene) return scene;
    if (!this.playing) return fail('INTERNAL_ERROR', 'playback is not running');
    const deckA = this.deckAScene === scene.id;
    const heldStatic = deckA && (this.loopWindow || this.soloHolds(scene)) ? (this.soloHolds(scene) ? 'solo' : 'loopRange') : null;
    const groups = this.pools(scene).map((g): CoreAltGroupState => {
      const key = `${scene.id}|${g.groupId}`;
      const pinned = this.pins.has(key);
      const ptr = this.pointers.get(key);
      const current = g.pool.length >= 2 ? (ptr !== undefined && g.pool.includes(ptr) ? ptr : g.pool[0]) : null;
      const held = current === null ? null : heldStatic ?? (pinned ? 'pin' : null);
      return { groupId: g.groupId, units: g.pool, current, pinned, held, members: g.members, ...this.bake(scene, g.groupId) };
    });
    return { ok: true, data: { sceneId: scene.id, groups } };
  }

  async altGroupsSetPinned(sceneId: string, groupId: string, pinned: boolean): Promise<BridgeResult<CoreAltSetPinnedReply>> {
    const params: Record<string, unknown> = { sceneId, groupId, pinned };
    this.calls.push({ method: 'altGroups.setPinned', params });
    const scene = this.sceneParam(params);
    if ('ok' in scene) return scene;
    if (!this.playing) return fail('INTERNAL_ERROR', 'playback is not running');
    if (typeof groupId !== 'string' || groupId === '') return fail('INTERNAL_ERROR', 'groupId is required');
    if (typeof params.pinned !== 'boolean') return fail('INVALID_PARAMS', 'pinned is required (a boolean)');
    if (!this.pools(scene).some((g) => g.groupId === groupId)) return fail('ALT_GROUP_NOT_FOUND', `No alt group '${groupId}' in scene ${scene.id}`);
    const key = `${scene.id}|${groupId}`;
    if (pinned) this.pins.add(key);
    else this.pins.delete(key);
    return { ok: true, data: { success: true, sceneId: scene.id, groupId, pinned } };
  }
}
