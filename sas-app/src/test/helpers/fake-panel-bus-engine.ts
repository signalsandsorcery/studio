/**
 * FakePanelBusEngine: an in-memory engine that models the folder HIERARCHY a
 * panel bus lives in, for the S-027 loops-bus tests.
 *
 * It models what decides whether a loop stays bussed and dialled:
 *   - scene folders named by the scene UUID, AudioTracks with a DIRECT parent
 *     (a scene folder, or a bus folder nested under one), `sasTrackId` stamps;
 *   - panel-bus folders marked `sasPanelBusId`, with their own FX chain whose
 *     external plugins keep an opaque state blob, plus V&P + meter furniture;
 *   - `addTrackToScene` MOVES a track to be a direct child of the scene (the
 *     engine's GUARD 4 no-ops only for an existing direct child), so a bussed
 *     track is pulled out of its bus exactly like the real engine;
 *   - `saveAndReopen()` = a `.sasproj` edit-file save + reopen: every itemID
 *     (tracks, scene folders, bus folders, FX instances) is re-minted, while
 *     stamps, markers, membership, FX states and mixer values come back.
 *
 * Every method returns a BridgeResult-shaped `{ ok, data?, error? }`.
 */

import type { PanelBusInfo, PluginInfo, SceneInfo, TrackInfo } from '../../audio-engine/bridge-interface';

interface Result<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

const ok = <T>(data?: T): Result<T> => ({ ok: true, data });
const fail = <T>(error: string): Result<T> => ({ ok: false, error });

export interface FakeFx {
  itemId: string;
  name: string;
  identifier: string;
  enabled: boolean;
  state: string;
}

export interface FakeBusTrack {
  id: string;
  name: string;
  sasTrackId?: string;
  /** DIRECT parent folder id (a scene folder or a bus folder); null = root. */
  parentId: string | null;
  fx: FakeFx[];
  clips: string[];
  volumeDb: number;
  pan: number;
}

export interface FakeBus {
  panelBusId: string;
  folderId: string;
  sceneFolderId: string;
  generatorType: string;
  fx: FakeFx[];
  volumeDb: number;
  muted: boolean;
  soloed: boolean;
}

/** Master-section furniture every bus/track chain ends with. */
const FURNITURE: ReadonlyArray<{ name: string }> = [{ name: 'Volume & Pan Plugin' }, { name: 'Level Meter' }];

export class FakePanelBusEngine {
  tracks: FakeBusTrack[] = [];
  /** scene folder id → scene name (the DB scene UUID). */
  scenes = new Map<string, string>();
  buses: FakeBus[] = [];
  calls: Array<{ method: string; args: unknown[] }> = [];
  /** Next N getTrackList calls fail (engine busy mid-load). */
  failTrackList = 0;
  /** Next N routePanelBusTrack calls fail. */
  failRoutes = 0;
  /** identifier → how a freshly loaded FX looks. */
  catalog = new Map<string, { name: string; defaultState: string }>();
  private nextId = 1000;

  // ---- setup / simulation helpers ----------------------------------------

  mint(): string {
    return String(this.nextId++);
  }

  called(method: string): unknown[][] {
    return this.calls.filter((c) => c.method === method).map((c) => c.args);
  }

  clearCalls(): void {
    this.calls = [];
  }

  addScene(name: string): string {
    const id = this.mint();
    this.scenes.set(id, name);
    return id;
  }

  addTrack(spec: { name: string; sasTrackId?: string; parentId: string | null }): string {
    const id = this.mint();
    this.tracks.push({ id, name: spec.name, sasTrackId: spec.sasTrackId, parentId: spec.parentId, fx: [], clips: [], volumeDb: 0, pan: 0 });
    return id;
  }

  track(id: string): FakeBusTrack {
    const t = this.tracks.find((x: FakeBusTrack) => x.id === id);
    if (!t) throw new Error(`fake engine: no track ${id}`);
    return t;
  }

  bus(panelBusId: string): FakeBus | undefined {
    return this.buses.find((b: FakeBus) => b.panelBusId === panelBusId);
  }

  sceneFolderIdByName(name: string): string | undefined {
    for (const [id, n] of this.scenes) if (n === name) return id;
    return undefined;
  }

  /** The user turns a bus FX's knobs in its native editor (engine-side only). */
  dialBusFx(panelBusId: string, fxIndex: number, state: string): void {
    const fx = this.bus(panelBusId)?.fx[fxIndex];
    if (!fx) throw new Error(`fake engine: no FX ${fxIndex} on ${panelBusId}`);
    fx.state = state;
  }

