/**
 * Pure zero-Node MIDI note-number to scientific pitch-name helpers shared across
 * Electron prompt context, transition inpainting, and Web Lab tools.
 */

export const SHARP_NOTE_NAMES = [
  'C',
  'C#',
  'D',
  'D#',
  'E',
  'F',
  'F#',
  'G',
  'G#',
  'A',
  'A#',
  'B',
] as const;

export function midiToPitchClassName(midi: number): string {
  const idx = ((Math.floor(midi) % 12) + 12) % 12;
  return SHARP_NOTE_NAMES[idx];
}

export function midiToNoteName(midi: number): string {
  const octave = Math.floor(midi / 12) - 1;
  return `${midiToPitchClassName(midi)}${octave}`;
}
