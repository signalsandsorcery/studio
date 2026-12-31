// The mixing stage between a track's voices and the master: one bus per panel, and the track and bus meters.
//
// The rules are the Core's (sas-engine-core crates/compile, Scope::Live), so both hosts sound and read alike:
// - A track is heard when it and its bus are unmuted and, if any track of the scene is soloed (itself or through its
//   bus), it or its bus is soloed.
// - The bus fader ramps like a track's. A track meters after its fader and before its mute; a bus after its fader.
import { rampGain } from './browserCoreFader';
import { clockLag } from './browserFade';
import { dbToLinear } from '../../shared/utils/db-linear';
import type { TrackTurns } from './browserAltRotor';
import { BrowserFxInsert, type TrackSound } from './browserFxInsert';
import { loadFxRack } from './browserFxRack';
import { fxAtTempo, panelFxLatency, toRackFx, type PanelFx } from './browserPanelFx';
import type { BusClock, BusShape } from './browserBusShape';
import { BUS_SHAPE_WORKLET } from './browserWorklets';
import { NEUTRAL_BUS, toPanelBus, toSceneLevelDb, type BrowserPanelBus } from '../../shared/sasplay/panel-bus';

export { BUS_MAX_DB, BUS_MIN_DB, NEUTRAL_BUS, toPanelBus, toSceneLevelDb, type BrowserPanelBus } from '../../shared/sasplay/panel-bus';

/** "No signal" on every strip meter. */
export const METER_FLOOR_DB = -120;
// 43 ms at 48 kHz: longer than the track meters' 33 ms between reads, so no peak falls between two of them.
const TRACK_WINDOW = 2048;
// The bus strips read every 66 ms or more.
const BUS_WINDOW = 4096;
const NO_SHAPE: BusShape = { duck: null, motion: null, loopQn: 0 };
/** An alternative fades over the last 3 ms before its turn, so the first note of the loop is whole. */
const TURN_SECONDS = 0.003;

export type MixInput = { pluginId?: string; ownMuted: boolean; ownSolo: boolean };

/** Whether the scene hears a track, as the engine's own solo and mute flags: the bus's are added to the track's. */
export function withBus(track: MixInput, bus: BrowserPanelBus | undefined): { muted: boolean; solo: boolean } {
  return { muted: track.ownMuted || bus?.muted === true, solo: track.ownSolo || bus?.soloed === true };
}

/** A panel's bus: its effects, then its ducking and Motion once it has had any, then its fader. */
type Bus = { insert: BrowserFxInsert; fader: GainNode; shaper?: AudioWorkletNode };

type Meter = { source: AudioNode; split: ChannelSplitterNode; left: AnalyserNode; right: AnalyserNode };
export type StereoDb = { leftDb: number; rightDb: number; clipped: boolean };
export type Peak = { left: number; right: number };

const toDb = (peak: number): number => (peak > 0 ? Math.max(METER_FLOOR_DB, 20 * Math.log10(peak)) : METER_FLOOR_DB);

function closeInput({ node, lane, gate }: { node: AudioNode; lane?: AudioWorkletNode; gate?: AudioNode }): void {
  node.disconnect();
  closeShaper(lane);
  gate?.disconnect();
}

function closeShaper(shaper: AudioWorkletNode | undefined): void {
  shaper?.port.postMessage({ close: true });
  shaper?.disconnect();
}

/** Whether the musician was told: once, however many tracks and panels wait for the same code. */
let shapesMissing = false;
function tellShapesMissing(): void {
  if (shapesMissing) return;
  shapesMissing = true;
  window.dispatchEvent(new CustomEvent('sas:plugin-toast', { detail: {
    pluginId: 'studio', type: 'warning', title: 'Ducking, Motion and fades are not heard',
    message: 'This part of Studio could not be loaded. Check your internet connection: they come back by themselves.',
  } }));
}