  /** Scene folder that (transitively) holds this track, or null. */
  sceneOf(trackId: string): string | null {
    const t = this.tracks.find((x: FakeBusTrack) => x.id === trackId);
    if (!t || !t.parentId) return null;
    if (this.scenes.has(t.parentId)) return t.parentId;
    const bus = this.buses.find((b: FakeBus) => b.folderId === t.parentId);
    return bus ? bus.sceneFolderId : null;
  }

  /**
   * A `.sasproj` edit-file save + reopen. Every itemID is re-minted; stamps,
   * bus markers, membership (parents), FX states and mixer values survive.
   */
  saveAndReopen(): void {
    const remap = new Map<string, string>();
    const newScenes = new Map<string, string>();
    for (const [id, name] of this.scenes) {
      const fresh = this.mint();
      remap.set(id, fresh);
      newScenes.set(fresh, name);
    }
    this.scenes = newScenes;
    for (const b of this.buses) {
      const fresh = this.mint();
      remap.set(b.folderId, fresh);
      b.folderId = fresh;
      b.sceneFolderId = remap.get(b.sceneFolderId) ?? b.sceneFolderId;
      for (const f of b.fx) f.itemId = this.mint();
    }
    for (const t of this.tracks) {
      t.id = this.mint();
      t.parentId = t.parentId ? remap.get(t.parentId) ?? null : null;
      for (const f of t.fx) f.itemId = this.mint();
    }
    this.clearCalls();
  }

  private log(method: string, args: unknown[]): void {
    this.calls.push({ method, args });
  }

  private resolveSceneFolder(sceneIdOrName: string | undefined): string | undefined {
    if (!sceneIdOrName) return undefined;
    if (this.scenes.has(sceneIdOrName)) return sceneIdOrName;
    return this.sceneFolderIdByName(sceneIdOrName);
  }

  private chainOwner(trackOrFolderId: string): FakeFx[] | undefined {
    const bus = this.buses.find((b: FakeBus) => b.folderId === trackOrFolderId);
    if (bus) return bus.fx;
    return this.tracks.find((t: FakeBusTrack) => t.id === trackOrFolderId)?.fx;
  }

  private fxInfo(fx: FakeFx[]): PluginInfo[] {
    const user: PluginInfo[] = fx.map((f: FakeFx, index: number) => ({
      index,
      name: f.name,
      type: 'vst3',
      pluginId: f.itemId,
      identifier: f.identifier,
      enabled: f.enabled,
      hasState: true,
    }));
    const furniture: PluginInfo[] = FURNITURE.map((p: { name: string }, i: number) => ({
      index: fx.length + i,
      name: p.name,
      type: 'internal',
      pluginId: `furniture-${i}`,
      enabled: true,
      hasState: false,
    }));
    return [...user, ...furniture];
  }

  // ---- engine surface: tracks + scenes -------------------------------------

  async getTrackList(): Promise<Result<TrackInfo[]>> {
    this.log('getTrackList', []);
    if (this.failTrackList > 0) {
      this.failTrackList -= 1;
      return fail('Request timeout: track.list');
    }
    return ok(
      this.tracks.map((t: FakeBusTrack, index: number) => ({
        id: t.id,
        index,
        name: t.name,
        muted: false,
        solo: false,
        volume: 0.75,
        pan: t.pan,
        parentId: t.parentId ?? '',
        sasTrackId: t.sasTrackId ?? '',
      }))
    );
  }

  async getPluginList(trackId: string): Promise<Result<PluginInfo[]>> {
    this.log('getPluginList', [trackId]);
    const t = this.tracks.find((x: FakeBusTrack) => x.id === trackId);
    if (!t) return fail('track not found');
    return ok(this.fxInfo(t.fx));
  }

  async getSceneList(): Promise<Result<SceneInfo[]>> {
    this.log('getSceneList', []);
    return ok(
      [...this.scenes.entries()].map(([id, name]: [string, string]) => ({
        id,
        name,
        muted: false,
        solo: false,
        trackIds: this.tracks.filter((t: FakeBusTrack) => this.sceneOf(t.id) === id).map((t: FakeBusTrack) => t.id),
      }))
    );
  }

  async getSceneInfo(sceneId: string): Promise<Result<SceneInfo>> {
    this.log('getSceneInfo', [sceneId]);
    const name = this.scenes.get(sceneId);
    if (name === undefined) return fail('scene not found');
    return ok({
      id: sceneId,
      name,
      muted: false,
      solo: false,
      trackIds: this.tracks.filter((t: FakeBusTrack) => this.sceneOf(t.id) === sceneId).map((t: FakeBusTrack) => t.id),
    });
  }

