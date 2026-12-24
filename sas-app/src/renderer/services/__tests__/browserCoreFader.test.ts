// #682: the Web mixer follows the Core fader (sas-engine-core 5043472e dsp.rs). Expected values are the frozen
// vectors in fixtures/mixer-vectors.json (trackGains, trackFaderStereo, trackFaderAntiphase, ramp, frames).
import { describe, it, expect, jest } from '@jest/globals';
import {
  corePanGains, corePanIntent, createCoreFader, faderRampSeconds, setCoreFader,
} from '../browserCoreFader';
import { BrowserFreezePlayback } from '../browserFreezePlayback';
import type { TrackControlState } from '../browserAudioEngine';
import { MIXER_VECTORS as V, VECTOR_DIGITS, type Frame } from './fixtures/mixer-vectors';

/** A stereo frame through a unity-gain Core fader at `pan`, as the Web fader computes it. */
function faded(frame: Frame, pan: number): Frame {
  const [l, r] = corePanGains(1, corePanIntent(pan));
  return [frame[0] * l, frame[1] * r];
}

function expectFrame(got: Frame, want: Frame): void {
  expect(got[0]).toBeCloseTo(want[0], VECTOR_DIGITS);
  expect(got[1]).toBeCloseTo(want[1], VECTOR_DIGITS);
}

type Call = [string, ...number[]];

function param(calls: Call[], name: string) {
  const p = {
    value: 1,
    cancelScheduledValues: jest.fn((t: number) => { calls.push([`${name}.cancel`, t]); }),
    cancelAndHoldAtTime: jest.fn((t: number) => { calls.push([`${name}.hold`, t]); }),
    setValueAtTime: jest.fn((v: number, t: number) => { p.value = v; calls.push([`${name}.set`, v, t]); }),
    linearRampToValueAtTime: jest.fn((v: number, t: number) => { calls.push([`${name}.ramp`, v, t]); }),
  };
  return p;
}

function mockCtx(sampleRate = 48000) {
  const calls: Call[] = [];
  const links: Array<[string, string, number?, number?]> = [];
  let n = 0;
  const node = (kind: string, extra: Record<string, unknown> = {}) => {
    const id = `${kind}${n++}`;
    const self: Record<string, unknown> = {
      id, kind, ...extra,
      connect: jest.fn((to: { id: string }, out?: number, input?: number) => { links.push([id, to.id, out, input]); return to; }),
      disconnect: jest.fn(),
    };
    return self;
  };
  const counts = { stereoPanners: 0 };
  const ctx = {
    sampleRate, currentTime: 2, destination: { id: 'dest' },
    createGain: () => node('gain', { gain: param(calls, `gain${n}`) }),
    createChannelSplitter: () => node('split'),
    createChannelMerger: () => node('merge'),
    createStereoPanner: () => { counts.stereoPanners++; return node('pan', { pan: param(calls, 'pan') }); },
    createBufferSource: () => node('src', { start: jest.fn(), stop: jest.fn(), loop: false, buffer: null }),
  };
  return { ctx: ctx as unknown as AudioContext, calls, links, counts };
}

