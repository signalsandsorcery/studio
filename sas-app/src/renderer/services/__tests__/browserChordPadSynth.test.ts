import { describe, it, expect, jest } from '@jest/globals';
import { BrowserAudioEngine } from '../browserAudioEngine';
import {
  midiToFreq,
  parseChordSymbolToMidi,
  scheduleChordPad,
} from '../browserChordPadSynth';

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

  it('returns 0 cleanly when AudioContext is absent', () => {
    expect(
      scheduleChordPad({
        ctx: null,
        out: null,
        chordSymbol: 'C:maj',
        when: 0,
        durationSec: 2,
        trackSource: () => {},
      }),
    ).toBe(0);
  });

  it('schedules chord pad on bar boundaries in BrowserAudioEngine and cleans up on stop()', async () => {
    const { ctx, oscNodes } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx as unknown as AudioContext);

    // Without chords: only kick sine oscillator is created at step 0
    await engine.play();
    expect(oscNodes.filter((o) => o.type === 'triangle').length).toBe(0);
    engine.stop();

    // With chords but 0 tracks: playback stays silent (0 chord pad oscillators)
    expect(engine.setChordProgression(['C:maj', 'A:min', 'F:maj', 'G:maj'])).toEqual({
      success: true,
      count: 4,
    });
    await engine.play();
    expect(oscNodes.filter((o) => o.type === 'triangle').length).toBe(0);
    engine.stop();

    // With chords and at least 1 track: schedules 3 triangle oscillators for C:maj at bar 0
    engine.syncTracks([{ id: 'trk-pad-1', role: 'chords', volume: 0.8, pan: 0, muted: false, solo: false }]);
    await engine.play();
    const padOscs = oscNodes.filter((o) => o.type === 'triangle');
    expect(padOscs.length).toBe(3);
    expect(padOscs[0].frequency.setValueAtTime).toHaveBeenCalledWith(midiToFreq(48), expect.any(Number));
    expect(padOscs[1].frequency.setValueAtTime).toHaveBeenCalledWith(midiToFreq(52), expect.any(Number));
    expect(padOscs[2].frequency.setValueAtTime).toHaveBeenCalledWith(midiToFreq(55), expect.any(Number));

    // Stop immediately stops & disconnects all pad oscillators
    engine.stop();
    for (const osc of padOscs) {
      expect(osc.stop).toHaveBeenCalledWith(0);
      expect(osc.disconnect).toHaveBeenCalled();
    }
  });
});
