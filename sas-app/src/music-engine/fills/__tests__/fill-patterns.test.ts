/**
 * Unit tests for fills/fill-patterns (relocated from
 * services/transition-fill-patterns).
 *
 * Load-bearing properties:
 *   1. DETERMINISM — same (family, params) → byte-identical FillMidiOutput.
 *   2. VALIDITY   — every note fits inside the loop window and has a legal
 *      MIDI pitch (0..127) and velocity (1..127). Activating a fill must
 *      never produce out-of-range data that crashes the MIDI encoder.
 *   3. BAR-FOCUS  — notes only exist in the final `barFocus` bars.
 *   4. VARIETY    — sweeping parameter space produces a distribution of
 *      realised fills (guards against a bug that pins output to one shape).
 */

import {
  buildFillMidi,
  FILL_FAMILIES,
  type BuildFillMidiArgs,
  type FillFamily,
  type FillParams,
  type FillMidiOutput,
  type FillNote,
  type FillDensityLevel,
  type FillVelocityCurve,
  type FillAccentPattern,
  type FillSubdivision,
} from '../fill-patterns';

// -----------------------------------------------------------------------------
// Fixtures
// -----------------------------------------------------------------------------

const ALL_FAMILIES: readonly FillFamily[] = FILL_FAMILIES;

function canonicalParams(overrides: Partial<FillParams> = {}): FillParams {
  return {
    barCount: 4,
    barFocus: 2,
    subdivision: 16,
    velocityCurve: 'linear',
    densityLevel: 'medium',
    swing: 0,
    humanizationSeed: 12345,
    accentPattern: 'alt',
    noteChoiceSeed: 67890,
    ...overrides,
  };
}

function noteInBarWindow(
  note: FillNote,
  activeStartBar: number,
  barCount: number = 4,
): boolean {
  const loBeat = (activeStartBar - 1) * 4 + 1;
  const hiBeat = barCount * 4 + 1;
  // Humanization can push a note slightly earlier, so we relax the
  // lower bound by ~0.2 beats to accommodate jitter without calling it a bug.
  return note.startBeatAbs >= loBeat - 0.2 && note.startBeatAbs < hiBeat + 0.2;
}

// -----------------------------------------------------------------------------
// Determinism
// -----------------------------------------------------------------------------

describe('buildFillMidi — determinism across 50 invocations', () => {
  it.each(ALL_FAMILIES)('family=%s produces byte-identical output', (family) => {
    const args: BuildFillMidiArgs = { family, params: canonicalParams() };
    const first = buildFillMidi(args);
    for (let i = 0; i < 50; i++) {
      expect(buildFillMidi(args)).toEqual(first);
    }
  });

  it('differs when humanizationSeed differs (at least in note timing)', () => {
    const a = buildFillMidi({
      family: 'kick-ramp',
      params: canonicalParams({ humanizationSeed: 1 }),
    });
    const b = buildFillMidi({
      family: 'kick-ramp',
      params: canonicalParams({ humanizationSeed: 999_999 }),
    });
    const sameTiming = a.notes.every((n, i) => n.startBeatAbs === b.notes[i].startBeatAbs);
    expect(sameTiming).toBe(false);
  });
});

// -----------------------------------------------------------------------------
// Validity
// -----------------------------------------------------------------------------

describe('buildFillMidi — MIDI note validity', () => {
  it.each(ALL_FAMILIES)('family=%s emits legal MIDI pitches and velocities', (family) => {
    const out = buildFillMidi({ family, params: canonicalParams() });
    expect(out.notes.length).toBeGreaterThan(0);
    for (const n of out.notes) {
      expect(Number.isFinite(n.startBeatAbs)).toBe(true);
      expect(Number.isFinite(n.durationBeats)).toBe(true);
      expect(n.durationBeats).toBeGreaterThan(0);
      expect(n.pitch).toBeGreaterThanOrEqual(0);
      expect(n.pitch).toBeLessThanOrEqual(127);
      expect(n.velocity).toBeGreaterThanOrEqual(1);
      expect(n.velocity).toBeLessThanOrEqual(127);
    }
  });

  it.each(ALL_FAMILIES)('family=%s confines notes to the active bars', (family) => {
    const out = buildFillMidi({
      family,
      params: canonicalParams({ barFocus: 1 }),
    });
    for (const n of out.notes) {
      expect(noteInBarWindow(n, out.activeStartBar)).toBe(true);
      // barFocus=1 → activeStartBar=4 → notes should begin on or after beat 13 (± jitter).
      expect(n.startBeatAbs).toBeGreaterThanOrEqual(12.8);
    }
  });

  it.each([1, 2, 3] as const)('barFocus=%d sets activeStartBar correctly', (barFocus) => {
    for (const family of ALL_FAMILIES) {
      const out = buildFillMidi({
        family,
        params: canonicalParams({ barFocus }),
      });
      expect(out.activeStartBar).toBe(5 - barFocus);
      expect(out.activeEndBar).toBe(4);
    }
  });
});

