/**
 * FakeChainEngine: an in-memory engine that models plugin CHAINS with real
 * per-instance state, for the S-023 freeze-snapshot and FX-blob tests.
 *
 * It models the behaviors that decide whether a state survives:
 *   - itemIDs are re-minted on every reload (like the legacy engine's reopen);
 *   - external plugins keep an opaque raw state blob, built-ins a ValueTree XML;
 *   - apply modes: 'sync' (in-process), 'async' (bridged: the first reads
 *     after an apply still serve the pre-apply snapshot), 'ignore' (the plugin
 *     silently refuses the state, i.e. the reset-to-default failure);
 *   - serializers: 'deterministic' or 'noisy' (every read differs, like
 *     Serum's re-serialization noise);
 *   - freeze plumbing (stem clips, the sound-chain toggle), mix, panel buses.
 *
 * Every method returns a BridgeResult-shaped `{ ok, data?, error? }`.
 */

import type { PanelBusInfo, PluginInfo, TrackInfo } from '../../audio-engine/bridge-interface';

export type FakeApplyMode = 'sync' | 'async' | 'ignore';

export interface FakePlugin {
  itemId: string;
  name: string;
  type: 'vst3' | 'internal';
  identifier?: string;
  enabled: boolean;
  hasState: boolean;
  /** Canonical state (raw blob for external plugins, ValueTree XML for built-ins). */
  state: string;
  defaultState: string;
  applyMode: FakeApplyMode;
  noisy: boolean;
  /** async apply: reads left that still serve the pre-apply state. */
  staleReadsLeft: number;
  staleState?: string;
  /** Last blob a read returned: what the sandbox child's cached snapshot serves. */
  lastRead?: string;
  /** Test hook: state reads fail (engine error). */
  failReads?: boolean;
  /**
   * S-122: the legacy engine's Dry/Wet around it (external only). Undefined = this
   * fake engine reports none (an engine before S-109): nothing about host is
   * returned, so every pre-S-122 test sees exactly what it did.
   */
  host?: { dry: number; wet: number };
  /** S-123: which of them carry automation (a set leaves those alone: automation wins). */
  hostAutomated?: { dry?: boolean; wet?: boolean };
  /** Test hook: host-only sets are acknowledged but never land. */
  hostIgnore?: boolean;
}

export interface FakeTrack {
  chain: FakePlugin[];
  info: { volume: number; pan: number; muted: boolean; solo: boolean };
  clips: Array<{ path: string; gainDb: number }>;
}

interface Result<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

const ok = <T>(data?: T): Result<T> => ({ ok: true, data });
const fail = <T>(error: string): Result<T> => ({ ok: false, error });

export interface FakePluginSpec {
  name: string;
  type?: 'vst3' | 'internal';
  identifier?: string;
  enabled?: boolean;
  hasState?: boolean;
  state?: string;
  defaultState?: string;
  applyMode?: FakeApplyMode;
  noisy?: boolean;
  /** S-122: see FakePlugin.host / hostAutomated / hostIgnore. */
  host?: { dry: number; wet: number };
  hostAutomated?: { dry?: boolean; wet?: boolean };
  hostIgnore?: boolean;
}

export class FakeChainEngine {
  readonly tracks = new Map<string, FakeTrack>();
  /** engineSceneId → buses. */
  readonly buses = new Map<string, PanelBusInfo[]>();
  /** engineSceneId → scene UUID (name), for getSceneList. */
  readonly scenes = new Map<string, string>();
  /** identifier → how a freshly loaded instance looks. */
  readonly catalog = new Map<string, FakePluginSpec>();
  readonly calls: Array<{ method: string; args: unknown[] }> = [];
  /** How many reads an async apply keeps serving the pre-apply state. */
  asyncStaleReads = 2;
  /** S-238: the file the engine holds (`project.info`) — null simulates a launch's interim, file-less Edit. */
  projectFilePath: string | null = '/fake/projects/project.sasproj';
  private nextItem = 5000;
  private noiseCounter = 0;

  // ---- setup / simulation helpers ----------------------------------------

