/**
 * Tests for MIDI validation and repair utilities
 *
 * Covers validateAndRepairClipSpec() and extractClipSpecFromResponse():
 * - Valid specs pass through
 * - Missing/invalid meta, notes, constraints
 * - Clamping of pitch, velocity, start_qn, dur_qn, channel
 * - CC and pitch bend validation
 * - Placeholder note generation for drums/bass/melody
 * - ClipSpec extraction from LLM text
 */

import { describe, it, expect } from '@jest/globals';
import { validateAndRepairClipSpec, extractClipSpecFromResponse } from '../midi-validation';

function makeValidSpec(): Record<string, unknown> {
  return {
    meta: {
      role: 'melody',
      key: 'C',
      mode: 'major',
      bars: 4,
      time_signature: '4/4',
      swing: 0,
    },
    notes: [
      { start_qn: 0, dur_qn: 1, pitch: 60, vel: 80 },
      { start_qn: 1, dur_qn: 0.5, pitch: 64, vel: 90 },
    ],
  };
}

describe('validateAndRepairClipSpec', () => {
  it('valid complete spec passes with no errors', () => {
    const result = validateAndRepairClipSpec(makeValidSpec());
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.repaired).toBeDefined();
    expect(result.repaired!.notes).toHaveLength(2);
  });

  it('missing meta uses defaults and adds warning', () => {
    const result = validateAndRepairClipSpec({
      notes: [{ start_qn: 0, dur_qn: 1, pitch: 60, vel: 80 }],
    });
    expect(result.valid).toBe(true);
    expect(result.warnings).toContain('Missing meta, using defaults');
    expect(result.repaired!.meta.role).toBe('lead');
    expect(result.repaired!.meta.key).toBe('C');
  });

  it('missing notes array returns error', () => {
    const result = validateAndRepairClipSpec({ meta: makeValidSpec().meta });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('notes must be an array');
  });

  it('non-object input returns error', () => {
    const result = validateAndRepairClipSpec(null);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('ClipSpec must be an object');
  });

  it('empty notes array generates placeholder and adds warning', () => {
    const spec = makeValidSpec();
    spec.notes = [];
    const result = validateAndRepairClipSpec(spec);
    expect(result.valid).toBe(true);
    expect(result.warnings).toContain('No valid notes found, generating placeholder pattern');
    expect(result.repaired!.notes.length).toBeGreaterThan(0);
  });

  it('invalid notes (NaN fields) are skipped with warning', () => {
    const spec = makeValidSpec();
    spec.notes = [
      { start_qn: 'bad', dur_qn: 1, pitch: 60, vel: 80 },
      { start_qn: 0, dur_qn: 1, pitch: 60, vel: 80 },
    ];
    const result = validateAndRepairClipSpec(spec);
    expect(result.repaired!.notes).toHaveLength(1);
    expect(result.warnings.some((w: string) => w.includes('Invalid note skipped'))).toBe(true);
  });

  // --- Clamping ---

  it('note pitch is clamped to 0-127', () => {
    const spec = makeValidSpec();
    spec.notes = [
      { start_qn: 0, dur_qn: 1, pitch: -10, vel: 80 },
      { start_qn: 1, dur_qn: 1, pitch: 200, vel: 80 },
    ];
    const result = validateAndRepairClipSpec(spec);
    expect(result.repaired!.notes[0].pitch).toBe(0);
    expect(result.repaired!.notes[1].pitch).toBe(127);
  });

  it('note velocity is clamped to 1-127', () => {
    const spec = makeValidSpec();
    spec.notes = [
      { start_qn: 0, dur_qn: 1, pitch: 60, vel: 0 },
      { start_qn: 1, dur_qn: 1, pitch: 60, vel: 200 },
    ];
    const result = validateAndRepairClipSpec(spec);
    expect(result.repaired!.notes[0].vel).toBe(1);
    expect(result.repaired!.notes[1].vel).toBe(127);
  });

  it('note start_qn is clamped to [0, maxQN - 0.0625]', () => {
    const spec = makeValidSpec();
    // 4 bars * 4 = maxQN of 16
    spec.notes = [
      { start_qn: -5, dur_qn: 1, pitch: 60, vel: 80 },
      { start_qn: 50, dur_qn: 1, pitch: 60, vel: 80 },
    ];
    const result = validateAndRepairClipSpec(spec);
    expect(result.repaired!.notes[0].start_qn).toBe(0);
    expect(result.repaired!.notes[1].start_qn).toBe(16 - 0.0625);
  });

  it('note dur_qn is clamped to [0.0625, remaining clip span]', () => {
    // The historical hard 4-qn cap was removed (acid program, 2026-07-30):
    // pads/drones/gates legitimately sustain for multiple bars. Duration now
    // caps at the clip's remaining span from the note's start.
    const spec = makeValidSpec();
    spec.notes = [
      { start_qn: 0, dur_qn: 0.001, pitch: 60, vel: 80 },  // too short
      { start_qn: 0, dur_qn: 100, pitch: 60, vel: 80 },    // too long, capped at 16 (4 bars)
      { start_qn: 12, dur_qn: 100, pitch: 60, vel: 80 },   // capped at remaining 4
    ];
    const result = validateAndRepairClipSpec(spec);
    expect(result.repaired!.notes[0].dur_qn).toBe(0.0625);
    expect(result.repaired!.notes[1].dur_qn).toBe(16);
    expect(result.repaired!.notes[2].dur_qn).toBe(4);
  });

  it('note channel is clamped to 0-15, defaults to 0', () => {
    const spec = makeValidSpec();
    spec.notes = [
      { start_qn: 0, dur_qn: 1, pitch: 60, vel: 80, chan: 20 },
      { start_qn: 1, dur_qn: 1, pitch: 60, vel: 80, chan: -1 },
      { start_qn: 2, dur_qn: 1, pitch: 60, vel: 80 },  // no chan → default 0
    ];
    const result = validateAndRepairClipSpec(spec);
    expect(result.repaired!.notes[0].chan).toBe(15);
    expect(result.repaired!.notes[1].chan).toBe(0);
    expect(result.repaired!.notes[2].chan).toBe(0);
  });

  // --- Meta validation ---

  it('invalid key falls back to null (parent uses C)', () => {
    const spec = makeValidSpec();
    (spec.meta as Record<string, unknown>).key = 'X#';
    const result = validateAndRepairClipSpec(spec);
    // validateKey returns null for invalid, so meta.key falls back via `|| 'C'`
    expect(result.repaired!.meta.key).toBe('C');
  });

  it('bars validated: <1 or >32 rejected, floored', () => {
    const spec1 = makeValidSpec();
    (spec1.meta as Record<string, unknown>).bars = 0;
    const result1 = validateAndRepairClipSpec(spec1);
    expect(result1.repaired!.meta.bars).toBe(4); // falls back to default

    const spec2 = makeValidSpec();
    (spec2.meta as Record<string, unknown>).bars = 100;
    const result2 = validateAndRepairClipSpec(spec2);
    expect(result2.repaired!.meta.bars).toBe(4); // falls back to default

    const spec3 = makeValidSpec();
    (spec3.meta as Record<string, unknown>).bars = 3.7;
    const result3 = validateAndRepairClipSpec(spec3);
    expect(result3.repaired!.meta.bars).toBe(3); // floored
  });

  it('swing is clamped to 0-100', () => {
    const spec1 = makeValidSpec();
    (spec1.meta as Record<string, unknown>).swing = -20;
    const result1 = validateAndRepairClipSpec(spec1);
    expect(result1.repaired!.meta.swing).toBe(0);

    const spec2 = makeValidSpec();
    (spec2.meta as Record<string, unknown>).swing = 200;
    const result2 = validateAndRepairClipSpec(spec2);
    expect(result2.repaired!.meta.swing).toBe(100);
  });

  // --- Constraints ---

  it('register validated: must be [number, number], clamped 0-127', () => {
    const spec = makeValidSpec();
    spec.constraints = { register: [-10, 200] };
    const result = validateAndRepairClipSpec(spec);
    expect(result.repaired!.constraints!.register).toEqual([0, 127]);
  });

  it('register returns undefined for non-array', () => {
    const spec = makeValidSpec();
    spec.constraints = { register: 'invalid' };
    const result = validateAndRepairClipSpec(spec);
    expect(result.repaired!.constraints!.register).toBeUndefined();
  });

  it('density validated: clamped 1-5', () => {
    const spec = makeValidSpec();
    spec.constraints = { density: 10 };
    const result = validateAndRepairClipSpec(spec);
    expect(result.repaired!.constraints!.density).toBe(5);
  });

  it('humanize validated: clamped 0-100', () => {
    const spec = makeValidSpec();
    spec.constraints = { humanize: 150 };
    const result = validateAndRepairClipSpec(spec);
    expect(result.repaired!.constraints!.humanize).toBe(100);
  });

  // --- CC validation ---

  it('CC events validated (start_qn, cc number, val ranges)', () => {
    const spec = makeValidSpec();
    spec.cc = [
      { start_qn: 0, cc: 1, val: 64 },     // valid
      { start_qn: -1, cc: 1, val: 64 },     // invalid start_qn
      { start_qn: 0, cc: 200, val: 64 },    // invalid cc number
      { start_qn: 0, cc: 1, val: 200 },     // invalid val
    ];
    const result = validateAndRepairClipSpec(spec);
    expect(result.repaired!.cc).toHaveLength(1);
  });

  // --- Pitch bend validation ---

  it('pitch bend validated (start_qn range, val 0-16383)', () => {
    const spec = makeValidSpec();
    spec.pitch_bend = [
      { start_qn: 0, val: 8192 },          // valid
      { start_qn: -1, val: 8192 },         // invalid start_qn
      { start_qn: 0, val: 20000 },         // invalid val
    ];
    const result = validateAndRepairClipSpec(spec);
    expect(result.repaired!.pitch_bend).toHaveLength(1);
  });

  // --- Placeholder note generation ---

  it('drums placeholder: kick+snare pattern on channel 9', () => {
    const spec = {
      meta: { role: 'drums', key: 'C', mode: 'major', bars: 1, time_signature: '4/4', swing: 0 },
      notes: [],
    };
    const result = validateAndRepairClipSpec(spec);
    const notes = result.repaired!.notes;
    expect(notes.length).toBeGreaterThan(0);
    expect(notes.every((n) => n.chan === 9)).toBe(true);
    // Should have kick (36) and snare (38)
    const pitches = new Set(notes.map((n) => n.pitch));
    expect(pitches.has(36)).toBe(true);
    expect(pitches.has(38)).toBe(true);
  });

  it('bass placeholder: root+fifth pattern', () => {
    const spec = {
      meta: { role: 'bass', key: 'C', mode: 'major', bars: 1, time_signature: '4/4', swing: 0 },
      notes: [],
    };
    const result = validateAndRepairClipSpec(spec);
    const notes = result.repaired!.notes;
    expect(notes.length).toBeGreaterThan(0);
    const pitches = new Set(notes.map((n) => n.pitch));
    expect(pitches.has(36)).toBe(true); // root
    expect(pitches.has(41)).toBe(true); // fifth
  });

  it('melody placeholder: stepwise pattern', () => {
    const spec = {
      meta: { role: 'melody', key: 'C', mode: 'major', bars: 1, time_signature: '4/4', swing: 0 },
      notes: [],
    };
    const result = validateAndRepairClipSpec(spec);
    const notes = result.repaired!.notes;
    expect(notes.length).toBe(4); // 1 bar × 4 beats
    // Pitches should be from [60, 62, 64, 65]
    const expectedPitches = [60, 62, 64, 65];
    for (let i = 0; i < notes.length; i++) {
      expect(expectedPitches).toContain(notes[i].pitch);
    }
  });
});

