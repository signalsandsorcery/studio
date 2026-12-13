/**
 * Unit tests for fills/midi-stutter — pure beat-grid note transforms.
 *
 * Properties under test:
 *   - stutterNotes tiles a window's leading slice `repeats` times.
 *   - reverseNotes mirrors note start-times within each window.
 *   - both are pure (input not mutated), deterministic, and produce legal
 *     (positive-duration) notes.
 */

import { stutterNotes, reverseNotes, type StutterNote } from '../midi-stutter';

function note(startBeat: number, durationBeats: number, pitch = 38, velocity = 100): StutterNote {
  return { pitch, startBeat, durationBeats, velocity };
}

describe('stutterNotes', () => {
  it('tiles a single leading-beat note 4× across a 1-beat window', () => {
    // One note at the very start of beat-window [0,1), stuttered ×4.
    const out = stutterNotes([note(0, 1, 42)], 1, 4);
    expect(out).toHaveLength(4);
    // Four copies at 0, 0.25, 0.5, 0.75 — each duration clamped to the 0.25 sub-slot.
    expect(out.map((n) => n.startBeat)).toEqual([0, 0.25, 0.5, 0.75]);
    for (const n of out) {
      expect(n.pitch).toBe(42);
      expect(n.velocity).toBe(100);
      expect(n.durationBeats).toBeCloseTo(0.25, 5);
    }
  });

  it('preserves notes per-window: a 2-window clip ratchets each window independently', () => {
    // Window 0: note at beat 0. Window 1: note at beat 1 (windowBeats=1).
    const out = stutterNotes([note(0, 1, 36), note(1, 1, 38)], 1, 2);
    // Each window contributes 2 ratchet copies → 4 total.
    expect(out).toHaveLength(4);
    expect(out.map((n) => n.startBeat)).toEqual([0, 0.5, 1, 1.5]);
    // Window-0 copies keep pitch 36; window-1 copies keep pitch 38.
    expect(out.filter((n) => n.pitch === 36)).toHaveLength(2);
    expect(out.filter((n) => n.pitch === 38)).toHaveLength(2);
  });

  it('drops notes in the trailing part of a window (they are replaced by repeats)', () => {
    // windowBeats=2, repeats=2 → leading slice is [0,1). The note at beat 1.5
    // is in the trailing half and must be replaced by the ratchet of the leader.
    const out = stutterNotes([note(0, 0.5, 36), note(1.5, 0.5, 50)], 2, 2);
    // Only the leader (pitch 36) gets tiled — twice.
    expect(out.every((n) => n.pitch === 36)).toBe(true);
    expect(out).toHaveLength(2);
    expect(out.map((n) => n.startBeat)).toEqual([0, 1]);
  });

  it('repeats=1 is identity (per window) — returns a copy of the notes', () => {
    const input = [note(0, 1, 36), note(2, 1, 38)];
    const out = stutterNotes(input, 1, 1);
    expect(out).toEqual(input);
    expect(out).not.toBe(input); // fresh array
  });

  it('does not mutate the input notes', () => {
    const input = [note(0, 1, 36)];
    const snapshot = JSON.parse(JSON.stringify(input));
    stutterNotes(input, 1, 4);
    expect(input).toEqual(snapshot);
  });

  it('returns notes unchanged for a non-positive windowBeats', () => {
    const input = [note(0, 1, 36)];
    expect(stutterNotes(input, 0, 4)).toEqual(input);
    expect(stutterNotes(input, -1, 4)).toEqual(input);
  });

  it('preserves channel when present', () => {
    const out = stutterNotes([{ pitch: 42, startBeat: 0, durationBeats: 1, velocity: 90, channel: 9 }], 1, 2);
    expect(out.every((n) => n.channel === 9)).toBe(true);
  });

  it('every output note has a positive duration', () => {
    const out = stutterNotes([note(0, 0.1, 36), note(0.4, 0.1, 38)], 1, 4);
    for (const n of out) expect(n.durationBeats).toBeGreaterThan(0);
  });
});

describe('reverseNotes', () => {
  it('mirrors a single note about the window center', () => {
    // Note at [0,1) within window [0,4) → reflected to [3,4).
    const out = reverseNotes([note(0, 1, 38)], 4);
    expect(out).toHaveLength(1);
    expect(out[0].startBeat).toBeCloseTo(3, 5);
    expect(out[0].durationBeats).toBeCloseTo(1, 5);
    expect(out[0].pitch).toBe(38);
  });

  it('reverses the order of two notes within a window', () => {
    // beats 0 and 3 (each dur 1) within window [0,4) → swap to 3 and 0.
    const out = reverseNotes([note(0, 1, 36), note(3, 1, 50)], 4);
    const byPitch = Object.fromEntries(out.map((n) => [n.pitch, n.startBeat]));
    expect(byPitch[36]).toBeCloseTo(3, 5); // the beat-0 note moves to beat 3
    expect(byPitch[50]).toBeCloseTo(0, 5); // the beat-3 note moves to beat 0
  });

  it('reverses each window independently (windowBeats=1 per beat)', () => {
    // Two beats, each a single note at its window start → each note maps to
    // the end of its own beat window (start + (1 - 0 - dur)).
    const out = reverseNotes([note(0, 0.25, 36), note(1, 0.25, 38)], 1);
    const byPitch = Object.fromEntries(out.map((n) => [n.pitch, n.startBeat]));
    expect(byPitch[36]).toBeCloseTo(0.75, 5);
    expect(byPitch[38]).toBeCloseTo(1.75, 5);
  });

  it('is an involution for window-aligned notes (reverse twice = identity)', () => {
    const input = [note(0, 1, 36), note(2, 1, 38), note(3, 0.5, 42)];
    const once = reverseNotes(input, 4);
    const twice = reverseNotes(once, 4);
    // Sorted comparison — reverse sorts by start beat.
    const norm = (ns: StutterNote[]): StutterNote[] =>
      [...ns].sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch);
    expect(norm(twice)).toEqual(norm(input));
  });

  it('clamps a note longer than its window to a non-negative span', () => {
    // A 6-beat note in a 4-beat window: reflected start would be negative.
    const out = reverseNotes([note(0, 6, 36)], 4);
    expect(out[0].startBeat).toBeGreaterThanOrEqual(0);
    expect(out[0].durationBeats).toBeGreaterThan(0);
  });

  it('does not mutate the input notes', () => {
    const input = [note(0, 1, 36)];
    const snapshot = JSON.parse(JSON.stringify(input));
    reverseNotes(input, 4);
    expect(input).toEqual(snapshot);
  });

  it('returns notes unchanged for a non-positive windowBeats', () => {
    const input = [note(0, 1, 36)];
    expect(reverseNotes(input, 0)).toEqual(input);
  });

  it('preserves pitch + velocity + channel (only timing changes)', () => {
    const out = reverseNotes([{ pitch: 60, startBeat: 1, durationBeats: 1, velocity: 77, channel: 3 }], 4);
    expect(out[0].pitch).toBe(60);
    expect(out[0].velocity).toBe(77);
    expect(out[0].channel).toBe(3);
  });
});
