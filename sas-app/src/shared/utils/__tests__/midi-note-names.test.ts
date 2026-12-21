import { describe, it, expect } from '@jest/globals';
import {
  SHARP_NOTE_NAMES,
  midiToNoteName,
  midiToPitchClassName,
} from '../midi-note-names';

describe('midi-note-names shared helpers', () => {
  it('exposes the 12 chromatic sharp note names', () => {
    expect(SHARP_NOTE_NAMES).toEqual(['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']);
  });

  it('converts MIDI numbers to scientific pitch names using C4=60 convention', () => {
    expect(midiToNoteName(0)).toBe('C-1');
    expect(midiToNoteName(60)).toBe('C4');
    expect(midiToNoteName(61)).toBe('C#4');
    expect(midiToNoteName(69)).toBe('A4');
    expect(midiToNoteName(127)).toBe('G9');
  });

  it('resolves pitch class names cleanly across octaves and negative inputs', () => {
    expect(midiToPitchClassName(60)).toBe('C');
    expect(midiToPitchClassName(66)).toBe('F#');
    expect(midiToPitchClassName(-1)).toBe('B');
  });
});