export class BrowserMixer {
  private ctx: BaseAudioContext | null = null;
  /** The playing scene's fader: every panel bus goes through it. The click and previews do not. */
  private scene: GainNode | null = null;
  private sceneDb = 0;
  private master: AudioNode | null = null;
  private buses = new Map<string, Bus>();
  private states = new Map<string, BrowserPanelBus>();
  private inserts = new Map<string, { id: string; insert: BrowserFxInsert }>();
  private trackFx = new Map<string, { pluginId?: string; fx: PanelFx[] }>();
  /** A track's part of the graph: its sum, its volume curve once it has had one, and its turn among alternatives. */
  private inputs = new Map<string, { node: GainNode; bus: string; lane?: AudioWorkletNode; gate?: GainNode }>();
  private lanes: ReadonlyMap<string, BusShape> = new Map();
  /** How long each panel's tracks wait for the slowest of them, in frames. */
  private trackLags = new Map<string, number>();
  private silent = new Set<string>();
  private turns = new Map<string, TrackTurns>();
  private meters = new Map<string, Meter>();
  private shapes: ReadonlyMap<string, BusShape> = new Map();
  private clock: BusClock | null = null;
  /** How long the sound waits before it reaches the faders, in frames: every bus alike. */
  private lag = 0;
  /** The least it waits, in seconds: scenes that play beside each other wait as long as the slowest. */
  private leastWait = 0;
  private shaping: Promise<void> | null = null;
  /** What a shape waits for. The code that is only fetched ahead keeps nobody waiting. */
  private wanted: Promise<void> | null = null;
  /** The connection is back: what could not be shaped without it is shaped now. */
  private readonly online = (): void => {
    // A chain that waits for the effects' program asks for it again.
    this.applyFx();
    if (this.shaping) return;
    for (const [id, bus] of this.buses) this.shape(id, bus);
    for (const id of this.inputs.keys()) this.applyLane(id);
  };
  private samples = new Float32Array(new ArrayBuffer(BUS_WINDOW * 4));

  /** A new audio context or master starts an empty graph. */
  attach(ctx: BaseAudioContext, out: AudioNode): void {
    if (this.ctx === ctx && this.master === out) return;
    this.dispose();
    this.ctx = ctx;
    this.master = out;
    this.scene = ctx.createGain();
    this.scene.gain.value = dbToLinear(this.sceneDb);
    this.scene.connect(out);
    globalThis.addEventListener?.('online', this.online);
    // Asked for now, not at the first fade: by then there may be no connection.
    void this.loadShaper(ctx)?.catch(() => undefined);
  }

  private loadShaper(ctx: BaseAudioContext): Promise<void> | null {
    if (!ctx.audioWorklet) return null;
    if (!this.shaping) {
      const loading = ctx.audioWorklet.addModule(BUS_SHAPE_WORKLET);
      this.shaping = loading;
      loading.catch(() => { if (this.shaping === loading) this.shaping = null; });
    }
    return this.shaping;
  }

