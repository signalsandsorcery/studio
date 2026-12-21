import {
  WEB_SYNTH_CATEGORIES,
  WEB_SYNTH_PRESETS,
  getWebSynthPresetById,
  getWebSynthPresetCategories,
  getWebSynthPresets,
  resolveDefaultWebSynthPreset,
} from '../../../shared/audio/webSynthPresets';
import {
  auditionWebSynthPreset,
  playWebSynthChord,
  playWebSynthNote,
} from '../browserPolySynth';

function makeMockAudioContext() {
  const createdOscs: Array<{ type: string; start: jest.Mock; stop: jest.Mock }> = [];
  const makeParam = () => ({
    value: 0,
    setValueAtTime: jest.fn(),
    linearRampToValueAtTime: jest.fn(),
    exponentialRampToValueAtTime: jest.fn(),
  });
  const ctx = {
    currentTime: 0,
    destination: {},
    createOscillator: jest.fn(() => {
      const osc = {
        type: 'sine',
        frequency: makeParam(),
        detune: makeParam(),
        connect: jest.fn(),
        disconnect: jest.fn(),
        start: jest.fn(),
        stop: jest.fn(),
        onended: null,
      };
      createdOscs.push(osc);
      return osc;
    }),
    createBiquadFilter: jest.fn(() => ({
      type: 'lowpass',
      frequency: makeParam(),
      Q: makeParam(),
      connect: jest.fn(),
      disconnect: jest.fn(),
    })),
    createGain: jest.fn(() => ({
      gain: makeParam(),
      connect: jest.fn(),
      disconnect: jest.fn(),
    })),
  };
  return { ctx: ctx as unknown as AudioContext, out: {} as AudioNode, createdOscs };
}

describe('webSynthPresets & browserPolySynth (Option 2)', () => {
  test('provides 18 distinct presets across all 6 generator categories', () => {
    expect(getWebSynthPresetCategories()).toEqual([...WEB_SYNTH_CATEGORIES]);
    expect(WEB_SYNTH_PRESETS.length).toBe(18);
    const ids = new Set(WEB_SYNTH_PRESETS.map((p) => p.id));
    expect(ids.size).toBe(18);
    for (const cat of WEB_SYNTH_CATEGORIES) {
      expect(getWebSynthPresets(cat).length).toBe(3);
    }
  });

  test('resolves sensible default presets for every generator plugin/role', () => {
    expect(resolveDefaultWebSynthPreset('@signalsandsorcery/bass-generator').category).toBe('bass');
    expect(resolveDefaultWebSynthPreset('@signalsandsorcery/arp-generator').category).toBe('arp');
    expect(resolveDefaultWebSynthPreset('@signalsandsorcery/ensemble-generator').category).toBe('ensemble');
    expect(resolveDefaultWebSynthPreset('@signalsandsorcery/pad-generator').category).toBe('pad');
    expect(resolveDefaultWebSynthPreset('@signalsandsorcery/instrument-plugin').category).toBe('keys');
    expect(resolveDefaultWebSynthPreset('@signalsandsorcery/synth-generator').category).toBe('lead');
  });

  test('playWebSynthNote schedules dual oscillators + optional vibrato LFO cleanly', () => {
    const { ctx, out, createdOscs } = makeMockAudioContext();
    const lead = getWebSynthPresetById('lead-analog-saw')!;
    const count = playWebSynthNote({
      ctx,
      out,
      preset: lead,
      midiNote: 60,
      when: 0.1,
      durationSec: 0.5,
    });
    expect(count).toBe(1);
    // osc1 + osc2 + vibrato LFO
    expect(createdOscs.length).toBe(3);
    expect(createdOscs[0].start).toHaveBeenCalledWith(0.1);
    expect(createdOscs[1].start).toHaveBeenCalledWith(0.1);
  });

  test('playWebSynthChord schedules polyphonic voices and auditionWebSynthPreset plays bass note vs chord', () => {
    const { ctx, out, createdOscs } = makeMockAudioContext();
    const pad = getWebSynthPresetById('pad-warm-analog')!;
    expect(
      playWebSynthChord({ ctx, out, preset: pad, midiNotes: [60, 64, 67], when: 0, durationSec: 0.6 }),
    ).toBe(3);
    expect(createdOscs.length).toBe(9); // 3 notes * (osc1 + osc2 + LFO)

    expect(auditionWebSynthPreset(ctx, out, 'bass-acid-saw')).toBe(1);
    expect(auditionWebSynthPreset(ctx, out, 'keys-warm-ep')).toBe(3);
  });
});
