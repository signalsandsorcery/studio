// #682: the whole Web master chain, voice bus to destination, carries the frozen mixer vectors with no limiter
// (Core has no master limiter). Expected values: fixtures/mixer-vectors.json, `frames` (StereoPannerNode on a
// stereo signal) and `masterSum` (two unity tracks sum to 2.0, +6.02 dB, and pass the master unchanged but for its
// gain).
import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { BrowserAudioEngine } from '../browserAudioEngine';
import { MIXER_VECTORS as V, VECTOR_DIGITS, type Frame } from './fixtures/mixer-vectors';

type Edge = { from: MockNode; to: MockNode; output: number; input: number };
type MockNode = {
  kind: string;
  gain?: { value: number };
  pan?: { value: number };
  injected?: Frame;
  connect: (to: MockNode, output?: number, input?: number) => MockNode;
  disconnect: () => void;
  [key: string]: unknown;
};

const INPUT: Frame[] = V.frames.input;
// The master pan is a StereoPannerNode, keyed here by pan: '-1', '0', '0.5', '1'.
const WEB_PANNED: Record<string, Frame[]> = Object.fromEntries(
  V.frames.pans.map(p => [String(p.pan), p.stereoPanner] as [string, Frame[]]),
);

function graphCtx() {
  const edges: Edge[] = [];
  const counts: Record<string, number> = {};
  const param = (value: number) => {
    const p = {
      value,
      setValueAtTime: jest.fn((v: number) => { p.value = v; }),
      linearRampToValueAtTime: jest.fn((v: number) => { p.value = v; }),
      cancelScheduledValues: jest.fn(),
      exponentialRampToValueAtTime: jest.fn(),
    };
    return p;
  };
  const node = (kind: string, extra: Record<string, unknown> = {}): MockNode => {
    counts[kind] = (counts[kind] ?? 0) + 1;
    const n: MockNode = {
      kind, ...extra,
      connect: (to: MockNode, output = 0, input = 0) => { edges.push({ from: n, to, output, input }); return to; },
      disconnect: () => {
        for (let i = edges.length - 1; i >= 0; i--) if (edges[i].from === n) edges.splice(i, 1);
      },
    };
    return n;
  };
  const destination = node('destination');
  const ctx = {
    state: 'running', sampleRate: 48000, currentTime: 0, destination,
    resume: jest.fn(async () => {}), close: jest.fn(async () => {}),
    createGain: () => node('gain', { gain: param(1) }),
    createStereoPanner: () => node('panner', { pan: param(0) }),
    createChannelSplitter: () => node('splitter'),
    createAnalyser: () => node('analyser', { fftSize: 256, getFloatTimeDomainData: jest.fn() }),
    createDynamicsCompressor: () => node('compressor', {
      threshold: param(0), knee: param(0), ratio: param(1), attack: param(0), release: param(0),
    }),
    createBuffer: () => ({ getChannelData: () => new Float32Array(48000) }),
    createOscillator: () => node('osc', { frequency: param(0), start: jest.fn(), stop: jest.fn() }),
    createBufferSource: () => node('src', { start: jest.fn(), stop: jest.fn(), playbackRate: param(1) }),
    createBiquadFilter: () => node('filter', { frequency: param(1000), Q: param(1), gain: param(0) }),
  };

  // The W3C StereoPannerNode algorithm for a stereo input (Web Audio API 1, "StereoPanner Algorithm").
  const panStereo = ([l, r]: Frame, p: number): Frame => {
    const x = p <= 0 ? p + 1 : p;
    const gl = Math.cos((x * Math.PI) / 2), gr = Math.sin((x * Math.PI) / 2);
    return p <= 0 ? [l + r * gl, r * gr] : [l * gl, r + l * gr];
  };
  const out = (n: MockNode, seen: Set<MockNode> = new Set()): Frame => {
    if (seen.has(n)) throw Error(`cycle at ${n.kind}`);
    seen.add(n);
    let sum: Frame = n.injected ? [...n.injected] as Frame : [0, 0];
    for (const e of edges.filter(x => x.to === n)) {
      const v = out(e.from, new Set(seen));
      sum = [sum[0] + v[0], sum[1] + v[1]];
    }
    switch (n.kind) {
      case 'gain': return [sum[0] * n.gain!.value, sum[1] * n.gain!.value];
      case 'panner': return panStereo(sum, n.pan!.value);
      case 'compressor': throw Error('a DynamicsCompressorNode is in the master chain');
      default: return sum;
    }
  };
  return { ctx: ctx as unknown as AudioContext, edges, counts, destination, out };
}

describe('Web master chain carries the mixer vectors (#682, no limiter)', () => {
  const engines: BrowserAudioEngine[] = [];
  afterEach(() => { while (engines.length) engines.pop()?.reset(); });

  it('creates no DynamicsCompressorNode', () => {
    const g = graphCtx();
    const engine = new BrowserAudioEngine(() => g.ctx);
    engines.push(engine);
    engine.ensureContext();
    expect(g.counts.compressor ?? 0).toBe(0);
  });

  it.each(Object.keys(WEB_PANNED))('master pan %s: voice bus to destination is the panner vector times the master gain', (pan) => {
    const g = graphCtx();
    const engine = new BrowserAudioEngine(() => g.ctx);
    engines.push(engine);
    engine.ensureContext();
    engine.setMasterPan(Number(pan));
    const bus = engine.arrangementOutput() as unknown as MockNode;
    const v = engine.getMasterVolume();
    INPUT.forEach((frame, i) => {
      bus.injected = frame;
      const [l, r] = g.out(g.destination);
      expect(l).toBeCloseTo(WEB_PANNED[pan][i][0] * v, VECTOR_DIGITS);
      expect(r).toBeCloseTo(WEB_PANNED[pan][i][1] * v, VECTOR_DIGITS);
    });
  });

  it('two unity tracks (+6.02 dB) pass unlimited: only the master gain applies (masterSum)', () => {
    const g = graphCtx();
    const engine = new BrowserAudioEngine(() => g.ctx);
    engines.push(engine);
    engine.ensureContext();
    const bus = engine.arrangementOutput() as unknown as MockNode;
    const sum = V.masterSum.sumBeforeMaster;
    expect(sum).toBe(2);
    expect(20 * Math.log10(sum)).toBeCloseTo(V.masterSum.sumBeforeMasterDb, 3);
    bus.injected = [sum, sum];
    const v = engine.getMasterVolume();
    const [l, r] = g.out(g.destination);
    expect(l).toBeCloseTo(sum * v, 9);
    expect(r).toBeCloseTo(sum * v, 9);
  });

  it('the meter reads the master gain directly (post-fader), not a limiter', () => {
    const g = graphCtx();
    const engine = new BrowserAudioEngine(() => g.ctx);
    engines.push(engine);
    engine.ensureContext();
    const intoSplitter = g.edges.filter(e => e.to.kind === 'splitter').map(e => e.from.kind);
    expect(intoSplitter).toEqual(['gain']);
  });
});