  makePlugin(spec: FakePluginSpec): FakePlugin {
    const type = spec.type ?? 'vst3';
    const defaultState = spec.defaultState ?? `${spec.name}:DEFAULT`;
    return {
      itemId: String(this.nextItem++),
      name: spec.name,
      type,
      ...(spec.identifier ? { identifier: spec.identifier } : {}),
      enabled: spec.enabled ?? true,
      hasState: spec.hasState ?? true,
      state: spec.state ?? defaultState,
      defaultState,
      applyMode: spec.applyMode ?? 'sync',
      noisy: spec.noisy ?? false,
      staleReadsLeft: 0,
      ...(spec.host ? { host: { ...spec.host } } : {}),
      ...(spec.hostAutomated ? { hostAutomated: { ...spec.hostAutomated } } : {}),
      ...(spec.hostIgnore ? { hostIgnore: true } : {}),
    };
  }

  addTrack(engineTrackId: string, chain: FakePluginSpec[], info?: Partial<FakeTrack['info']>): FakeTrack {
    const track: FakeTrack = {
      chain: chain.map((s: FakePluginSpec) => this.makePlugin(s)),
      info: { volume: 0.75, pan: 0, muted: false, solo: false, ...(info ?? {}) },
      clips: [],
    };
    this.tracks.set(engineTrackId, track);
    return track;
  }

  track(engineTrackId: string): FakeTrack {
    const t = this.tracks.get(engineTrackId);
    if (!t) throw new Error(`fake engine: no track ${engineTrackId}`);
    return t;
  }

  plugin(engineTrackId: string, name: string): FakePlugin {
    const p = this.track(engineTrackId).chain.find((x: FakePlugin) => x.name === name);
    if (!p) throw new Error(`fake engine: no plugin ${name} on ${engineTrackId}`);
    return p;
  }

  /** A project reopen: the track moves to a new engine id, and every itemID is re-minted. */
  reopenTrack(oldId: string, newId: string, opts: { resetStates?: boolean } = {}): void {
    const t = this.track(oldId);
    this.tracks.delete(oldId);
    for (const p of t.chain) {
      p.itemId = String(this.nextItem++);
      if (opts.resetStates) p.state = p.defaultState;
      p.staleReadsLeft = 0;
    }
    this.tracks.set(newId, t);
    for (const buses of this.buses.values()) {
      for (const b of buses) b.trackIds = b.trackIds.map((id: string) => (id === oldId ? newId : id));
    }
  }

  /** A full reload that rebuilds the track bare: only the named plugins survive, at defaults. */
  rebuildTrackBare(oldId: string, newId: string, keep: string[]): void {
    const t = this.track(oldId);
    this.tracks.delete(oldId);
    t.chain = t.chain
      .filter((p: FakePlugin) => keep.includes(p.name))
      .map((p: FakePlugin) => ({ ...p, itemId: String(this.nextItem++), state: p.defaultState, staleReadsLeft: 0 }));
    t.clips = [...t.clips];
    this.tracks.set(newId, t);
    for (const buses of this.buses.values()) {
      for (const b of buses) b.trackIds = b.trackIds.filter((id: string) => id !== oldId);
    }
  }

  private log(method: string, args: unknown[]): void {
    this.calls.push({ method, args });
  }

  callsOf(method: string): unknown[][] {
    return this.calls.filter((c) => c.method === method).map((c) => c.args);
  }

  private at(trackId: string, index: number): FakePlugin | undefined {
    return this.tracks.get(trackId)?.chain[index];
  }

  private read(p: FakePlugin): string {
    if (p.staleReadsLeft > 0 && p.staleState !== undefined) {
      p.staleReadsLeft -= 1;
      return p.staleState;
    }
    const out = p.noisy ? `${p.state}|noise${this.noiseCounter++}` : p.state;
    p.lastRead = out;
    return out;
  }

  private write(p: FakePlugin, state: string): void {
    const canonical = state.replace(/\|noise\d+$/, '');
    if (p.applyMode === 'ignore') return;
    if (p.applyMode === 'async') {
      // The child's cached snapshot is exactly the last blob it served.
      p.staleState = p.lastRead ?? p.state;
      p.staleReadsLeft = this.asyncStaleReads;
    }
    p.state = canonical;
  }

