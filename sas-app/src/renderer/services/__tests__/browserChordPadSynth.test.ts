import { describe, it, expect, jest } from '@jest/globals';
import { BrowserAudioEngine } from '../browserAudioEngine';
import { midiToFreq, parseChordSymbolToMidi } from '../browserChordPadSynth';

function createMockCtx() {
  const oscNodes: Array<{
    type: string;
    frequency: { setValueAtTime: jest.Mock; exponentialRampToValueAtTime: jest.Mock };
    detune: { setValueAtTime: jest.Mock };
    start: jest.Mock;
    stop: jest.Mock;
    disconnect: jest.Mock;
  }> = [];

  const ctx = {
    state: 'running' as AudioContextState,
    sampleRate: 48000,
    currentTime: 0,
    destination: { id: 'dest' },
    resume: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
    createGain: () => ({
      gain: {
        value: 1,
        setValueAtTime: jest.fn(),
        exponentialRampToValueAtTime: jest.fn(),
      },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
    createStereoPanner: () => ({
      pan: { value: 0, setValueAtTime: jest.fn() },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
    createChannelSplitter: () => ({ connect: jest.fn(), disconnect: jest.fn() }),
    createAnalyser: () => ({
      fftSize: 256,
      getFloatTimeDomainData: jest.fn(),
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
    createBuffer: () => ({ getChannelData: () => new Float32Array(12000) }),
    createOscillator: () => {
      const osc = {
        type: 'sine',
        frequency: {
          setValueAtTime: jest.fn(),
          exponentialRampToValueAtTime: jest.fn(),
        },
        detune: { setValueAtTime: jest.fn() },
        connect: jest.fn(),
        disconnect: jest.fn(),
        start: jest.fn(),
        stop: jest.fn(),
        onended: null as (() => void) | null,
      };
      oscNodes.push(osc);
      return osc;
    },
    createBufferSource: () => ({
      buffer: null,
      connect: jest.fn(),
      disconnect: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
      onended: null,
    }),
    createBiquadFilter: () => ({
      type: 'lowpass',
      frequency: { value: 350, setValueAtTime: jest.fn() },
      Q: { value: 1 },
      gain: { value: 0 },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
  };

  return { ctx, oscNodes };
}

describe('browserChordPadSynth', () => {
  it('parses chord symbols into MIDI notes and frequencies', () => {
    expect(parseChordSymbolToMidi('C:maj')).toEqual([48, 52, 55]);
    expect(parseChordSymbolToMidi('A:min')).toEqual([57, 60, 64]);
    expect(parseChordSymbolToMidi('F:maj')).toEqual([53, 57, 60]);
    expect(parseChordSymbolToMidi('G:maj')).toEqual([55, 59, 62]);
    expect(parseChordSymbolToMidi('Dm7')).toEqual([50, 53, 57, 60]);
    expect(parseChordSymbolToMidi('Fmaj7')).toEqual([53, 57, 60, 64]);
    expect(parseChordSymbolToMidi('N')).toEqual([]);
    expect(parseChordSymbolToMidi('')).toEqual([]);
    expect(midiToFreq(69)).toBeCloseTo(440, 5);
  });

  it('Play creates no pad voice: a scene with chords and a chords track that has no notes stays silent', async () => {
    const { ctx, oscNodes } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx as unknown as AudioContext);
    const padVoices = (): number => oscNodes.filter((o) => o.type === 'triangle').length;

    // No chords, no tracks.
    await engine.play();
    expect(padVoices()).toBe(0);
    engine.stop();

    // The scene's chords are set, with no tracks.
    expect(engine.setChordProgression(['C:maj', 'A:min', 'F:maj', 'G:maj'])).toEqual({ success: true, count: 4 });
    await engine.play();
    expect(padVoices()).toBe(0);
    engine.stop();

    // A chords track is there but nothing was written on it. The engine plays what is written and adds no
    // sound of its own.
    engine.syncTracks([{ id: 'trk-pad-1', role: 'chords', volume: 0.8, pan: 0, muted: false, solo: false }]);
    await engine.play();
    expect(padVoices()).toBe(0);
    engine.stop();
  });
});
