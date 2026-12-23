// The mixing stage between a track's voices and the master: one bus per panel, and the track and bus meters.
//
// The rules are the Core's (sas-engine-core crates/compile, Scope::Live), so both hosts sound and read alike:
// - A track is heard when it and its bus are unmuted and, if any track of the scene is soloed (itself or through its
//   bus), it or its bus is soloed.
// - The bus fader ramps like a track's. A track meters after its fader and before its mute; a bus after its fader.
import { rampGain } from './browserCoreFader';
import { dbToLinear } from '../../shared/utils/db-linear';
import type { TrackTurns } from './browserAltRotor';
import { BrowserFxInsert, type TrackSound } from './browserFxInsert';
import { panelFxLatency, toPanelFxChain, type PanelFx } from './browserPanelFx';

export interface BrowserPanelBus {
  volumeDb: number;
  muted: boolean;
  soloed: boolean;
  /** The panel's effects, before its fader. Absent when it has none. */
  fx?: PanelFx[];
}

export const NEUTRAL_BUS: Readonly<BrowserPanelBus> = { volumeDb: 0, muted: false, soloed: false };
export const BUS_MIN_DB = -60;
export const BUS_MAX_DB = 6;
/** "No signal" on every strip meter. */
export const METER_FLOOR_DB = -120;
// 43 ms at 48 kHz: longer than the track meters' 33 ms between reads, so no peak falls between two of them.
const TRACK_WINDOW = 2048;
// The bus strips read every 66 ms or more.
const BUS_WINDOW = 4096;
/** An alternative fades over the last 3 ms before its turn, so the first note of the loop is whole. */
const TURN_SECONDS = 0.003;

/** Stored or incoming bus values, made safe. Anything that is no bus reads as a neutral one. */
export function toPanelBus(raw: unknown): BrowserPanelBus {
  const o = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const db = typeof o.volumeDb === 'number' && Number.isFinite(o.volumeDb) ? o.volumeDb : 0;
  const fx = toPanelFxChain(o.fx);
  return {
    volumeDb: Math.min(BUS_MAX_DB, Math.max(BUS_MIN_DB, db)), muted: o.muted === true, soloed: o.soloed === true,
    ...(fx.length > 0 ? { fx } : {}),
  };
}

/** A scene's stored level: its own fader over all its panels, with the same range as a bus. 0 dB when unset. */
export const toSceneLevelDb = (raw: unknown): number => toPanelBus({ volumeDb: raw }).volumeDb;

export type MixInput = { pluginId?: string; ownMuted: boolean; ownSolo: boolean };

/** Whether the scene hears a track, as the engine's own solo and mute flags: the bus's are added to the track's. */
export function withBus(track: MixInput, bus: BrowserPanelBus | undefined): { muted: boolean; solo: boolean } {
  return { muted: track.ownMuted || bus?.muted === true, solo: track.ownSolo || bus?.soloed === true };
}

/** A panel's bus: its effects, then its fader. */
type Bus = { insert: BrowserFxInsert; fader: GainNode };

type Meter = { source: AudioNode; split: ChannelSplitterNode; left: AnalyserNode; right: AnalyserNode };
export type StereoDb = { leftDb: number; rightDb: number; clipped: boolean };
export type Peak = { left: number; right: number };

const toDb = (peak: number): number => (peak > 0 ? Math.max(METER_FLOOR_DB, 20 * Math.log10(peak)) : METER_FLOOR_DB);

export class BrowserMixer {
  private ctx: AudioContext | null = null;
  /** The playing scene's fader: every panel bus goes through it. The click and previews do not. */
  private scene: GainNode | null = null;
  private sceneDb = 0;
  private master: AudioNode | null = null;
  private buses = new Map<string, Bus>();
  private states = new Map<string, BrowserPanelBus>();
  private inserts = new Map<string, { id: string; insert: BrowserFxInsert }>();
  private trackFx = new Map<string, { pluginId?: string; fx: PanelFx[] }>();
  private inputs = new Map<string, { node: GainNode; bus: string; gate?: GainNode }>();
  private silent = new Set<string>();
  private turns = new Map<string, TrackTurns>();
  private meters = new Map<string, Meter>();
  private samples = new Float32Array(new ArrayBuffer(BUS_WINDOW * 4));

  /** A new audio context or master starts an empty graph. */
  attach(ctx: AudioContext, out: AudioNode): void {
    if (this.ctx === ctx && this.master === out) return;
    this.dispose();
    this.ctx = ctx;
    this.master = out;
    this.scene = ctx.createGain();
    this.scene.gain.value = dbToLinear(this.sceneDb);
    this.scene.connect(out);
  }

  dispose(): void {
    for (const key of [...this.meters.keys()]) this.dropMeter(key);
    for (const { node, gate } of this.inputs.values()) { node.disconnect(); gate?.disconnect(); }
    for (const { insert, fader } of this.buses.values()) { insert.close(); fader.disconnect(); }
    for (const { insert } of this.inserts.values()) insert.close();
    this.inserts.clear();
    this.inputs.clear();
    this.buses.clear();
    this.scene?.disconnect();
    this.ctx = this.scene = this.master = null;
  }

