/** The voice that sounds a drawn note: one at a time, short, never late, beside the scene's own voices. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as control from '../browserGrimoireControl';
import * as sampler from '../browserGrimoireSampler';
import { BrowserAudioEngine } from '../browserAudioEngine';
import { BrowserNoteAudition, type AuditionRequest } from '../browserNoteAudition';
import { createCoreFader } from '../browserCoreFader';

type Event = [string, number, number];
interface FakeGain { events: Event[]; links: unknown[]; gain: AudioParam; connect(to: unknown): void; disconnect(): void }

function fakeContext() {
  const gains: FakeGain[] = [];
  const plain = () => ({ connect: jest.fn(), disconnect: jest.fn() });
  const createGain = () => {
    const events: Event[] = [];
    const node: FakeGain = {
      events, links: [],
      gain: {
        value: 1,
        cancelScheduledValues: (t: number) => { events.push(['cancel', 0, t]); },
        setValueAtTime: (v: number, t: number) => { events.push(['set', v, t]); },
        linearRampToValueAtTime: (v: number, t: number) => { events.push(['ramp', v, t]); },
      } as unknown as AudioParam,
      connect: (to) => { node.links.push(to); },
      disconnect: () => { node.links.length = 0; },
    };
    gains.push(node);
    return node;
  };
  const ctx = {
    state: 'running', currentTime: 1, sampleRate: 48000, resume: jest.fn(async () => undefined),
    createGain, createChannelSplitter: plain, createChannelMerger: plain,
  } as unknown as AudioContext;
  return { ctx, gains };
}

const track = { pluginId: 'synth', volume: 0.5, pan: 0, muted: false, solo: false, presetId: 'lead-bright-square' };

describe('the worklet voice of a drawn note', () => {
  let opened: Array<{ messages: Array<{ type: string; notes?: Array<{ key: number; frame: number; end: number }> }>; closed: boolean }>;
  let gates: () => FakeGain[];
  let request: (pitch: number) => AuditionRequest;
  const bus = { name: 'bus' } as unknown as AudioNode;

  beforeEach(() => {
    jest.useFakeTimers();
    opened = [];
    const { ctx, gains } = fakeContext();
    gates = () => gains.filter((gain) => gain.links.includes(bus));
    jest.spyOn(control, 'usesGrimoire').mockReturnValue(true);
    jest.spyOn(sampler, 'trackVoiceId').mockImplementation(async (t) => t.presetId!);
    jest.spyOn(sampler, 'openTrackVoice').mockImplementation(async () => {
      const voice = { messages: [] as (typeof opened)[number]['messages'], closed: false };
      opened.push(voice);
      return {
        node: { port: { postMessage: (m: (typeof voice.messages)[number]) => { voice.messages.push(m); } } } as unknown as AudioWorkletNode,
        fader: createCoreFader(ctx), close: () => { voice.closed = true; },
      };
    });
    request = (pitch) => ({ ctx, bus, track, effects: null, note: { pitch, velocity: 0.8, seconds: 4 }, playWithoutGrimoire: jest.fn() });
  });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  it('holds a long note for half a second, and its gate is shut within a second', async () => {
    await new BrowserNoteAudition().play(request(64));
    const { notes } = opened[0].messages.find((m) => m.type === 'notes')!;
    expect(notes![0]).toMatchObject({ key: 64, end: notes![0].frame + 24000 });
    expect(gates()).toHaveLength(1);
    const [type, value, at] = gates()[0].events.at(-1)!;
    expect([type, value]).toEqual(['ramp', 0]);
    expect(at - 1).toBeLessThan(1);
  });

  it('uses one voice for notes drawn in a row, each ending the one before, and lets it go when no more come', async () => {
    const audition = new BrowserNoteAudition();
    await audition.play(request(64));
    await audition.play(request(67));
    expect(opened).toHaveLength(1);
    expect(opened[0].messages.map((m) => m.type)).toEqual(['reset', 'notes', 'reset', 'notes']);
    expect(gates()).toHaveLength(1);
    expect(opened[0].closed).toBe(false);
    jest.advanceTimersByTime(20_000);
    expect(opened[0].closed).toBe(true);
  });

  it('plays only the last of two notes when the sound is still loading', async () => {
    const audition = new BrowserNoteAudition();
    await Promise.all([audition.play(request(64)), audition.play(request(67))]);
    const played = opened.flatMap((voice) => voice.messages.flatMap((m) => m.notes ?? [])).map((n) => n.key);
    expect(played).toEqual([67]);
    expect(opened.filter((voice) => !voice.closed)).toHaveLength(1);
  });

  it('does not play a note whose sound came too late', async () => {
    const now = jest.spyOn(performance, 'now');
    now.mockReturnValueOnce(0).mockReturnValue(1500);
    await new BrowserNoteAudition().play(request(64));
    expect(opened[0].messages).toEqual([]);
  });
});

describe('which tracks sound a drawn note', () => {
  afterEach(() => { jest.restoreAllMocks(); });

  it('one that is heard, also while another alternative has the turn; not a muted one, nor one beside a solo', async () => {
    const play = jest.spyOn(BrowserNoteAudition.prototype, 'play').mockResolvedValue(undefined);
    const engine = new BrowserAudioEngine() as unknown as {
      ensureContext(): unknown; mixer: { busInput(id: string): unknown; trackInput: unknown }; tracks: Map<string, unknown>;
      auditionNote: BrowserAudioEngine['auditionNote'];
    };
    engine.ensureContext = () => ({});
    // The panel's bus, not the track's input: that one is shut while the track waits.
    engine.mixer.busInput = (id) => `bus of ${id}`;
    engine.mixer.trackInput = () => { throw Error('the gate of the turns'); };
    const heard = async (id: string) => { play.mockClear(); await engine.auditionNote(id, 60, 100, 200); return play.mock.calls.length; };
    engine.tracks = new Map<string, unknown>([['a', { ...track }], ['waiting', { ...track, altGroupId: 'g', altOrder: 1 }], ['off', { ...track, muted: true }]]);
    expect([await heard('a'), await heard('waiting'), await heard('off')]).toEqual([1, 1, 0]);
    engine.tracks.set('solo', { ...track, solo: true });
    expect([await heard('a'), await heard('solo')]).toEqual([0, 1]);
    expect(play.mock.calls[0][0]).toMatchObject({ bus: 'bus of synth', note: { pitch: 60, seconds: 0.2 } });
    await expect(engine.auditionNote('gone', 60, 100, 200)).rejects.toThrow('unknown track');
  });
});
