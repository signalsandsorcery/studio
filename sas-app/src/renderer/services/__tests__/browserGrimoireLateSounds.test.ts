/** A server that does not answer must not hold the tracks that have their sound. */
import type { TrackControlState } from '../browserAudioEngine';
import { BrowserSamplers } from '../browserGrimoireSampler';

jest.mock('../browserGrimoireControl', () => ({
  ...jest.requireActual('../browserGrimoireControl'), usesGrimoire: () => true, grimoireModule: async () => ({}),
}));
jest.mock('../browserSamplePackCache', () => ({
  fetchAndCacheSamplePack: jest.fn(async () => ({ ok: true, bytes: new Uint8Array([1, 2, 3, 4]) })),
}));

const param = () => ({ value: 1, cancelScheduledValues: jest.fn(), setValueAtTime: jest.fn(), linearRampToValueAtTime: jest.fn() });
const node = () => ({ gain: param(), connect: jest.fn(), disconnect: jest.fn() });
const ctx = {
  sampleRate: 48000, currentTime: 0, audioWorklet: { addModule: async () => undefined },
  createGain: node, createChannelSplitter: node, createChannelMerger: node,
} as unknown as AudioContext;
/** The worklet: it is ready at once and prepares every plan. */
class Voice {
  connect = jest.fn();
  disconnect = jest.fn();
  port = {
    onmessage: null as ((e: { data: object }) => void) | null, close: jest.fn(),
    postMessage: (sent: { type: string; revision?: number }) => {
      if (sent.type === 'plan') queueMicrotask(() => this.port.onmessage?.({ data: { type: 'prepared', revision: sent.revision, ok: true } }));
    },
  };
  constructor() { queueMicrotask(() => queueMicrotask(() => this.port.onmessage?.({ data: { type: 'ready', transport: 1 } }))); }
}

const track = (plugin: string): TrackControlState => ({
  pluginId: `@signalsandsorcery/${plugin}-generator`, volume: 1, pan: 0, muted: false, solo: false,
  midiNotes: [{ pitch: 40, startBeat: 0, durationBeats: 1, velocity: 1 }],
}) as TrackControlState;
const pack = {
  packId: 'kit', category: 'drums', format: 'wav', byteSize: 4, sha256: 'a'.repeat(64), baseUrl: '/studio/sampler/',
  slices: { 'kick-1': { offsetBytes: 0, lengthBytes: 4, label: 'kick' } },
};

it('starts the bass while the drums still wait, names the drums, and lets them join when their sounds come', async () => {
  let answer: (reply: object) => void = () => undefined;
  Object.assign(globalThis, { AudioWorkletNode: Voice, fetch: jest.fn(() => new Promise((resolve) => { answer = resolve; })) });
  AbortSignal.timeout ??= () => new AbortController().signal;
  const samplers = new BrowserSamplers();
  const joined = jest.fn();
  samplers.onSoundsLoaded = joined;
  const play = (tracks: Record<string, TrackControlState>) =>
    samplers.prepare(ctx, new Map(Object.entries(tracks)), () => null, 120, 4, 1, false, () => undefined);

  await expect(play({ bass: track('bass'), drums: track('drum') })).resolves.toBeInstanceOf(Function);
  expect(samplers.failedVoices()).toEqual([
    { trackId: 'drums', error: expect.stringContaining('could not be downloaded') as string },
  ]);

  // Nothing else to play: this one waits for its sounds.
  let started = false;
  const alone = play({ drums: track('drum') }).then(() => { started = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(started).toBe(false);
  expect(joined).not.toHaveBeenCalled();

  answer({ ok: true, json: async () => ({ packs: [pack] }) });
  await alone;
  expect(joined).toHaveBeenCalledTimes(1);
  expect(samplers.failedVoices()).toEqual([]);
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);

  await play({ bass: track('bass'), drums: track('drum') });
  expect(samplers.failedVoices()).toEqual([]);
});
