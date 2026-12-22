/**
 * A scene an agent creates (scene_create) has no key until it is described. The scene factory chose the next
 * scene's key from every previous scene's key and threw on such a scene, so the musician's Add Scene did nothing.
 */

import { describe, it, expect } from '@jest/globals';
import { createScene, type Scene } from '../LoopProject';

const keyless = (position: number): Scene => {
  const scene = createScene('Agent scene', position, 'p1');
  return { ...scene, chordProgression: { ...scene.chordProgression, key: null, chords: [] } } as unknown as Scene;
};

describe('LoopProject createScene beside a scene with no key', () => {
  it('chooses a key from the scenes that have one', () => {
    const first = createScene('First', 0, 'p1');
    // Many draws: the choice is random, and 45% of them repeat the most recent key.
    for (let draw = 0; draw < 50; draw++) {
      const next = createScene('Next', 2, 'p1', [first, keyless(1)]);
      expect(next.chordProgression.key.tonic).toMatch(/^[A-G][#b]?$/);
      expect(['major', 'minor']).toContain(next.chordProgression.key.mode);
      expect(next.chordProgression.chords).toHaveLength(16);
    }
  });

  it('chooses a key when no previous scene has one', () => {
    const next = createScene('Next', 1, 'p1', [keyless(0)]);
    expect(next.chordProgression.key.tonic).toMatch(/^[A-G][#b]?$/);
    expect(next.chordProgression.chords).toHaveLength(16);
  });
});