  async getOrCreateScene(name: string): Promise<Result<{ sceneId: string; created: boolean }>> {
    this.log('getOrCreateScene', [name]);
    const existing = this.sceneFolderIdByName(name);
    if (existing) return ok({ sceneId: existing, created: false });
    return ok({ sceneId: this.addScene(name), created: true });
  }

  async createTrack(name: string, _index?: number, sceneId?: string, appId?: string): Promise<Result<string>> {
    this.log('createTrack', [name, sceneId, appId]);
    const parent = this.resolveSceneFolder(sceneId) ?? null;
    return ok(this.addTrack({ name, sasTrackId: appId, parentId: parent }));
  }

  async deleteTrack(trackId: string): Promise<Result<boolean>> {
    this.log('deleteTrack', [trackId]);
    this.tracks = this.tracks.filter((t: FakeBusTrack) => t.id !== trackId);
    return ok(true);
  }

  async addAudioClip(trackId: string, filePath: string): Promise<Result<string>> {
    this.log('addAudioClip', [trackId, filePath]);
    const t = this.tracks.find((x: FakeBusTrack) => x.id === trackId);
    if (!t) return fail('track not found');
    t.clips.push(filePath);
    return ok('clip');
  }

  async setTrackVolume(trackId: string, volumeDb: number): Promise<Result<void>> {
    this.log('setTrackVolume', [trackId, volumeDb]);
    const t = this.tracks.find((x: FakeBusTrack) => x.id === trackId);
    if (!t) return fail('track not found');
    t.volumeDb = volumeDb;
    return ok();
  }

  async setTrackPan(trackId: string, pan: number): Promise<Result<void>> {
    this.log('setTrackPan', [trackId, pan]);
    const t = this.tracks.find((x: FakeBusTrack) => x.id === trackId);
    if (!t) return fail('track not found');
    t.pan = pan;
    return ok();
  }

  async setTrackAppId(trackId: string, appId: string): Promise<Result<void>> {
    this.log('setTrackAppId', [trackId, appId]);
    const t = this.tracks.find((x: FakeBusTrack) => x.id === trackId);
    if (t) t.sasTrackId = appId;
    return ok();
  }

  /** Like the engine: MOVES the track to be a direct child of the scene. */
  async addTrackToScene(trackId: string, sceneId: string): Promise<Result<void>> {
    this.log('addTrackToScene', [trackId, sceneId]);
    const t = this.tracks.find((x: FakeBusTrack) => x.id === trackId);
    if (!t || !this.scenes.has(sceneId)) return fail('track or scene not found');
    t.parentId = sceneId;
    return ok();
  }

  /** Like the engine: the track goes back to the root. */
  async removeTrackFromScene(trackId: string): Promise<Result<void>> {
    this.log('removeTrackFromScene', [trackId]);
    const t = this.tracks.find((x: FakeBusTrack) => x.id === trackId);
    if (!t) return fail('track not found');
    t.parentId = null;
    return ok();
  }

  // ---- engine surface: panel buses -----------------------------------------

  async listPanelBuses(sceneId: string): Promise<Result<PanelBusInfo[]>> {
    this.log('listPanelBuses', [sceneId]);
    return ok(
      this.buses
        .filter((b: FakeBus) => b.sceneFolderId === sceneId)
        .map((b: FakeBus) => ({
          panelBusId: b.panelBusId,
          engineFolderId: b.folderId,
          generatorType: b.generatorType,
          trackIds: this.tracks.filter((t: FakeBusTrack) => t.parentId === b.folderId).map((t: FakeBusTrack) => t.id),
        }))
    );
  }

  async createPanelBus(
    sceneId: string,
    generatorType: string,
    panelBusId: string
  ): Promise<Result<{ panelBusId: string; engineFolderId: string }>> {
    this.log('createPanelBus', [sceneId, generatorType, panelBusId]);
    if (!this.scenes.has(sceneId)) return fail(`scene not found: ${sceneId}`);
    const existing = this.bus(panelBusId);
    if (existing) {
      if (existing.sceneFolderId !== sceneId) return fail('PANEL_BUS_WRONG_SCENE');
      return ok({ panelBusId, engineFolderId: existing.folderId });
    }
    const folderId = this.mint();
    this.buses.push({ panelBusId, folderId, sceneFolderId: sceneId, generatorType, fx: [], volumeDb: 0, muted: false, soloed: false });
    return ok({ panelBusId, engineFolderId: folderId });
  }

  async destroyPanelBus(panelBusId: string): Promise<Result<void>> {
    this.log('destroyPanelBus', [panelBusId]);
    const bus = this.bus(panelBusId);
    if (!bus) return fail('PANEL_BUS_NOT_FOUND');
    for (const t of this.tracks) if (t.parentId === bus.folderId) t.parentId = bus.sceneFolderId;
    this.buses = this.buses.filter((b: FakeBus) => b !== bus);
    return ok();
  }

