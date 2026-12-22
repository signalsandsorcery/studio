// The mixing stage between a track's voices and the master: one bus per panel, and the track and bus meters.
//
// The rules are the Core's (sas-engine-core crates/compile, Scope::Live), so both hosts sound and read alike:
// - A track is heard when it and its bus are unmuted and, if any track of the scene is soloed (itself or through its
//   bus), it or its bus is soloed.
// - The bus fader ramps like a track's. A track meters after its fader and before its mute; a bus after its fader.
import { rampGain } from './browserCoreFader';
import { dbToLinear } from '../../shared/utils/db-linear';

export interface BrowserPanelBus {
  volumeDb: number;
  muted: boolean;
  soloed: boolean;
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

/** Stored or incoming bus values, made safe. Anything that is no bus reads as a neutral one. */
export function toPanelBus(raw: unknown): BrowserPanelBus {
  const o = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const db = typeof o.volumeDb === 'number' && Number.isFinite(o.volumeDb) ? o.volumeDb : 0;
  return { volumeDb: Math.min(BUS_MAX_DB, Math.max(BUS_MIN_DB, db)), muted: o.muted === true, soloed: o.soloed === true };
}

export type MixInput = { pluginId?: string; ownMuted: boolean; ownSolo: boolean };

/** Whether the scene hears a track, as the engine's own solo and mute flags: the bus's are added to the track's. */
export function withBus(track: MixInput, bus: BrowserPanelBus | undefined): { muted: boolean; solo: boolean } {
  return { muted: track.ownMuted || bus?.muted === true, solo: track.ownSolo || bus?.soloed === true };
}

type Meter = { source: AudioNode; split: ChannelSplitterNode; left: AnalyserNode; right: AnalyserNode };
export type Peak = { left: number; right: number };

const toDb = (peak: number): number => (peak > 0 ? Math.max(METER_FLOOR_DB, 20 * Math.log10(peak)) : METER_FLOOR_DB);

export class BrowserMixer {
  private ctx: AudioContext | null = null;
  private out: AudioNode | null = null;
  private buses = new Map<string, GainNode>();
  private states = new Map<string, BrowserPanelBus>();
  private inputs = new Map<string, { node: GainNode; bus: string }>();
  private meters = new Map<string, Meter>();
  private samples = new Float32Array(new ArrayBuffer(BUS_WINDOW * 4));

  /** A new audio context or master starts an empty graph. */
  attach(ctx: AudioContext, out: AudioNode): void {
    if (this.ctx === ctx && this.out === out) return;
    this.dispose();
    this.ctx = ctx;
    this.out = out;
  }

  dispose(): void {
    for (const key of [...this.meters.keys()]) this.dropMeter(key);
    for (const { node } of this.inputs.values()) node.disconnect();
    for (const bus of this.buses.values()) bus.disconnect();
    this.inputs.clear();
    this.buses.clear();
    this.ctx = this.out = null;
  }

  busState(pluginId: string | undefined): BrowserPanelBus | undefined {
    return pluginId === undefined ? undefined : this.states.get(pluginId);
  }

  /** The active scene's buses. A panel that is not named has a neutral one. */
  setBuses(states: Record<string, unknown> | undefined): void {
    this.states = new Map(Object.entries(states ?? {}).map(([id, raw]) => [id, toPanelBus(raw)]));
    // Level only. A muted bus is silent because none of its tracks is heard, as in the Core.
    if (this.ctx) for (const [id, bus] of this.buses) rampGain(this.ctx, bus.gain, this.busGain(id));
  }

  private busGain(id: string): number {
    return dbToLinear((this.states.get(id) ?? NEUTRAL_BUS).volumeDb);
  }

  /** Where a track's voices connect: one node per track, into its panel's bus. */
  trackInput(id: string, pluginId: string | undefined): AudioNode | null {
    if (!this.ctx || !this.out) return null;
    const busId = pluginId ?? '';
    const existing = this.inputs.get(id);
    if (existing?.bus === busId) return existing.node;
    if (existing) existing.node.disconnect();
    let bus = this.buses.get(busId);
    if (!bus) {
      bus = this.ctx.createGain();
      bus.gain.value = this.busGain(busId);
      bus.connect(this.out);
      this.buses.set(busId, bus);
    }
    const node = this.ctx.createGain();
    // Two channels always, so a mono voice reads on both sides of the meter.
    node.channelCount = 2;
    node.channelCountMode = 'explicit';
    node.connect(bus);
    this.inputs.set(id, { node, bus: busId });
    return node;
  }

  /** Forget the tracks that are gone. */
  prune(ids: { has(id: string): boolean }): void {
    for (const [id, { node }] of this.inputs) {
      if (ids.has(id)) continue;
      node.disconnect();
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

  busLevels(pluginId: string): { leftDb: number; rightDb: number; clipped: boolean } {
    const bus = this.buses.get(pluginId);
    if (!bus) return { leftDb: METER_FLOOR_DB, rightDb: METER_FLOOR_DB, clipped: false };
    const { left, right } = this.peak(`bus:${pluginId}`, bus, BUS_WINDOW);
    return { leftDb: toDb(left), rightDb: toDb(right), clipped: left > 1 || right > 1 };
  }
}