describe('Core fader rule on Web', () => {
  it('uses the Linear balance law: each channel keeps its own content', () => {
    expect(corePanGains(1, 0)).toEqual([1, 1]);
    expect(corePanGains(1, 1)).toEqual([0, 2]);
    expect(corePanGains(1, -1)).toEqual([2, 0]);
    expect(corePanGains(1, 0.5)).toEqual([0.5, 1.5]);
    // Stereo (0.5, 0.25) at +0.5: Core (0.25, 0.375), where StereoPanner gave (0.354, 0.604).
    const [l, r] = corePanGains(1, 0.5);
    expect([0.5 * l, 0.25 * r]).toEqual([0.25, 0.375]);
  });

  it('gives the frozen gains at every pan (trackGains)', () => {
    expect(V.trackGains.rows.length).toBe(10);
    for (const row of V.trackGains.rows) {
      expect(corePanIntent(row.pan)).toBeCloseTo(row.intent, VECTOR_DIGITS);
      expectFrame(corePanGains(1, corePanIntent(row.pan)), row.gains);
    }
  });

  it('carries the frozen stereo and anti-phase frames (trackFaderStereo, trackFaderAntiphase)', () => {
    expect(V.trackFaderStereo.rows.length).toBe(4);
    for (const row of V.trackFaderStereo.rows) expectFrame(faded(row.in, row.pan), row.out);
    expect(V.trackFaderAntiphase.rows.length).toBe(3);
    for (const row of V.trackFaderAntiphase.rows) {
      const out = faded(row.in, row.pan);
      expectFrame(out, row.out);
      // Hard right keeps the right channel, so the mono sum is not silence (a StereoPannerNode gave 0 here).
      expect(out[0] + out[1]).toBeCloseTo(row.monoSum, VECTOR_DIGITS);
    }
  });

  it('carries the eight frozen frames at each pan (frames)', () => {
    expect(V.frames.pans.map(p => p.pan)).toEqual([-1, 0, 0.5, 1]);
    for (const p of V.frames.pans) {
      V.frames.input.forEach((frame, i) => expectFrame(faded(frame, p.pan), p.trackFader[i]));
    }
  });

  it('snaps |pan| <= 0.005 to centre and clamps (no -3 dB jump near centre)', () => {
    expect(corePanIntent(0.001)).toBe(0);
    expect(corePanIntent(-0.005)).toBe(0);
    expect(corePanIntent(0.25)).toBe(0.25);
    expect(corePanIntent(5)).toBe(1);
    expect(corePanIntent(Number.NaN)).toBe(0);
    expect(corePanIntent(undefined)).toBe(0);
  });

  it('ramps over floor(0.05 * sampleRate) samples (ramp: 2400, 2205, 1102)', () => {
    expect(V.ramp.rows.map(row => [row.rate, row.steps])).toEqual([[48000, 2400], [44100, 2205], [22050, 1102]]);
    for (const row of V.ramp.rows) expect(faderRampSeconds(row.rate) * row.rate).toBeCloseTo(row.steps, 9);
  });

  it('builds a per-channel graph that up-mixes mono to dual mono', () => {
    const { ctx, links } = mockCtx();
    const f = createCoreFader(ctx);
    expect(f.input.channelCount).toBe(2);
    expect(f.input.channelCountMode).toBe('explicit');
    expect(f.input.channelInterpretation).toBe('speakers');
    const ids = f.nodes.map(x => (x as unknown as { id: string }).id);
    expect(links).toEqual([
      [ids[0], ids[1], undefined, undefined],
      [ids[1], ids[2], 0, undefined],
      [ids[1], ids[3], 1, undefined],
      [ids[2], ids[4], 0, 0],
      [ids[3], ids[4], 0, 1],
      [ids[4], ids[5], undefined, undefined],
    ]);
    // Core meters a track after its fader and before mute: the tap is the merger, the gate comes after it.
    expect(f.tap).toBe(f.nodes[4]);
    expect(f.output).toBe(f.gate);
  });

  it('steps on first mix, ramps on change, ignores an equal target; mute and solo gate after the fader', () => {
    const { ctx, calls } = mockCtx();
    const f = createCoreFader(ctx);
    const name = (n: unknown) => `gain${(n as { id: string }).id.replace('gain', '')}`;
    const L = name(f.left), R = name(f.right), G = name(f.gate);
    const sets = (p: string) => calls.filter(c => c[0] === `${p}.set`).map(c => c[1]);
    calls.length = 0;
    setCoreFader(ctx, f, 1, 1, true, true);
    expect([sets(L), sets(R), sets(G)]).toEqual([[0], [2], [1]]);
    expect(calls.some(c => c[0].endsWith('.ramp'))).toBe(false);

    calls.length = 0;
    setCoreFader(ctx, f, 0.5, 0, true);
    const ramps = calls.filter(c => c[0].endsWith('.ramp'));
    expect(ramps.map(c => c[1])).toEqual([0.5, 0.5]);
    expect(ramps.map(c => c[2])).toEqual([2 + 0.05, 2 + 0.05]);
    // Each begins at a value that is named, never at one that is held.
    expect([sets(L), sets(R)]).toEqual([[0], [2]]);
    expect(calls.some(c => c[0].endsWith('.hold'))).toBe(false);
    expect(sets(G)).toEqual([]);

    calls.length = 0;
    setCoreFader(ctx, f, 0.5, 0.004, true);
    expect(calls).toEqual([]);

    // Mute: only the gate steps; the fader (and the meter tap before the gate) keeps its value.
    setCoreFader(ctx, f, 0.5, 0, false);
    expect(calls.map(c => c[0]).filter(n => n.endsWith('.set') || n.endsWith('.ramp'))).toEqual([`${G}.set`]);
    expect(sets(G)).toEqual([0]);
    // A volume change while muted still ramps the fader, as Core's fader keeps running unheard.
    calls.length = 0;
    setCoreFader(ctx, f, 0.25, 0, false);
    expect(calls.filter(c => c[0].endsWith('.ramp')).map(c => c[1])).toEqual([0.25, 0.25]);
    expect(sets(G)).toEqual([]);
    calls.length = 0;
    setCoreFader(ctx, f, 0.25, 0, true);
    expect(sets(G)).toEqual([1]);
    expect(calls.some(c => c[0].endsWith('.ramp'))).toBe(false);
  });

  it('frozen stems mix with the Core fader, not a StereoPannerNode', () => {
    const { ctx, calls, counts } = mockCtx();
    const playback = new BrowserFreezePlayback();
    const buffer = { duration: 2 } as unknown as AudioBuffer;
    const tracks = new Map<string, TrackControlState>([
      ['t1', { volume: 1, pan: 1, muted: false, solo: false } as unknown as TrackControlState],
    ]);
    playback.launch(ctx, new Map([['t1', { freezeId: 'f1', buffer }]]), tracks, () => ({ id: 'bus' }) as unknown as AudioNode, 0, 0, 120);
    expect(counts.stereoPanners).toBe(0);
    // Hard right: left 0, right x2 (Core), where StereoPanner folded left into right; the gate opens.
    expect(calls.filter(c => c[0].endsWith('.set')).map(c => c[1])).toEqual([0, 2, 1]);
  });
});