// -----------------------------------------------------------------------------
// Density / subdivision / velocity curve behaviour
// -----------------------------------------------------------------------------

describe('buildFillMidi — density scaling', () => {
  it.each(ALL_FAMILIES.filter((f) => f !== 'crash-hit'))(
    'family=%s dense has >= sparse note count',
    (family) => {
      const sparse = buildFillMidi({
        family,
        params: canonicalParams({ densityLevel: 'sparse' }),
      });
      const dense = buildFillMidi({
        family,
        params: canonicalParams({ densityLevel: 'dense' }),
      });
      expect(dense.notes.length).toBeGreaterThanOrEqual(sparse.notes.length);
    },
  );

  it('crash-hit always emits exactly one note regardless of density', () => {
    const densities: FillDensityLevel[] = ['sparse', 'medium', 'dense'];
    for (const densityLevel of densities) {
      const out = buildFillMidi({
        family: 'crash-hit',
        params: canonicalParams({ densityLevel }),
      });
      expect(out.notes.length).toBe(1);
      expect(out.notes[0].velocity).toBe(127);
    }
  });
});

describe('buildFillMidi — velocity curves shape the velocity envelope', () => {
  it('"linear" ramps velocity upward across the fill', () => {
    const out = buildFillMidi({
      family: 'snare-roll',
      params: canonicalParams({
        velocityCurve: 'linear',
        densityLevel: 'dense',
        barFocus: 2,
      }),
    });
    expect(out.notes[0].velocity).toBeLessThan(out.notes[out.notes.length - 1].velocity);
  });

  it('"reverse" ramps velocity downward', () => {
    const out = buildFillMidi({
      family: 'snare-roll',
      params: canonicalParams({
        velocityCurve: 'reverse',
        densityLevel: 'dense',
        barFocus: 2,
      }),
    });
    expect(out.notes[0].velocity).toBeGreaterThan(out.notes[out.notes.length - 1].velocity);
  });

  it('"constant" holds a near-flat velocity', () => {
    const out = buildFillMidi({
      family: 'kick-pulse',
      params: canonicalParams({
        velocityCurve: 'constant',
        densityLevel: 'medium',
        accentPattern: 'downbeat',
        barFocus: 2,
      }),
    });
    const vels = out.notes.map((n) => n.velocity);
    const min = Math.min(...vels);
    const max = Math.max(...vels);
    expect(max - min).toBeLessThanOrEqual(20);
  });
});

// -----------------------------------------------------------------------------
// Accent + subdivision + variety sweep
// -----------------------------------------------------------------------------

describe('buildFillMidi — parameter sweep produces variety', () => {
  it('sweeping (family × params) over 200 cases yields many distinct outputs', () => {
    const seen = new Set<string>();
    const subdivisions: FillSubdivision[] = [8, 16, 32, 'dotted-8'];
    const curves: FillVelocityCurve[] = ['linear', 'exp', 'reverse', 'two-stage', 'constant'];
    const densities: FillDensityLevel[] = ['sparse', 'medium', 'dense'];
    const accents: FillAccentPattern[] = ['every', 'alt', 'downbeat', 'synco'];

    let count = 0;
    outer: for (const family of ALL_FAMILIES) {
      for (const subdivision of subdivisions) {
        for (const velocityCurve of curves) {
          for (const densityLevel of densities) {
            for (const accentPattern of accents) {
              const out = buildFillMidi({
                family,
                params: canonicalParams({
                  subdivision,
                  velocityCurve,
                  densityLevel,
                  accentPattern,
                }),
              });
              const head = out.notes.slice(0, 4)
                .map((n) => `${n.startBeatAbs.toFixed(3)}@${n.pitch}@${n.velocity}`)
                .join('|');
              seen.add(`${family}::${out.notes.length}::${head}`);
              count++;
              if (count >= 200) break outer;
            }
          }
        }
      }
    }
    expect(seen.size).toBeGreaterThanOrEqual(30);
  });
});

// -----------------------------------------------------------------------------
// Role-family targeting
// -----------------------------------------------------------------------------

describe('buildFillMidi — targetRoleFamily is stable per family', () => {
  const expected: Record<FillFamily, string> = {
    'kick-ramp': 'kicks',
    'kick-pulse': 'kicks',
    'snare-roll': 'snares',
    'snare-build': 'snares',
    'hat-run': 'hats',
    'perc-fill': 'perc',
    'crash-hit': 'cymbals',
    'ghost-tease': 'EITHER',
  };

  for (const family of ALL_FAMILIES) {
    if (family === 'ghost-tease') continue;
    it(`family=${family} targets ${expected[family]}`, () => {
      const out = buildFillMidi({ family, params: canonicalParams() });
      expect(out.targetRoleFamily).toBe(expected[family]);
    });
  }

  it('family=ghost-tease targets either kicks or snares based on seed', () => {
    const targets = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const out = buildFillMidi({
        family: 'ghost-tease',
        params: canonicalParams({ noteChoiceSeed: i * 1_000_007 }),
      });
      targets.add(out.targetRoleFamily);
    }
    expect(targets.size).toBeGreaterThanOrEqual(1);
    for (const t of targets) {
      expect(['kicks', 'snares']).toContain(t);
    }
  });
});

