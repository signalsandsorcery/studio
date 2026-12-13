/**
 * LoopProject factory — time-signature threading (Migration 078, renderer
 * twin of the main-process createScene inheritance):
 *   - createScene gains an optional timeSignature param defaulting '4/4'
 *   - the random seed progression generalizes to Array(slotsPerBar)-per-chord
 *     over 4 bars; 4/4 must emit the EXACT legacy 16-entry shape (pinned),
 *     6/8 emits 24 entries.
 */

import { describe, it, expect } from '@jest/globals';
import { createScene } from '../LoopProject';

describe('LoopProject createScene — meter param + seed grid shape', () => {
  it('defaults to 4/4 when the param is omitted (legacy call shape)', () => {
    const scene = createScene('Plain', 0, 'p1');
    expect(scene.timeSignature).toBe('4/4');
  });

  it('carries an explicit meter onto the scene model', () => {
    const scene = createScene('Waltz', 0, 'p1', undefined, '3/4');
    expect(scene.timeSignature).toBe('3/4');
  });

  it('falls back to 4/4 for an unparseable meter', () => {
    const scene = createScene('Bad', 0, 'p1', undefined, 'waltz');
    expect(scene.timeSignature).toBe('4/4');
  });

  it('4/4 seed progression is the EXACT legacy shape: 16 entries, 4 identical per bar (pinned)', () => {
    const scene = createScene('FourFour', 0, 'p1');
    const chords = scene.chordProgression.chords;

    expect(chords).toHaveLength(16);
    for (let bar = 0; bar < 4; bar++) {
      const barChords = chords.slice(bar * 4, bar * 4 + 4);
      for (const c of barChords) {
        expect(c).toBe(barChords[0]); // same "Root:quality" string per bar
      }
      expect(barChords[0]).toMatch(/^[A-G]#?:.+$/);
    }
  });

  it('6/8 seed progression emits 24 entries — 6 identical slots per bar', () => {
    const scene = createScene('SixEight', 0, 'p1', undefined, '6/8');
    const chords = scene.chordProgression.chords;

    expect(chords).toHaveLength(24);
    for (let bar = 0; bar < 4; bar++) {
      const barChords = chords.slice(bar * 6, bar * 6 + 6);
      for (const c of barChords) {
        expect(c).toBe(barChords[0]);
      }
    }
  });

  it('3/4 seed progression emits 12 entries — 3 identical slots per bar', () => {
    const scene = createScene('Waltz', 0, 'p1', undefined, '3/4');
    expect(scene.chordProgression.chords).toHaveLength(12);
  });
});
