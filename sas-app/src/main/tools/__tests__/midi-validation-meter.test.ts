/**
 * Meter-aware clip validation (Migration 078, P6): maxQN = bars × qnPerBar
 * of the spec's meter (double-safe for odd /8), and the placeholder pattern
 * loops one SLOT per denominator beat at qnPerSlot spacing. The 4/4 shapes
 * stay pinned by the existing midi-validation.test.ts.
 */

import { describe, it, expect } from '@jest/globals';
import { validateAndRepairClipSpec } from '../midi-validation';

function spec(meta: Record<string, unknown>, notes: unknown[]): unknown {
  return {
    meta: { role: 'lead', key: 'C', mode: 'major', bars: 4, swing: 0, ...meta },
    notes,
  };
}

describe('maxQN follows the spec meter', () => {
  it('7/8: maxQN = bars × 3.5 — a note legal in 4/4 is clamped in 7/8', () => {
    // 4 bars of 7/8 = 14 qn. start_qn 15 is inside a 4/4 16-qn clip but
    // outside the 7/8 clip → clamped to just below 14.
    const result = validateAndRepairClipSpec(
      spec({ time_signature: '7/8' }, [
        { start_qn: 15, dur_qn: 1, pitch: 60, vel: 90, chan: 0 },
      ]),
    );
    expect(result.valid).toBe(true);
    const note = result.repaired!.notes[0];
    expect(note.start_qn).toBeCloseTo(14 - 0.0625, 6);
    expect(note.start_qn + note.dur_qn).toBeLessThanOrEqual(14);
  });

  it('7/8: a note inside the 14-qn boundary passes untouched', () => {
    const result = validateAndRepairClipSpec(
      spec({ time_signature: '7/8' }, [
        { start_qn: 13.5, dur_qn: 0.5, pitch: 60, vel: 90, chan: 0 },
      ]),
    );
    expect(result.repaired!.notes[0]).toMatchObject({ start_qn: 13.5, dur_qn: 0.5 });
  });

  it("legacy 'from_project' sentinel and '4/4' both keep the bars × 4 boundary", () => {
    for (const ts of ['from_project', '4/4']) {
      const result = validateAndRepairClipSpec(
        spec({ time_signature: ts }, [
          { start_qn: 15.5, dur_qn: 0.5, pitch: 60, vel: 90, chan: 0 },
        ]),
      );
      expect(result.repaired!.notes[0].start_qn).toBe(15.5); // inside 16 qn
    }
  });
});

describe('placeholder pattern follows the spec meter', () => {
  it('6/8 drums placeholder: 6 slots per bar at 0.5-qn spacing, alternating kick/snare', () => {
    const result = validateAndRepairClipSpec(spec({ role: 'drums', bars: 2, time_signature: '6/8' }, []));
    expect(result.warnings.join(' ')).toContain('placeholder');
    const notes = result.repaired!.notes;
    // 2 bars × 6 slots = 12 notes.
    expect(notes).toHaveLength(12);
    // Bar 1 slot positions: 0, 0.5, 1.0, 1.5, 2.0, 2.5; bar 2 starts at 3.0.
    expect(notes.slice(0, 7).map((n) => n.start_qn)).toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3]);
    // Alternating kick (36) / snare (38) on channel 9.
    expect(notes[0]).toMatchObject({ pitch: 36, vel: 100, chan: 9 });
    expect(notes[1]).toMatchObject({ pitch: 38, vel: 90, chan: 9 });
  });

  it('6/8 bass placeholder: root on the downbeat, fifth on the second pulse (1.5 qn)', () => {
    const result = validateAndRepairClipSpec(spec({ role: 'bass', bars: 1, time_signature: '6/8' }, []));
    const notes = result.repaired!.notes;
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatchObject({ start_qn: 0, pitch: 36 });
    expect(notes[1]).toMatchObject({ start_qn: 1.5, pitch: 41 });
  });
});
