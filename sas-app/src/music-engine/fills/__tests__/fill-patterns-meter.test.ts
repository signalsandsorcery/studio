/**
 * Meter-aware fill patterns (Migration 078, P6). The 4/4 default is pinned
 * byte-identical by the existing fill-patterns.test.ts (defaults must stay
 * untouched); this suite covers the non-4/4 generalization: bar spans =
 * qnPerBar, crash on the final bar's real downbeat, per-bar note counts
 * scaling with the bar length, and structural 'downbeat' accents on the
 * meter's strong slots.
 */

import { describe, it, expect } from '@jest/globals';
import { buildFillMidi, type FillParams } from '../fill-patterns';

function params(overrides: Partial<FillParams> = {}): FillParams {
  return {
    barCount: 4,
    barFocus: 2,
    subdivision: 16,
    velocityCurve: 'linear',
    densityLevel: 'medium',
    swing: 0,
    humanizationSeed: 1234,
    accentPattern: 'downbeat',
    noteChoiceSeed: 5678,
    ...overrides,
  };
}

describe('meter-aware spans', () => {
  it("absent timeSignature ≡ explicit '4/4' (legacy identity, every family)", () => {
    const families = [
      'kick-ramp', 'kick-pulse', 'snare-roll', 'snare-build',
      'hat-run', 'perc-fill', 'crash-hit', 'ghost-tease',
    ] as const;
    for (const family of families) {
      const legacy = buildFillMidi({ family, params: params() });
      const explicit = buildFillMidi({ family, params: params({ timeSignature: '4/4' }) });
      expect(explicit).toEqual(legacy);
    }
  });

  it('6/8: every note stays inside the 3-qn-per-bar span (4 bars = 12 qn)', () => {
    const out = buildFillMidi({
      family: 'snare-roll',
      params: params({ timeSignature: '6/8', barFocus: 3 }),
    });
    const qnPerBar = 3;
    for (const n of out.notes) {
      expect(n.startBeatAbs).toBeGreaterThanOrEqual((out.activeStartBar - 1) * qnPerBar + 1 - 0.1);
      expect(n.startBeatAbs).toBeLessThan(4 * qnPerBar + 1);
    }
  });

  it('6/8 crash-hit lands on the LAST bar downbeat (beat 10 of a 4-bar fill) and rings one 3-qn bar', () => {
    const out = buildFillMidi({
      family: 'crash-hit',
      params: params({ timeSignature: '6/8' }),
    });
    expect(out.notes).toHaveLength(1);
    // (barCount-1) × qnPerBar + 1 = 3 × 3 + 1 = 10.
    expect(out.notes[0].startBeatAbs).toBe(10);
    expect(out.notes[0].durationBeats).toBe(3);
    expect(out.notes[0].velocity).toBe(127);
  });

  it('7/8 crash-hit: fractional qnPerBar (3.5) → downbeat at 11.5', () => {
    const out = buildFillMidi({
      family: 'crash-hit',
      params: params({ timeSignature: '7/8' }),
    });
    expect(out.notes[0].startBeatAbs).toBe(3 * 3.5 + 1);
    expect(out.notes[0].durationBeats).toBe(3.5);
  });

  it('6/8 kick-pulse emits fewer notes per bar than 4/4 (bar is 3 qn, not 4)', () => {
    const p = params({ subdivision: 8, swing: 0, densityLevel: 'medium', barFocus: 1 });
    const n44 = buildFillMidi({ family: 'kick-pulse', params: p }).notes.length;
    const n68 = buildFillMidi({ family: 'kick-pulse', params: { ...p, timeSignature: '6/8' } }).notes.length;
    expect(n68).toBeLessThan(n44);
    expect(n68).toBeGreaterThan(0);
  });
});

describe("structural 'downbeat' accents (strong slots)", () => {
  it('6/8 hat-run: accent pitches land ONLY on the pulse starts (0 and 1.5 qn into the bar)', () => {
    const out = buildFillMidi({
      family: 'hat-run',
      params: params({
        timeSignature: '6/8',
        subdivision: 8,
        swing: 0,
        humanizationSeed: 0, // jitter still applies; tolerance below
        accentPattern: 'downbeat',
        densityLevel: 'medium',
        barFocus: 2,
      }),
    });
    // Accented notes use the open/pedal pitch (46 or 44); closed hats are 42.
    const accented = out.notes.filter((n) => n.pitch !== 42);
    expect(accented.length).toBeGreaterThan(0);
    for (const n of accented) {
      // Undo nothing — just check the pre-jitter grid position: the note's
      // nominal position within its bar must be a strong slot (0 or 1.5 qn).
      const raw = n.startBeatAbs; // includes ±0.005 jitter max
      const beatInBar = ((raw - 1) % 3 + 3) % 3;
      const nearest = Math.min(
        Math.abs(beatInBar - 0),
        Math.abs(beatInBar - 1.5),
        Math.abs(beatInBar - 3),
      );
      expect(nearest).toBeLessThan(0.02);
    }
  });
});
