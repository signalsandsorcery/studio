/**
 * Pure zero-Node MIDI pitch, velocity, and channel clamping helpers shared across
 * Electron MIDI validation and Web Lab audio playback.
 */

export const MIDI_PITCH_MIN = 0;
export const MIDI_PITCH_MAX = 127;
export const MIDI_VEL_MIN = 1;
export const MIDI_VEL_MAX = 127;
export const MIDI_CHANNEL_MIN = 0;
export const MIDI_CHANNEL_MAX = 15;

export function clampMidiPitch(
  raw: number,
  roundFn: (n: number) => number = Math.round,
): number {
  return Math.max(MIDI_PITCH_MIN, Math.min(MIDI_PITCH_MAX, roundFn(raw)));
}

export function clampMidiVelocity(raw: number): number {
  return Math.max(MIDI_VEL_MIN, Math.min(MIDI_VEL_MAX, Math.floor(raw)));
}

export function clampMidiChannel(raw: number): number {
  return Math.max(MIDI_CHANNEL_MIN, Math.min(MIDI_CHANNEL_MAX, Math.floor(raw)));
}

export function normalizeMidiVelocityUnit(raw: number): number {
  const unit = raw > 1 ? raw / MIDI_VEL_MAX : raw;
  return Math.max(0.05, Math.min(1, unit));
}