  dispose(): void {
    globalThis.removeEventListener?.('online', this.online);
    for (const key of [...this.meters.keys()]) this.dropMeter(key);
    for (const input of this.inputs.values()) closeInput(input);
    for (const { insert, fader, shaper } of this.buses.values()) { insert.close(); closeShaper(shaper); fader.disconnect(); }
    this.shaping = this.wanted = null;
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

  busStates(): ReadonlyMap<string, BrowserPanelBus> { return this.states; }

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

  /** How long the effects hold the sound back, in seconds. */
  latency(): number {
    return this.ctx ? this.lag / this.ctx.sampleRate : 0;
  }

  private building = false;
  private bpm = 120;
  /** Make a whole mix at once. Its effects are built one time, at the end, so none fades in at the start of a file. */
  build(make: () => void): void {
    this.building = true;
    try { make(); } finally { this.building = false; }
    this.applyFx();
  }

  /** A delay that keeps to a note length follows the song's tempo. */
  setTempo(bpm: number): void {
    if (this.bpm === bpm) return;
    this.bpm = bpm;
    this.applyFx();
  }

  waitAtLeast(seconds: number): void {
    this.leastWait = seconds;
    this.applyFx();
  }

  private delays(rate: number): { slowest: Map<string, number>; busFx: (id: string) => PanelFx[]; upTo: (id: string) => number } {
    const slowest = new Map<string, number>();
    for (const { pluginId = '', fx } of this.trackFx.values()) {
      slowest.set(pluginId, Math.max(slowest.get(pluginId) ?? 0, panelFxLatency(fx, rate)));
    }
    const busFx = (id: string): PanelFx[] => this.states.get(id)?.fx ?? [];
    return { slowest, busFx, upTo: (id) => (slowest.get(id) ?? 0) + panelFxLatency(busFx(id), rate) };
  }

  /** How long this scene's sound has to wait, in seconds; known while a mix is still being made. */
  needs(): number {
    const rate = this.ctx?.sampleRate;
    return rate ? Math.max(this.leastWait, ...[...this.buses.keys()].map(this.delays(rate).upTo)) : 0;
  }

  /**
   * Give every path the effects its state asks for. A compressor delays what passes through it, so the paths beside it
   * wait as long: tracks within their panel, then panels within the scene. All stay together to the sample.
   */
  private applyFx(): void {
    const rate = this.ctx?.sampleRate;
    if (!rate || this.building) return;
    const { slowest, busFx, upTo } = this.delays(rate);
    const longest = this.needs();
    for (const { id, insert } of this.inserts.values()) {
      const { pluginId = '', fx = [] } = this.trackFx.get(id) ?? {};
      insert.set(fxAtTempo(fx, this.bpm), (slowest.get(pluginId) ?? 0) - panelFxLatency(fx, rate));
    }
    for (const [id, bus] of this.buses) bus.insert.set(fxAtTempo(busFx(id), this.bpm), longest - upTo(id));
    this.lag = Math.round(longest * rate);
    this.trackLags = new Map([...slowest].map(([id, seconds]) => [id, Math.round(seconds * rate)]));
    this.sendClock();
  }

  /** What each panel's ducking and Motion do now. A panel that is not named has neither. */
  setShapes(shapes: ReadonlyMap<string, BusShape>): void {
    this.shapes = shapes;
    for (const [id, bus] of this.buses) this.shape(id, bus);
  }

  /** Where the loop is on the audio clock, or null while nothing plays. */
  setClock(clock: BusClock | null): void {
    this.clock = clock;
    this.sendClock();
  }

  private sendClock(): void {
    for (const { shaper } of this.buses.values()) shaper?.port.postMessage({ clock: this.clockAt(this.lag) });
    for (const { lane, bus } of this.inputs.values()) lane?.port.postMessage({ clock: this.clockAt(this.trackLags.get(bus) ?? 0) });
  }

  private clockAt(lag: number): (BusClock & { lag: number }) | null {
    return this.clock && { ...this.clock, lag };
  }

  /** The tracks' volume curves. A track that is not named has none. */
  setLanes(lanes: ReadonlyMap<string, BusShape>): void {
    this.lanes = lanes;
    for (const id of this.inputs.keys()) this.applyLane(id);
  }

  private applyLane(id: string): void {
    const input = this.inputs.get(id);
    if (!input) return;
    const shape = this.lanes.get(id);
    if (input.lane) input.lane.port.postMessage({ shape: shape ?? NO_SHAPE });
    else if (shape) {
      const start = (): { shape: BusShape; clock: unknown } => ({ shape: this.lanes.get(id) ?? NO_SHAPE, clock: this.clockAt(this.trackLags.get(input.bus) ?? 0) });
      this.withShaper(start, (lane) => {
        const next = input.gate ?? this.buses.get(input.bus)?.insert.input;
        if (input.lane || this.inputs.get(id) !== input || !next) return false;
        input.lane = lane;
        lane.port.postMessage(start());
        lane.connect(next);
        input.node.disconnect(next);
        input.node.connect(lane);
        return true;
      });
    }
  }

  /**
   * When the effects that a program of their own plays (all but the four of older songs) are in the sound, or
   * cannot be (false): before a mix is made into a file. A mix without them waits for nothing.
   */
  async effectsReady(): Promise<boolean> {
    const { ctx } = this;
    const chains = [...Array.from(this.trackFx.values(), ({ fx }) => fx), ...Array.from(this.states.values(), ({ fx }) => fx ?? [])];
    if (!ctx || !chains.some((fx) => fx.some((one) => toRackFx(one) !== null))) return true;
    return loadFxRack(ctx).then(() => true, () => false);
  }

  /** When every curve asked for so far is in the sound, or cannot be (false): before a song starts. */
  async shapesReady(): Promise<boolean> {
    return (await this.wanted?.then(() => true, () => false)) ?? true;
  }

  /** Hand `place` a node that shapes the sound, once its code is here. Until then, and if it cannot load, none. */
  private withShaper(start: () => { shape: BusShape; clock: unknown }, place: (node: AudioWorkletNode) => boolean): void {
    const { ctx } = this;
    const loading = ctx && this.loadShaper(ctx);
    if (!ctx || !loading) return;
    this.wanted = loading;
    void loading.then(() => {
      if (this.ctx !== ctx) return;
      shapesMissing = false;
      const node = new AudioWorkletNode(ctx, 'bus-shape', {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit',
        // Known from its first sample: a message may come later, and a file is made faster than one arrives.
        processorOptions: start(),
      });
      if (!place(node)) closeShaper(node);
    }, () => { if (this.ctx === ctx) tellShapesMissing(); });
  }

  private shape(id: string, bus: Bus): void {
    const shape = this.shapes.get(id);
    if (bus.shaper) bus.shaper.port.postMessage({ shape: shape ?? NO_SHAPE });
    else if (shape) {
      this.withShaper(() => ({ shape: this.shapes.get(id) ?? NO_SHAPE, clock: this.clockAt(this.lag) }), (shaper) => {
        if (bus.shaper || this.buses.get(id) !== bus) return false;
        bus.shaper = shaper;
        shaper.port.postMessage({ shape: this.shapes.get(id) ?? NO_SHAPE, clock: this.clockAt(this.lag) });
        shaper.connect(bus.fader);
        bus.insert.routeTo(shaper);
        return true;
      });
    }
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
      this.shape(busId, bus);
    }
    return bus.insert.input;
  }

