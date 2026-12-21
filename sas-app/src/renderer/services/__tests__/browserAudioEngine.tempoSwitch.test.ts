import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { BrowserAudioEngine } from '../browserAudioEngine';

function createSchedulerMockCtx() {
  const scheduledTimes: number[] = [];
  const oscEvents: Array<{ kind: 'drum' | 'chord'; start: number; stop: jest.Mock; disconnect: jest.Mock }> = [];

  const ctx = {
    state: 'running',
    currentTime: 0,
    sampleRate: 44100,
    destination: {},
    resume: jest.fn(async () => {
      ctx.state = 'running';
    }),
    close: jest.fn(async () => {
      ctx.state = 'closed';
    }),
    createGain: jest.fn(() => ({
      gain: {
        value: 1,
        setValueAtTime: jest.fn((_v: number, t: number) => {
          scheduledTimes.push(t);
        }),
        exponentialRampToValueAtTime: jest.fn((_v: number, t: number) => {
          scheduledTimes.push(t);
        }),
        linearRampToValueAtTime: jest.fn((_v: number, t: number) => {
          scheduledTimes.push(t);
        }),
      },
      connect: jest.fn(),
      disconnect: jest.fn(),
    })),
    createStereoPanner: jest.fn(() => ({
      pan: { value: 0, setValueAtTime: jest.fn() },
      connect: jest.fn(),
      disconnect: jest.fn(),
    })),
    createChannelSplitter: jest.fn(() => ({ connect: jest.fn(), disconnect: jest.fn() })),
    createAnalyser: jest.fn(() => ({ fftSize: 256, getFloatTimeDomainData: jest.fn() })),
    createBuffer: jest.fn((_c: number, len: number) => ({
      getChannelData: () => new Float32Array(len),
    })),
    createOscillator: jest.fn(() => {
      const rec = {
        kind: 'drum' as 'drum' | 'chord',
        start: 0,
        stop: jest.fn(),
        disconnect: jest.fn(),
      };
      const osc = {
        type: 'sine',
        frequency: {
          setValueAtTime: jest.fn((_v: number, t: number) => {
            scheduledTimes.push(t);
          }),
          exponentialRampToValueAtTime: jest.fn((_v: number, t: number) => {
            scheduledTimes.push(t);
          }),
        },
        connect: jest.fn(),
        disconnect: rec.disconnect,
        start: jest.fn((t = 0) => {
          rec.start = t;
          scheduledTimes.push(t);
        }),
        stop: rec.stop,
        onended: null as (() => void) | null,
      };
      // Heuristic: triangle oscillators come from chord pad synth
      Object.defineProperty(osc, 'type', {
        get: () => (rec.kind === 'chord' ? 'triangle' : 'sine'),
        set: (v: string) => {
          rec.kind = v === 'triangle' ? 'chord' : 'drum';
        },
      });
      oscEvents.push(rec);
      return osc;
    }),
    createBufferSource: jest.fn(() => ({
      buffer: null as unknown,
      connect: jest.fn(),
      disconnect: jest.fn(),
      start: jest.fn((t = 0) => {
        scheduledTimes.push(t);
      }),
      stop: jest.fn(),
      onended: null as (() => void) | null,
    })),
    createBiquadFilter: jest.fn(() => ({
      type: 'lowpass',
      Q: {
        value: 1,
        setValueAtTime: jest.fn(),
      },
      frequency: {
        setValueAtTime: jest.fn((_v: number, t: number) => {
          scheduledTimes.push(t);
        }),
        linearRampToValueAtTime: jest.fn(),
        exponentialRampToValueAtTime: jest.fn(),
      },
      connect: jest.fn(),
      disconnect: jest.fn(),
    })),
  };

  return { ctx, scheduledTimes, oscEvents };
}

describe('BrowserAudioEngine rapid tempo/bar/scene-switch scheduling', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('produces zero NaN/negative times across 120->140 BPM, 4->8->2 bars, seek, and background catch-up', async () => {
    const { ctx, scheduledTimes } = createSchedulerMockCtx();
    const engine = new BrowserAudioEngine(() => ctx as unknown as AudioContext);
    engine.syncTracks([
      { id: 'trk-1', pluginId: '@signalsandsorcery/drum-generator', role: 'kick', volume: 0.8, pan: 0 },
    ]);
    engine.setChordProgression(['Cm', 'Ab', 'Eb', 'Bb']);

    await engine.play();

    // Tempo 120 -> 140 -> invalid NaN/-10 ignored
    engine.setTempo(140);
    engine.setTempo(Number.NaN);
    engine.setTempo(-10);
    expect(engine.getState().bpm).toBe(140);

    // Rapid bar/time-sig changes: 4 -> 8 -> 2
    engine.setTimeSignature(8);
    ctx.currentTime = 0.25;
    jest.advanceTimersByTime(50);

    engine.setTimeSignature(2);
    engine.seek(15.5);
    ctx.currentTime = 0.5;
    jest.advanceTimersByTime(50);

    // Simulate background tab jump (+5.0s): should clamp nextStepTime instead of burst-scheduling 100+ past steps
    const countBeforeJump = scheduledTimes.length;
    ctx.currentTime = 5.5;
    jest.advanceTimersByTime(25);
    const addedDuringJump = scheduledTimes.length - countBeforeJump;
    expect(addedDuringJump).toBeLessThan(40);

    for (const t of scheduledTimes) {
      expect(Number.isFinite(t)).toBe(true);
      expect(t).toBeGreaterThanOrEqual(0);
    }

    engine.stop();
    engine.reset();
  });

  it('stops & disconnects old chord pad oscillators when switching scene chords mid-bar', async () => {
    const { ctx, oscEvents } = createSchedulerMockCtx();
    const engine = new BrowserAudioEngine(() => ctx as unknown as AudioContext);
    engine.syncTracks([
      { id: 'trk-1', pluginId: '@signalsandsorcery/drum-generator', role: 'kick', volume: 0.8, pan: 0 },
    ]);
    engine.setChordProgression(['Cm', 'Ab', 'Eb', 'Bb']);

    await engine.play();

    const chordOscsBeforeSwitch = oscEvents.filter((o) => o.kind === 'chord');
    expect(chordOscsBeforeSwitch.length).toBeGreaterThanOrEqual(1);

    // Switch scene chords mid-bar
    engine.setChordProgression(['Dm', 'G', 'C', 'Am']);

    for (const o of chordOscsBeforeSwitch) {
      expect(o.stop).toHaveBeenCalledWith(0);
      expect(o.disconnect).toHaveBeenCalled();
    }

    engine.stop();
    engine.reset();
  });
});