  // ---- engine surface ------------------------------------------------------

  async projectGetInfo(): Promise<Result<{ name: string; filePath: string | null; modified: boolean; bpm: number; sampleRate: number; trackCount: number }>> {
    return { ok: true, data: { name: 'fake', filePath: this.projectFilePath, modified: false, bpm: 120, sampleRate: 48000, trackCount: this.tracks.size } };
  }

  async getPluginList(trackId: string): Promise<Result<PluginInfo[]>> {
    this.log('getPluginList', [trackId]);
    const t = this.tracks.get(trackId);
    if (!t) return fail('track not found');
    return ok(
      t.chain.map((p: FakePlugin, index: number) => ({
        index,
        name: p.name,
        type: p.type,
        pluginId: p.itemId,
        ...(p.identifier ? { identifier: p.identifier } : {}),
        enabled: p.enabled,
        hasState: p.hasState,
      }))
    );
  }

  async getRawPluginState(
    trackId: string,
    index: number
  ): Promise<Result<{ state: string; host?: { dry: number; wet: number; automated?: { dry: boolean; wet: boolean } } }>> {
    this.log('getRawPluginState', [trackId, index]);
    const p = this.at(trackId, index);
    if (!p || p.type === 'internal' || p.failReads) return fail('no raw state');
    const state = this.read(p);
    if (!p.host) return ok({ state });
    const automated = p.hostAutomated ? { automated: { dry: p.hostAutomated.dry === true, wet: p.hostAutomated.wet === true } } : {};
    // The legacy engine stores float32: 0.3 reads back 0.30000001192092896.
    return ok({ state, host: { dry: Math.fround(p.host.dry), wet: Math.fround(p.host.wet), ...automated } });
  }

  async setRawPluginState(
    trackId: string,
    index: number,
    state: string | null,
    host?: { dry?: number; wet?: number } | null
  ): Promise<Result<{ success: boolean }>> {
    this.log('setRawPluginState', host ? [trackId, index, state, host] : [trackId, index, state]);
    const p = this.at(trackId, index);
    if (!p || p.type === 'internal') return fail('not external');
    if (state !== null) this.write(p, state);
    if (host && !p.hostIgnore) {
      const now = p.host ?? { dry: 0, wet: 1 };
      p.host = {
        // Automation wins over a set value (engine S-109 note).
        dry: host.dry !== undefined && !p.hostAutomated?.dry ? host.dry : now.dry,
        wet: host.wet !== undefined && !p.hostAutomated?.wet ? host.wet : now.wet,
      };
    }
    return ok({ success: true });
  }

  async getPluginState(trackId: string, index: number): Promise<Result<string>> {
    this.log('getPluginState', [trackId, index]);
    const p = this.at(trackId, index);
    if (!p || p.failReads) return fail('no state');
    return ok(this.read(p));
  }

  async setPluginState(trackId: string, index: number, state: string): Promise<Result<void>> {
    this.log('setPluginState', [trackId, index, state]);
    const p = this.at(trackId, index);
    if (!p) return fail('no plugin');
    this.write(p, state);
    return ok();
  }

  async loadPlugin(trackId: string, identifier: string, index?: number): Promise<Result<number>> {
    this.log('loadPlugin', [trackId, identifier, index]);
    const t = this.tracks.get(trackId);
    const spec = this.catalog.get(identifier);
    if (!t || !spec) return fail('plugin not found');
    const p = this.makePlugin({ ...spec, identifier, enabled: true, state: undefined });
    const at = index === undefined ? t.chain.length : Math.min(index, t.chain.length);
    t.chain.splice(at, 0, p);
    return ok(at);
  }

  async movePlugin(trackId: string, fromIndex: number, toIndex: number): Promise<Result<void>> {
    this.log('movePlugin', [trackId, fromIndex, toIndex]);
    const t = this.tracks.get(trackId);
    if (!t) return fail('no track');
    const [p] = t.chain.splice(fromIndex, 1);
    t.chain.splice(toIndex, 0, p);
    return ok();
  }