  busState(pluginId: string | undefined): BrowserPanelBus | undefined {
    return pluginId === undefined ? undefined : this.states.get(pluginId);
  }

  /** The active scene's buses. A panel that is not named has a neutral one. */
  setBuses(states: Record<string, unknown> | undefined): void {
    this.states = new Map(Object.entries(states ?? {}).map(([id, raw]) => [id, toPanelBus(raw)]));
    // Level only. A muted bus is silent because none of its tracks is heard, as in the Core.
    if (this.ctx) for (const [id, bus] of this.buses) rampGain(this.ctx, bus.fader.gain, this.busGain(id));
    this.applyFx();
  }

  setSceneLevel(raw: unknown): void {
    this.sceneDb = toSceneLevelDb(raw);
    if (this.ctx && this.scene) rampGain(this.ctx, this.scene.gain, dbToLinear(this.sceneDb));
  }

  /** The effects of the scene's tracks, and the panel each is in. */
  setTrackFx(tracks: ReadonlyMap<string, { pluginId?: string; fx: PanelFx[] }>): void {
    this.trackFx = new Map(tracks);
    this.applyFx();
  }

  /** The effects between a track's source and its fader. Each `source` has its own. */
  trackInsert(id: string, source: TrackSound): BrowserFxInsert | null {
    if (!this.ctx) return null;
    const key = JSON.stringify([source, id]);
    const held = this.inserts.get(key);
    if (held) return held.insert;
    const insert = new BrowserFxInsert(this.ctx);
    this.inserts.set(key, { id, insert });
    this.applyFx();
    return insert;
  }

  /**
   * Give every path the effects its state asks for. A compressor delays what passes through it, so the paths beside it
   * wait as long: tracks within their panel, then panels within the scene. All stay together to the sample.
   */
  private applyFx(): void {
    const rate = this.ctx?.sampleRate;
    if (!rate) return;
    const slowest = new Map<string, number>();
    for (const { pluginId = '', fx } of this.trackFx.values()) {
      slowest.set(pluginId, Math.max(slowest.get(pluginId) ?? 0, panelFxLatency(fx, rate)));
    }
    const busFx = (id: string): PanelFx[] => this.states.get(id)?.fx ?? [];
    const upTo = (id: string): number => (slowest.get(id) ?? 0) + panelFxLatency(busFx(id), rate);
    const longest = Math.max(0, ...[...this.buses.keys()].map(upTo));
    for (const { id, insert } of this.inserts.values()) {
      const { pluginId = '', fx = [] } = this.trackFx.get(id) ?? {};
      insert.set(fx, (slowest.get(pluginId) ?? 0) - panelFxLatency(fx, rate));
    }
    for (const [id, bus] of this.buses) bus.insert.set(busFx(id), longest - upTo(id));
  }

  private busGain(id: string): number {
    return dbToLinear((this.states.get(id) ?? NEUTRAL_BUS).volumeDb);
  }

  /** A panel's bus, for a sound that belongs to no turn: a note heard while it is drawn. */
  busInput(pluginId: string | undefined): AudioNode | null {
    if (!this.ctx || !this.scene) return null;
    const busId = pluginId ?? '';
    let bus = this.buses.get(busId);
    if (!bus) {
      bus = { insert: new BrowserFxInsert(this.ctx), fader: this.ctx.createGain() };
      bus.insert.routeTo(bus.fader);
      bus.fader.gain.value = this.busGain(busId);
      bus.fader.connect(this.scene);
      this.buses.set(busId, bus);
      this.applyFx();
    }
    return bus.insert.input;
  }

  /** Where a track's voices connect: one node per track, into its panel's bus. */
  trackInput(id: string, pluginId: string | undefined): AudioNode | null {
    if (!this.ctx || !this.scene) return null;
    const busId = pluginId ?? '';
    const existing = this.inputs.get(id);
    if (existing?.bus === busId) return existing.node;
    if (existing) { existing.node.disconnect(); existing.gate?.disconnect(); }
    const bus = this.busInput(busId);
    if (!bus) return null;
    const node = this.ctx.createGain();
    // Two channels always, so a mono voice reads on both sides of the meter.
    node.channelCount = 2;
    node.channelCountMode = 'explicit';
    node.gain.value = this.silent.has(id) ? 0 : 1;
    node.connect(bus);
    this.inputs.set(id, { node, bus: busId });
    if (this.turns.has(id)) this.applyTurns(id);
    return node;
  }

  /** Open or close a track now and at each later time on the audio clock: whose turn it is among alternatives. */
  setTurns(id: string, turns: TrackTurns): void {
    const same = (a: TrackTurns, b: TrackTurns): boolean => a.open === b.open && a.later.length === b.later.length
      && a.later.every((t, i) => t.open === b.later[i].open && Math.abs(t.at - b.later[i].at) < 0.0005);
    const held = this.turns.get(id) ?? { open: true, later: [] };
    if (same(held, turns)) return;
    this.turns.set(id, turns);
    this.applyTurns(id);
  }

