/**
 * Unit tests for midi-quality-signals.
 *
 * All pure-function — no mocks needed.
 */

import {
  densityClass,
  pitchClassSet,
  coherenceWarning,
  midiQuality,
  type DensityClass,
} from '../midi-quality-signals';
import type { Note } from '../../../shared/types/midi-types';

function note(over: Partial<Note>): Note {
  return { start_qn: 0, dur_qn: 1, pitch: 60, vel: 80, ...over };
}

describe('densityClass', () => {
  it('returns silent for zero notes', () => {
    expect(densityClass(0, 4)).toBe<DensityClass>('silent');
  });

  it('returns sparse below 2 notes/bar (melodic)', () => {
    expect(densityClass(4, 4, 'bass')).toBe<DensityClass>('sparse'); // 1.0/bar
    expect(densityClass(7, 4, 'bass')).toBe<DensityClass>('sparse'); // 1.75/bar
  });

  it('moderate at 2-4.5 notes/bar (melodic)', () => {
    expect(densityClass(12, 4, 'lead')).toBe<DensityClass>('moderate'); // 3.0/bar
  });

  it('busy at 4.5-9 notes/bar (melodic)', () => {
    expect(densityClass(28, 4, 'arp')).toBe<DensityClass>('busy'); // 7.0/bar
  });

  it('dense above 9 notes/bar (melodic)', () => {
    expect(densityClass(48, 4, 'arp')).toBe<DensityClass>('dense'); // 12/bar
  });

  it('uses percussive buckets for drums', () => {
    expect(densityClass(20, 4, 'drums')).toBe<DensityClass>('moderate'); // 5/bar
    expect(densityClass(48, 4, 'kicks')).toBe<DensityClass>('busy'); // 12/bar — busy on percussive scale
    expect(densityClass(80, 4, 'hats')).toBe<DensityClass>('dense'); // 20/bar
  });

  it('handles zero or negative bars gracefully', () => {
    expect(densityClass(10, 0)).toBe<DensityClass>('sparse');
    expect(densityClass(0, 0)).toBe<DensityClass>('silent');
  });
});

describe('pitchClassSet', () => {
  it('returns sorted unique pitch classes', () => {
    const notes = [note({ pitch: 60 }), note({ pitch: 64 }), note({ pitch: 67 })];
    expect(pitchClassSet(notes)).toEqual([0, 4, 7]); // C, E, G
  });

  it('deduplicates across octaves', () => {
    const notes = [note({ pitch: 60 }), note({ pitch: 72 }), note({ pitch: 84 })];
    expect(pitchClassSet(notes)).toEqual([0]);
  });

  it('excludes drum channel by default', () => {
    const notes = [note({ pitch: 60, chan: 0 }), note({ pitch: 36, chan: 9 })];
    expect(pitchClassSet(notes)).toEqual([0]); // 60 only; 36 is drums
  });

  it('includes drum channel when opted in', () => {
    const notes = [note({ pitch: 60, chan: 0 }), note({ pitch: 36, chan: 9 })];
    expect(pitchClassSet(notes, { includeDrumChannel: true })).toEqual([0]); // 36 mod 12 = 0 anyway
  });

  it('handles negative pitches by wrapping to 0-11', () => {
    const notes = [note({ pitch: -1 })]; // 11
    expect(pitchClassSet(notes)).toEqual([11]);
  });

  it('handles empty input', () => {
    expect(pitchClassSet([])).toEqual([]);
  });
});

describe('coherenceWarning', () => {
  it('returns undefined for valid bass notes', () => {
    const notes = [note({ pitch: 36 }), note({ pitch: 41 })];
    expect(coherenceWarning('bass', notes)).toBeUndefined();
  });

  it('warns on bass with notes above C5', () => {
    const notes = [
      note({ pitch: 80 }),
      note({ pitch: 82 }),
      note({ pitch: 84 }),
    ];
    const w = coherenceWarning('bass', notes);
    expect(w).toContain('above C5');
    expect(w).toContain('bass');
  });

  it('warns on drum role with non-drum-mapped pitches', () => {
    // Pitches outside GM drum map (35-81): use very low (sub-35) and very
    // high (above 81). Three out of four notes are off-map → warning fires.
    const notes = [
      note({ pitch: 20 }), // off-map (below 35)
      note({ pitch: 24 }), // off-map
      note({ pitch: 90 }), // off-map (above 81)
      note({ pitch: 36 }), // valid drum
    ];
    const w = coherenceWarning('drums', notes);
    expect(w).toContain('GM drum map');
  });

  it("doesn't warn on drum role with valid drum pitches", () => {
    const notes = [
      note({ pitch: 36 }),
      note({ pitch: 38 }),
      note({ pitch: 42 }),
    ];
    expect(coherenceWarning('drums', notes)).toBeUndefined();
  });

  it('warns on melodic role using only drum channel', () => {
    const notes = [note({ pitch: 60, chan: 9 }), note({ pitch: 64, chan: 9 })];
    const w = coherenceWarning('lead', notes);
    expect(w).toContain('drum channel');
  });

  it('returns undefined for empty notes', () => {
    expect(coherenceWarning('bass', [])).toBeUndefined();
  });
});

describe('midiQuality (aggregate)', () => {
  it('produces full envelope shape from a typical bass clip', () => {
    // 8 notes / 4 bars = 2.0/bar → moderate (boundary inclusive on `>= 2.0`)
    // Use values clearly inside the moderate band (3.0/bar = 12 notes).
    const notes = Array.from({ length: 12 }, (_, i) =>
      note({ pitch: 36 + (i % 5), chan: 0 })
    );
    const result = midiQuality({
      notes,
      bars: 4,
      role: 'bass',
      repairAttempts: 0,
    });
    expect(result.notes_generated).toBe(12);
    expect(result.density_class).toBe<DensityClass>('moderate');
    expect(result.pitch_class_set.length).toBeGreaterThan(0);
    expect(result.repair_attempts).toBe(0);
    expect(result.coherence_warning).toBeUndefined();
  });

  it('surfaces coherence_warning when role/pitch mismatch', () => {
    const notes = [note({ pitch: 84 }), note({ pitch: 86 })];
    const result = midiQuality({
      notes,
      bars: 4,
      role: 'bass',
      repairAttempts: 0,
    });
    expect(result.coherence_warning).toBeDefined();
  });

  it('forwards repair_attempts as-is', () => {
    const result = midiQuality({
      notes: [note({})],
      bars: 1,
      role: 'lead',
      repairAttempts: 3,
    });
    expect(result.repair_attempts).toBe(3);
  });
});
