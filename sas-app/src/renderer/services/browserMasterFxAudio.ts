// The nodes of the four older effects, which Web Audio's own nodes play: for songs and master chains that have them.
// Every other effect is the rack's (browserFxRack.ts), and browserFxInsert.ts puts both into the sound.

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

export interface WebAudioConvolverLike {
  buffer: AudioBuffer | null;
  connect(dest: unknown): unknown;
  disconnect(): void;
}

export interface WebAudioContextLike {
  sampleRate?: number;
  createConvolver?(): WebAudioConvolverLike;
  createBuffer?(channels: number, length: number, sampleRate: number): AudioBuffer;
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

const impulses = new WeakMap<object, Map<number, AudioBuffer>>();

/** A room's decay: noise that falls 60 dB in `seconds`. The noise is always the same, so a song always sounds alike. */
function reverbImpulse(ctx: WebAudioContextLike, seconds: number): AudioBuffer | null {
  if (!ctx.createBuffer || !ctx.sampleRate) return null;
  const made = impulses.get(ctx) ?? new Map<number, AudioBuffer>();
  impulses.set(ctx, made);
  const held = made.get(seconds);
  if (held) return held;
  const length = Math.max(1, Math.round(seconds * ctx.sampleRate));
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  let seed = 0x2f6e2b1;
  for (let channel = 0; channel < 2; channel += 1) {
    const samples = buffer.getChannelData(channel);
    for (let i = 0; i < length; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      samples[i] = (seed / 2147483648 - 1) * 10 ** ((-3 * i) / length);
    }
  }
  // Turning the decay knob makes one per value; keep only a few.
  if (made.size >= 4) made.clear();
  made.set(seconds, buffer);
  return buffer;
}

export function buildFxGroup(
  ctx: WebAudioContextLike,
  item: { id: string; enabled: boolean; params: Record<string, number> },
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
    const input = ctx.createGain();
    input.gain.value = 1;
    const convolver = ctx.createConvolver?.();
    const impulse = convolver ? reverbImpulse(ctx, clamp(item.params.decaySec ?? 1.4, 0.1, 8, 1.4)) : null;
    if (!convolver || !impulse) return { id: item.id, input, output: input, nodes: [input] };
    convolver.buffer = impulse;
    const mix = clamp(item.params.mix ?? 0.15, 0, 1, 0.15);
    const dry = ctx.createGain();
    const wet = ctx.createGain();
    const output = ctx.createGain();
    dry.gain.value = 1 - mix;
    wet.gain.value = mix;
    output.gain.value = 1;
    input.connect(dry);
    input.connect(convolver);
    convolver.connect(wet);
    dry.connect(output);
    wet.connect(output);
    return { id: item.id, input, output, nodes: [input, convolver, dry, wet, output] };
  }

  return null;
}