  private applyTurns(id: string): void {
    const input = this.inputs.get(id);
    const turns = this.turns.get(id);
    const bus = input && this.buses.get(input.bus)?.insert.input;
    if (!this.ctx || !input || !turns || !bus) return;
    const now = this.ctx.currentTime;
    if (input.gate) {
      const gain = input.gate.gain;
      const from = gain.value;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(from, now);
      gain.linearRampToValueAtTime(turns.open ? 1 : 0, now + TURN_SECONDS);
    } else {
      // A track in no group has no gate node.
      input.gate = this.ctx.createGain();
      input.gate.gain.setValueAtTime(turns.open ? 1 : 0, now);
      input.node.disconnect(bus);
      input.node.connect(input.gate);
      input.gate.connect(bus);
    }
    let open = turns.open;
    for (const turn of turns.later) {
      input.gate.gain.setValueAtTime(open ? 1 : 0, Math.max(now + TURN_SECONDS, turn.at - TURN_SECONDS));
      input.gate.gain.linearRampToValueAtTime(turn.open ? 1 : 0, Math.max(now + 2 * TURN_SECONDS, turn.at));
      open = turn.open;
    }
  }

  /** A mute or a solo is heard at once: notes already sounding are cut too. */
  setHeard(id: string, heard: boolean): void {
    if (this.silent.has(id) === !heard) return;
    if (heard) this.silent.delete(id);
    else this.silent.add(id);
    const input = this.inputs.get(id);
    if (this.ctx && input) rampGain(this.ctx, input.node.gain, heard ? 1 : 0);
  }

  /** Forget the tracks that are gone. */
  prune(ids: { has(id: string): boolean }): void {
    for (const id of this.silent) if (!ids.has(id)) this.silent.delete(id);
    for (const id of this.turns.keys()) if (!ids.has(id)) this.turns.delete(id);
    for (const [key, { id, insert }] of this.inserts) {
      if (ids.has(id)) continue;
      insert.close();
      this.inserts.delete(key);
    }
    for (const [id, { node, gate }] of this.inputs) {
      if (ids.has(id)) continue;
      node.disconnect();
      gate?.disconnect();
      this.inputs.delete(id);
      this.dropMeter(`track:${id}`);
    }
  }

  private dropMeter(key: string): void {
    const meter = this.meters.get(key);
    if (!meter) return;
    this.meters.delete(key);
    try {
      meter.source.disconnect(meter.split);
    } catch {
      // The voice was closed and took its connections with it.
    }
    for (const node of [meter.split, meter.left, meter.right]) node.disconnect();
  }

  /** The peak of the last window at `source`. A meter exists only while something reads it. */
  private peak(key: string, source: AudioNode, window: number): Peak {
    if (!this.ctx) return { left: 0, right: 0 };
    let meter = this.meters.get(key);
    if (meter && meter.source !== source) {
      this.dropMeter(key);
      meter = undefined;
    }
    if (!meter) {
      const split = this.ctx.createChannelSplitter(2);
      const left = this.ctx.createAnalyser();
      const right = this.ctx.createAnalyser();
      left.fftSize = right.fftSize = window;
      source.connect(split);
      split.connect(left, 0);
      split.connect(right, 1);
      meter = { source, split, left, right };
      this.meters.set(key, meter);
    }
    const read = (analyser: AnalyserNode): number => {
      const samples = this.samples.subarray(0, window);
      analyser.getFloatTimeDomainData(samples);
      let peak = 0;
      for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
      return peak;
    };
    return { left: read(meter.left), right: read(meter.right) };
  }

  /** `tap` is the track's own post-fader, pre-mute point where its voice has one. */
  trackLevel(id: string, tap?: AudioNode): { trackId: string; peakDb: number; clipped: boolean } {
    const source = tap ?? this.inputs.get(id)?.node;
    if (!source) return { trackId: id, peakDb: METER_FLOOR_DB, clipped: false };
    const { left, right } = this.peak(`track:${id}`, source, TRACK_WINDOW);
    const peak = Math.max(left, right);
    return { trackId: id, peakDb: toDb(peak), clipped: peak > 1 };
  }

  busLevels(pluginId: string): StereoDb {
    const bus = this.buses.get(pluginId)?.fader;
    return this.stereoLevel(`bus:${pluginId}`, bus);
  }

  sceneLevel(): StereoDb {
    return this.stereoLevel('scene', this.scene);
  }

  private stereoLevel(key: string, source: AudioNode | null | undefined): StereoDb {
    if (!source) return { leftDb: METER_FLOOR_DB, rightDb: METER_FLOOR_DB, clipped: false };
    const { left, right } = this.peak(key, source, BUS_WINDOW);
    return { leftDb: toDb(left), rightDb: toDb(right), clipped: left > 1 || right > 1 };
  }
}