  /** Where a track's voices connect: one node per track, into its panel's bus. */
  trackInput(id: string, pluginId: string | undefined): AudioNode | null {
    if (!this.ctx || !this.scene) return null;
    const busId = pluginId ?? '';
    const existing = this.inputs.get(id);
    if (existing?.bus === busId) return existing.node;
    if (existing) closeInput(existing);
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
    this.applyLane(id);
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
    const now = this.ctx.currentTime + clockLag(this.ctx);
    if (input.gate) {
      const gain = input.gate.gain;
      const from = gain.value;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(from, now);
      gain.linearRampToValueAtTime(turns.open ? 1 : 0, now + TURN_SECONDS);
    } else {
      // A track in no group has no gate node.
      input.gate = this.ctx.createGain();
      input.gate.gain.value = turns.open ? 1 : 0;
      input.gate.gain.setValueAtTime(turns.open ? 1 : 0, now);
      const from = input.lane ?? input.node;
      from.disconnect(bus);
      from.connect(input.gate);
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
    for (const [id, input] of this.inputs) {
      if (ids.has(id)) continue;
      closeInput(input);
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
    const input = this.inputs.get(id);
    // With a volume curve, the meter reads after it, as the curve is the fader then.
    const source = input?.lane && this.lanes.has(id) ? input.lane : tap ?? input?.node;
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