// -----------------------------------------------------------------------------
// Sanity: crash-hit places the hit on bar 4 beat 1
// -----------------------------------------------------------------------------

describe('buildFillMidi — crash-hit lands on bar 4 downbeat', () => {
  it('single note at absolute beat 13 (bar 4, beat 1)', () => {
    const out: FillMidiOutput = buildFillMidi({
      family: 'crash-hit',
      params: canonicalParams(),
    });
    expect(out.notes).toHaveLength(1);
    expect(out.notes[0].startBeatAbs).toBe(13);
    expect(out.notes[0].velocity).toBe(127);
  });
});

// -----------------------------------------------------------------------------
// Per-scene bar lengths: {2, 4, 8} matrix
//
// Regression for the "bounded to 4 bars" hardcoding. A 2-bar fill must not
// emit notes in bars 3-4, and an 8-bar fill must be allowed to carry notes
// across all 8 bars (clamped only by `barFocus`).
// -----------------------------------------------------------------------------

describe('buildFillMidi — barCount matrix {2, 4, 8}', () => {
  const BAR_COUNTS = [2, 4, 8] as const;

  it.each(BAR_COUNTS)('barCount=%d: activeEndBar equals barCount for every family', (barCount) => {
    for (const family of ALL_FAMILIES) {
      const out = buildFillMidi({
        family,
        params: canonicalParams({ barCount, barFocus: 1 }),
      });
      expect(out.activeEndBar).toBe(barCount);
    }
  });

  it.each(BAR_COUNTS)(
    'barCount=%d, barFocus=1: activeStartBar equals barCount (last bar only)',
    (barCount) => {
      for (const family of ALL_FAMILIES) {
        const out = buildFillMidi({
          family,
          params: canonicalParams({ barCount, barFocus: 1 }),
        });
        expect(out.activeStartBar).toBe(barCount);
      }
    },
  );

  it.each(BAR_COUNTS)(
    'barCount=%d: every emitted note lands inside [1..barCount*4+1) (with jitter slack)',
    (barCount) => {
      for (const family of ALL_FAMILIES) {
        const out = buildFillMidi({
          family,
          params: canonicalParams({ barCount, barFocus: 1 }),
        });
        for (const n of out.notes) {
          expect(noteInBarWindow(n, out.activeStartBar, barCount)).toBe(true);
        }
      }
    },
  );

  it('barCount=2 with barFocus=3 clamps so notes never spill past bar 2', () => {
    for (const family of ALL_FAMILIES) {
      const out = buildFillMidi({
        family,
        params: canonicalParams({ barCount: 2, barFocus: 3 }),
      });
      // Effective focus = min(3, 2) = 2 → activeStartBar = 1.
      expect(out.activeStartBar).toBe(1);
      expect(out.activeEndBar).toBe(2);
      for (const n of out.notes) {
        expect(n.startBeatAbs).toBeLessThan(9.2);
      }
    }
  });

  it('barCount=8 with barFocus=3 places notes only in the last 3 bars', () => {
    for (const family of ALL_FAMILIES) {
      const out = buildFillMidi({
        family,
        params: canonicalParams({ barCount: 8, barFocus: 3 }),
      });
      expect(out.activeStartBar).toBe(6);
      expect(out.activeEndBar).toBe(8);
      const firstBeat = out.notes[0].startBeatAbs;
      expect(firstBeat).toBeGreaterThanOrEqual(20.8);
      const lastBeat = out.notes[out.notes.length - 1].startBeatAbs;
      expect(lastBeat).toBeLessThan(33.2);
    }
  });

  it('crash-hit lands on the LAST bar downbeat, scaling with barCount', () => {
    const expectedDownbeats: Record<2 | 4 | 8, number> = { 2: 5, 4: 13, 8: 29 };
    for (const barCount of BAR_COUNTS) {
      const out = buildFillMidi({
        family: 'crash-hit',
        params: canonicalParams({ barCount, barFocus: 1 }),
      });
      expect(out.notes).toHaveLength(1);
      expect(out.notes[0].startBeatAbs).toBe(expectedDownbeats[barCount]);
      expect(out.notes[0].velocity).toBe(127);
    }
  });

  it.each(BAR_COUNTS)(
    'barCount=%d: deterministic across 20 invocations',
    (barCount) => {
      const args: BuildFillMidiArgs = {
        family: 'snare-roll',
        params: canonicalParams({ barCount, barFocus: 1 }),
      };
      const first = buildFillMidi(args);
      for (let i = 0; i < 20; i++) {
        expect(buildFillMidi(args)).toEqual(first);
      }
    },
  );
});
