import { describe, it, expect } from '@jest/globals';
import {
  MIDI_CHANNEL_MAX,
  MIDI_CHANNEL_MIN,
  MIDI_PITCH_MAX,
  MIDI_PITCH_MIN,
  MIDI_VEL_MAX,
  MIDI_VEL_MIN,
  clampMidiChannel,
  clampMidiPitch,
  clampMidiVelocity,
  normalizeMidiVelocityUnit,
} from '../midi-clamp';

describe('midi-clamp shared helpers', () => {
  it('clamps MIDI pitch to [0, 127] with configurable rounding', () => {
    expect(clampMidiPitch(60.4)).toBe(60);
    expect(clampMidiPitch(60.6)).toBe(61);
    expect(clampMidiPitch(60.9, Math.floor)).toBe(60);
    expect(clampMidiPitch(-12)).toBe(MIDI_PITCH_MIN);
    expect(clampMidiPitch(200)).toBe(MIDI_PITCH_MAX);
  });

  it('clamps MIDI velocity to [1, 127] and channel to [0, 15]', () => {
    expect(clampMidiVelocity(0)).toBe(MIDI_VEL_MIN);
    expect(clampMidiVelocity(64.8)).toBe(64);
    expect(clampMidiVelocity(999)).toBe(MIDI_VEL_MAX);

    expect(clampMidiChannel(-1)).toBe(MIDI_CHANNEL_MIN);
    expect(clampMidiChannel(3.9)).toBe(3);
    expect(clampMidiChannel(30)).toBe(MIDI_CHANNEL_MAX);
  });

  it('normalizes both 0..1 and 0..127 velocities to [0.05, 1]', () => {
    expect(normalizeMidiVelocityUnit(0)).toBe(0.05);
    expect(normalizeMidiVelocityUnit(0.5)).toBe(0.5);
    expect(normalizeMidiVelocityUnit(127)).toBe(1);
    expect(normalizeMidiVelocityUnit(63.5)).toBeCloseTo(0.5, 4);
    expect(normalizeMidiVelocityUnit(500)).toBe(1);
  });
});
