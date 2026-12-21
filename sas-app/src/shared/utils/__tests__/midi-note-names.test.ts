import fs from 'node:fs';
import path from 'node:path';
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

  it('keeps midi-prompt-context and crossfade-inpaint on the single shared helper', () => {
    const crossfadePath = path.resolve(__dirname, '../../transition/crossfade-inpaint.ts');
    const promptCtxPath = path.resolve(__dirname, '../../../main/services/midi-prompt-context.ts');
    const crossfadeSrc = fs.readFileSync(crossfadePath, 'utf8');
    const promptCtxSrc = fs.readFileSync(promptCtxPath, 'utf8');

    expect(crossfadeSrc).toContain("from '../utils/midi-note-names'");
    expect(promptCtxSrc).toContain("from '../../shared/utils/midi-note-names'");

    const anchors: Array<[number, string]> = [
      [48, 'C3'],
      [60, 'C4'],
      [64, 'E4'],
      [67, 'G4'],
      [69, 'A4'],
      [71, 'B4'],
      [72, 'C5'],
    ];
    for (const [midi, name] of anchors) {
      expect(midiToNoteName(midi)).toBe(name);
    }
  });
});