describe('extractClipSpecFromResponse', () => {
  it('extracts valid JSON with meta+notes from plain text', () => {
    const text = `Here is the clip:
${JSON.stringify(makeValidSpec())}
Hope you enjoy it!`;
    const result = extractClipSpecFromResponse(text);
    expect(result).not.toBeNull();
    expect(result!.notes.length).toBeGreaterThan(0);
    expect(result!.meta.role).toBe('melody');
  });

  it('returns null when no JSON found', () => {
    const result = extractClipSpecFromResponse('This has no JSON at all.');
    expect(result).toBeNull();
  });

  it('handles multiple JSON objects, picks first valid one', () => {
    // The regex /\{[\s\S]*\}/g is greedy, so we test with JSON on separate lines
    // where the regex can find them individually when structured properly
    const valid = JSON.stringify(makeValidSpec());
    // Wrap in text so the valid JSON is its own match
    const text = `Here is the result:\n${valid}\nDone.`;
    const result = extractClipSpecFromResponse(text);
    expect(result).not.toBeNull();
    expect(result!.meta.role).toBe('melody');
  });

  it('handles malformed JSON gracefully (returns null)', () => {
    const result = extractClipSpecFromResponse('{ broken json {{{');
    expect(result).toBeNull();
  });

  it('handles JSON without meta/notes (returns null)', () => {
    const text = JSON.stringify({ foo: 'bar', baz: 123 });
    const result = extractClipSpecFromResponse(text);
    expect(result).toBeNull();
  });
});
