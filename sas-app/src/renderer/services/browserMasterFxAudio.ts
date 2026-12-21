// Connects BrowserMasterFxStore descriptors to Web Audio API nodes (EQ, Compressor, Limiter).
// Gracefully no-ops when AudioContext is unavailable (e.g. Node unit tests / SSR).

import type { LoadedMasterFx } from './browserMasterFx';

export interface WebAudioParamLike {
  value: number;
}

export interface WebAudioBiquadFilterLike {
  type: BiquadFilterType;
  frequency: WebAudioParamLike;
  Q: WebAudioParamLike;
  gain: WebAudioParamLike;
  connect(dest: unknown): unknown;
  disconnect(): void;
}

export interface WebAudioCompressorLike {
  threshold: WebAudioParamLike;
  knee: WebAudioParamLike;
  ratio: WebAudioParamLike;
  attack: WebAudioParamLike;
  release: WebAudioParamLike;
  connect(dest: unknown): unknown;
  disconnect(): void;
}

export interface WebAudioGainLike {
  gain: WebAudioParamLike;
  connect(dest: unknown): unknown;
  disconnect(): void;
}

export interface WebAudioContextLike {
  createBiquadFilter(): WebAudioBiquadFilterLike;
  createDynamicsCompressor(): WebAudioCompressorLike;
  createGain(): WebAudioGainLike;
}

export interface MasterFxAudioNodeGroup {
  id: string;
  input: { connect(dest: unknown): unknown; disconnect(): void };
  output: { connect(dest: unknown): unknown; disconnect(): void };
  nodes: Array<{ disconnect(): void }>;
}

function clamp(v: number, min: number, max: number, fallback = min): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

function buildFxGroup(
  ctx: WebAudioContextLike,
  item: LoadedMasterFx,
): MasterFxAudioNodeGroup | null {
  if (!item.enabled) {
    const bypass = ctx.createGain();
    bypass.gain.value = 1;
    return { id: item.id, input: bypass, output: bypass, nodes: [bypass] };
  }

  if (item.id === 'web-eq-3band') {
    const low = ctx.createBiquadFilter();
    low.type = 'lowshelf';
    low.frequency.value = clamp(item.params.lowFreqHz ?? 120, 20, 20000, 120);
    low.gain.value = clamp(item.params.lowGainDb ?? 0, -24, 24, 0);

    const mid = ctx.createBiquadFilter();
    mid.type = 'peaking';
    mid.frequency.value = clamp(item.params.midFreqHz ?? 1000, 20, 20000, 1000);
    mid.Q.value = clamp(item.params.midQ ?? 1.0, 0.1, 20, 1.0);
    mid.gain.value = clamp(item.params.midGainDb ?? 0, -24, 24, 0);

    const high = ctx.createBiquadFilter();
    high.type = 'highshelf';
    high.frequency.value = clamp(item.params.highFreqHz ?? 6000, 20, 20000, 6000);
    high.gain.value = clamp(item.params.highGainDb ?? 0, -24, 24, 0);

    low.connect(mid);
    mid.connect(high);
    return { id: item.id, input: low, output: high, nodes: [low, mid, high] };
  }

  if (item.id === 'web-compressor') {
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = clamp(item.params.thresholdDb ?? -18, -100, 0, -18);
    comp.knee.value = clamp(item.params.kneeDb ?? 12, 0, 40, 12);
    comp.ratio.value = clamp(item.params.ratio ?? 4, 1, 20, 4);
    comp.attack.value = clamp((item.params.attackMs ?? 10) / 1000, 0, 1, 0.01);
    comp.release.value = clamp((item.params.releaseMs ?? 120) / 1000, 0.01, 1, 0.12);
    return { id: item.id, input: comp, output: comp, nodes: [comp] };
  }

  if (item.id === 'web-limiter') {
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = clamp(item.params.ceilingDb ?? -1, -24, 0, -1);
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.001;
    limiter.release.value = clamp((item.params.releaseMs ?? 60) / 1000, 0.01, 1, 0.06);
    return { id: item.id, input: limiter, output: limiter, nodes: [limiter] };
  }

  if (item.id === 'web-reverb') {
    // Gain pass-through placeholder until an impulse buffer is attached.
    const gain = ctx.createGain();
    gain.gain.value = 1;
    return { id: item.id, input: gain, output: gain, nodes: [gain] };
  }

  return null;
}

export class BrowserMasterFxAudioChain {
  private readonly ctx: WebAudioContextLike | null;
  private groups: MasterFxAudioNodeGroup[] = [];
  private connectedSource: { connect(dest: unknown): unknown; disconnect?: () => void } | null = null;

  constructor(ctx?: WebAudioContextLike | null) {
    if (ctx !== undefined) {
      this.ctx = ctx;
    } else if (typeof globalThis !== 'undefined' && 'AudioContext' in globalThis) {
      const Ctor = (globalThis as unknown as { AudioContext?: new () => WebAudioContextLike }).AudioContext;
      this.ctx = Ctor ? new Ctor() : null;
    } else {
      this.ctx = null;
    }
  }

  get available(): boolean {
    return this.ctx !== null;
  }

  get activeGroups(): readonly MasterFxAudioNodeGroup[] {
    return this.groups;
  }

  applyChain(
    fx: readonly LoadedMasterFx[],
    source?: { connect(dest: unknown): unknown; disconnect?: () => void },
    destination?: unknown,
  ): { applied: boolean; nodeCount: number } {
    const prevSource = this.connectedSource;
    this.dispose();
    if (!this.ctx) {
      return { applied: false, nodeCount: 0 };
    }

    const built: MasterFxAudioNodeGroup[] = [];
    for (const item of fx) {
      const group = buildFxGroup(this.ctx, item);
      if (group) built.push(group);
    }
    this.groups = built;

    if (source && source !== prevSource && typeof source.disconnect === 'function') {
      try {
        source.disconnect();
      } catch {
        // Ignore disconnect errors if source had no active connections.
      }
    }

    if (built.length === 0) {
      if (source && destination !== undefined) {
        source.connect(destination);
        this.connectedSource = source;
      }
      return { applied: true, nodeCount: 0 };
    }

    if (source) {
      source.connect(built[0].input);
      this.connectedSource = source;
    }
    for (let i = 0; i < built.length - 1; i += 1) {
      built[i].output.connect(built[i + 1].input);
    }
    if (destination !== undefined) {
      built[built.length - 1].output.connect(destination);
    }

    const nodeCount = built.reduce((acc, g) => acc + g.nodes.length, 0);
    return { applied: true, nodeCount };
  }

  dispose(): void {
    if (this.connectedSource && typeof this.connectedSource.disconnect === 'function') {
      try {
        this.connectedSource.disconnect();
      } catch {
        // Ignore disconnect errors on already-detached external sources.
      }
    }
    this.connectedSource = null;

    for (const group of this.groups) {
      for (const node of group.nodes) {
        try {
          node.disconnect();
        } catch {
          // Ignore disconnect errors on already-detached nodes.
        }
      }
    }
    this.groups = [];
  }
}