  async setPluginEnabled(trackId: string, index: number, enabled: boolean): Promise<Result<void>> {
    this.log('setPluginEnabled', [trackId, index, enabled]);
    const p = this.at(trackId, index);
    if (!p) return fail('no plugin');
    p.enabled = enabled;
    return ok();
  }

  async setTrackSoundChainEnabled(trackId: string, enabled: boolean): Promise<Result<{ toggled: number }>> {
    this.log('setTrackSoundChainEnabled', [trackId, enabled]);
    const t = this.tracks.get(trackId);
    if (!t) return fail('no track');
    let toggled = 0;
    for (const p of t.chain) {
      if (p.type === 'internal' && /Volume|Level/.test(p.name)) continue;
      p.enabled = enabled;
      toggled += 1;
    }
    return ok({ toggled });
  }

  async clearAudioClips(trackId: string): Promise<Result<number>> {
    this.log('clearAudioClips', [trackId]);
    const t = this.tracks.get(trackId);
    if (!t) return fail('no track');
    const n = t.clips.length;
    t.clips = [];
    return ok(n);
  }

  async addAudioClip(trackId: string, filePath: string, _start?: number, gainDb?: number): Promise<Result<string>> {
    this.log('addAudioClip', [trackId, filePath, gainDb]);
    const t = this.tracks.get(trackId);
    if (!t) return fail('no track');
    t.clips.push({ path: filePath, gainDb: gainDb ?? 0 });
    return ok('clip');
  }

  async getTrackInfo(trackId: string): Promise<Result<TrackInfo>> {
    this.log('getTrackInfo', [trackId]);
    const t = this.tracks.get(trackId);
    if (!t) return fail('no track');
    return ok({ id: trackId, index: 0, name: trackId, ...t.info });
  }

  async setTrackVolume(trackId: string, volumeDb: number): Promise<Result<void>> {
    this.log('setTrackVolume', [trackId, volumeDb]);
    const t = this.tracks.get(trackId);
    if (!t) return fail('no track');
    // The legacy engine decibelsToVolumeFaderPosition (volScaleFactor 20).
    t.info.volume = volumeDb > -100 ? Math.exp((volumeDb - 6) / 20) : 0;
    return ok();
  }

  async setTrackPan(trackId: string, pan: number): Promise<Result<void>> {
    this.log('setTrackPan', [trackId, pan]);
    const t = this.tracks.get(trackId);
    if (!t) return fail('no track');
    t.info.pan = pan;
    return ok();
  }

  async listPanelBuses(sceneId: string): Promise<Result<PanelBusInfo[]>> {
    this.log('listPanelBuses', [sceneId]);
    return ok((this.buses.get(sceneId) ?? []).map((b: PanelBusInfo) => ({ ...b, trackIds: [...b.trackIds] })));
  }

  async routePanelBusTrack(panelBusId: string, trackId: string): Promise<Result<void>> {
    this.log('routePanelBusTrack', [panelBusId, trackId]);
    for (const buses of this.buses.values()) {
      const bus = buses.find((b: PanelBusInfo) => b.panelBusId === panelBusId);
      if (bus) {
        if (!bus.trackIds.includes(trackId)) bus.trackIds.push(trackId);
        return ok();
      }
    }
    return fail('bus not found');
  }

  async getSceneList(): Promise<Result<Array<{ id: string; name: string }>>> {
    return ok([...this.scenes.entries()].map(([id, name]: [string, string]) => ({ id, name })));
  }

  async getTrackMidiNotes(): Promise<Result<{ clips: Array<{ notes: unknown[] }> }>> {
    return ok({ clips: [{ notes: [{ pitch: 60 }] }] });
  }

  async getEngineSampleRate(): Promise<Result<{ sampleRate: number }>> {
    return ok({ sampleRate: 48000 });
  }

  /** Render stand-in. The test supplies the writer (it owns the sandbox dir). */
  renderWriter: ((n: number) => string) | null = null;
  private renders = 0;
  async sceneRenderOnly(): Promise<Result<{ success: boolean; outputPath: string; peakDb: number }>> {
    this.renders += 1;
    if (!this.renderWriter) return fail('no render writer');
    return ok({ success: true, outputPath: this.renderWriter(this.renders), peakDb: -6 }); // the engine always measures the peak (S-468 R8)
  }
}