  async routePanelBusTrack(panelBusId: string, trackId: string): Promise<Result<void>> {
    this.log('routePanelBusTrack', [panelBusId, trackId]);
    if (this.failRoutes > 0) {
      this.failRoutes -= 1;
      return fail('route failed (injected)');
    }
    const bus = this.bus(panelBusId);
    const t = this.tracks.find((x: FakeBusTrack) => x.id === trackId);
    if (!bus) return fail('PANEL_BUS_NOT_FOUND');
    if (!t) return fail('track not found');
    t.parentId = bus.folderId;
    return ok();
  }

  async setPanelBusVolume(panelBusId: string, volumeDb: number): Promise<Result<void>> {
    this.log('setPanelBusVolume', [panelBusId, volumeDb]);
    const bus = this.bus(panelBusId);
    if (!bus) return fail('PANEL_BUS_NOT_FOUND');
    bus.volumeDb = volumeDb;
    return ok();
  }

  async setPanelBusMute(panelBusId: string, muted: boolean): Promise<Result<void>> {
    this.log('setPanelBusMute', [panelBusId, muted]);
    const bus = this.bus(panelBusId);
    if (!bus) return fail('PANEL_BUS_NOT_FOUND');
    bus.muted = muted;
    return ok();
  }

  async setPanelBusSolo(panelBusId: string, soloed: boolean): Promise<Result<void>> {
    this.log('setPanelBusSolo', [panelBusId, soloed]);
    const bus = this.bus(panelBusId);
    if (!bus) return fail('PANEL_BUS_NOT_FOUND');
    bus.soloed = soloed;
    return ok();
  }

  async listPanelBusFx(panelBusId: string): Promise<Result<PluginInfo[]>> {
    this.log('listPanelBusFx', [panelBusId]);
    const bus = this.bus(panelBusId);
    if (!bus) return fail('PANEL_BUS_NOT_FOUND');
    return ok(this.fxInfo(bus.fx));
  }

  async loadPanelBusFx(panelBusId: string, identifier: string): Promise<Result<{ index: number }>> {
    this.log('loadPanelBusFx', [panelBusId, identifier]);
    const bus = this.bus(panelBusId);
    const spec = this.catalog.get(identifier);
    if (!bus || !spec) return fail('plugin not found');
    bus.fx.push({ itemId: this.mint(), name: spec.name, identifier, enabled: true, state: spec.defaultState });
    return ok({ index: bus.fx.length - 1 });
  }

  async setPanelBusFxEnabled(panelBusId: string, index: number, enabled: boolean): Promise<Result<void>> {
    this.log('setPanelBusFxEnabled', [panelBusId, index, enabled]);
    const fx = this.bus(panelBusId)?.fx[index];
    if (!fx) return fail('no FX');
    fx.enabled = enabled;
    return ok();
  }

  async getRawPluginState(trackOrFolderId: string, index: number): Promise<Result<{ state: string }>> {
    this.log('getRawPluginState', [trackOrFolderId, index]);
    const fx = this.chainOwner(trackOrFolderId)?.[index];
    if (!fx) return fail('no raw state');
    return ok({ state: fx.state });
  }

  async setRawPluginState(trackOrFolderId: string, index: number, state: string): Promise<Result<{ success: boolean }>> {
    this.log('setRawPluginState', [trackOrFolderId, index, state]);
    const fx = this.chainOwner(trackOrFolderId)?.[index];
    if (!fx) return fail('no plugin');
    fx.state = state;
    return ok({ success: true });
  }

  async setPluginState(trackOrFolderId: string, index: number, state: string): Promise<Result<void>> {
    this.log('setPluginState', [trackOrFolderId, index, state]);
    const fx = this.chainOwner(trackOrFolderId)?.[index];
    if (!fx) return fail('no plugin');
    fx.state = state;
    return ok();
  }

  async getPanelBusLevels(): Promise<Result<{ leftDb: number; rightDb: number; clipped: boolean }>> {
    return ok({ leftDb: -12, rightDb: -12, clipped: false });
  }

  async setPanelBusSidechain(panelBusId: string, config: unknown): Promise<Result<void>> {
    this.log('setPanelBusSidechain', [panelBusId, config]);
    return ok();
  }

  async setPanelBusMotion(panelBusId: string, config: unknown): Promise<Result<void>> {
    this.log('setPanelBusMotion', [panelBusId, config]);
    return ok();
  }

  async transportGetBPM(): Promise<Result<number>> {
    return ok(120);
  }
}
