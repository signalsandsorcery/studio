/**
 * Heavy integration test: chord-progression bar-length math.
 *
 * The pivot from project-wide locked bars to per-scene bars introduces
 * a class of subtle off-by-one bugs in chord-grid construction. This
 * suite exercises the full prompt → contract → chord-array path for
 * each `bars ∈ {2, 4, 8, 16}` and asserts:
 *
 *   1. The returned chord array length is exactly `bars * 4`
 *      (one chord per quarter-beat, four quarter-beats per bar).
 *   2. Every chord in the array is a well-formed `Root:type` token
 *      that round-trips through parseChordString → buildChordString.
 *   3. Chord changes only happen on bar boundaries — i.e. all four
 *      quarter-beats inside any single bar share the same chord.
 *      This is the "no event crosses a chord change" rule from
 *      docs/transition-generator.md (canonical contract rule #5)
 *      lifted to chord generation.
 *   4. Each bar's chord matches what the romanToChord-from-progression
 *      pipeline would produce given the LLM's progression pattern,
 *      cycled to fill `bars` bars (not just the first 4).
 *
 * The contract-description LLM call is mocked to keep the test
 * deterministic. The chord-generation arithmetic itself is real.
 */

import { generateContractFromPrompt } from '../contract-prompt-service';
import {
  parseChordString,
  buildChordString,
} from '../../song-schema';
import { romanToChord } from '../chord-progression-generator';

jest.mock('../contract-description-extractor', () => ({
  extractFromDescription: jest.fn(),
  getRandomKey: jest.fn(() => ({ tonic: 'C', mode: 'major' as const })),
  getRandomProgression: jest.fn(() => ['I', 'V', 'vi', 'IV']),
}));

import { extractFromDescription, type ExtractionResult } from '../contract-description-extractor';

const mockExtract = extractFromDescription as jest.MockedFunction<
  typeof extractFromDescription
>;

const FIXTURE: ExtractionResult = {
  key: { tonic: 'C', mode: 'major' },
  progression: ['I', 'V', 'vi', 'IV'],
  bpm: 120,
  genre: 'pop',
  fallbacks: { key: false, progression: false, bpm: false },
  extracted: {
    key: 'C major',
    progression: 'I-V-vi-IV',
    bpm: '120',
    genre: 'pop',
    reasoning: null,
    rawJson: null,
  },
};

describe('chord-progression bar-length math (integration)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExtract.mockResolvedValue(FIXTURE);
  });

  describe.each([2, 4, 8, 16] as const)('bars=%i', (bars: 2 | 4 | 8 | 16) => {
    it(`returns exactly bars * 4 = ${bars * 4} chord entries`, async () => {
      const result = await generateContractFromPrompt('test', bars);
      expect(result.success).toBe(true);
      expect(result.chords).toBeDefined();
      expect(result.chords!.length).toBe(bars * 4);
    });

    it('every chord round-trips through parseChordString → buildChordString', async () => {
      const result = await generateContractFromPrompt('test', bars);
      for (const chordStr of result.chords!) {
        const parsed = parseChordString(chordStr);
        const rebuilt = buildChordString(parsed.root, parsed.type);
        expect(rebuilt).toBe(chordStr);
      }
    });

    it('chord changes only on bar boundaries (no event crosses a chord change)', async () => {
      const result = await generateContractFromPrompt('test', bars);
      const chords = result.chords!;
      // For each bar, all four quarter-beat slots must hold the same chord.
      for (let bar = 0; bar < bars; bar++) {
        const slots = chords.slice(bar * 4, (bar + 1) * 4);
        expect(slots).toHaveLength(4);
        const first = slots[0];
        for (let i = 1; i < 4; i++) {
          expect(slots[i]).toBe(first);
        }
      }
    });

    it('progression pattern cycles to fill the full bar count', async () => {
      const result = await generateContractFromPrompt('test', bars);
      const chords = result.chords!;
      // The fixture progression is ['I', 'V', 'vi', 'IV'] in C major.
      // Each roman numeral occupies one bar; pattern repeats every 4 bars.
      const expectedPerBar = FIXTURE.progression.map(roman =>
        romanToChord(roman, FIXTURE.key.tonic, FIXTURE.key.mode, false)
      );
      for (let bar = 0; bar < bars; bar++) {
        const expected = expectedPerBar[bar % expectedPerBar.length];
        const actual = chords[bar * 4]; // first slot of this bar
        expect(actual).toBe(expected);
      }
    });

    it('total beats covered === bars * 4 (no leftover, no padding)', async () => {
      const result = await generateContractFromPrompt('test', bars);
      // Length is the only invariant here — already covered above —
      // but assert no chord is the literal empty/invalid string.
      for (const c of result.chords!) {
        expect(c).toMatch(/^[A-G](#|b)?:[A-Za-z0-9]+$/);
      }
    });
  });

  it('default bars=4 produces 16 chord entries (regression guard)', async () => {
    const result = await generateContractFromPrompt('test');
    expect(result.chords).toHaveLength(16);
  });

  it('fallback path (LLM throws) still respects bars parameter', async () => {
    mockExtract.mockRejectedValue(new Error('extractor blew up'));
    for (const bars of [2, 4, 8, 16] as const) {
      const result = await generateContractFromPrompt('test', bars);
      expect(result.usedDefaults).toBe(true);
      expect(result.chords).toHaveLength(bars * 4);
    }
  });

  // ==========================================================================
  // Stored-prompt REGENERATION matrix (riff-daddy bug — bars 9-16 had no chords)
  //
  // Regeneration re-sends the STORED contract_prompt, which can carry a stale
  // bar count. barsAuthority:'caller' must compose to the REGEN length and fill
  // EVERY bar. Here the extractor is mocked but the chord arithmetic is real,
  // so we prove the concrete grid — not just a reported length — has no gap.
  // ==========================================================================
  describe('barsAuthority:caller regeneration (real chord grid, no gap)', () => {
    it('reproduces & fixes the riff-daddy case: "8 bars…" regenerated at 16 fills bars 9-16', async () => {
      mockExtract.mockResolvedValue({
        ...FIXTURE,
        key: { tonic: 'F', mode: 'minor' },
        bars: null,
      });

      const result = await generateContractFromPrompt(
        '8 bars in f minor, 3 f minor chords than a different chord on bar 4, 8, 12, 16',
        16,
        undefined,
        { barsAuthority: 'caller' },
      );

      expect(result.effectiveBars).toBe(16);
      const chords = result.chords!;
      expect(chords).toHaveLength(64); // 16 bars × 4 beats

      // Every bar — crucially bars 9-16 (indices 8-15) — has a real chord in its
      // first beat slot. Before the fix these slots were undefined (the gap).
      for (let bar = 0; bar < 16; bar++) {
        const chordAtBarStart = chords[bar * 4];
        expect(chordAtBarStart).toBeDefined();
        const parsed = parseChordString(chordAtBarStart);
        expect(buildChordString(parsed.root, parsed.type)).toBe(chordAtBarStart);
      }
    });

    // (storedPromptBarText, regenBars) — the stored text disagrees with the
    // regen length in both directions and by several ratios.
    describe.each([
      ['8 bars in f minor', 16 as const],
      ['16 bars evolving pad', 8 as const],
      ['4 bars quick loop', 16 as const],
      ['16 bar builder', 2 as const],
      ['2 bar stab', 4 as const],
    ])('stored prompt %p regenerated at %i bars', (storedPrompt, regenBars) => {
      it(`composes exactly ${regenBars * 4} beat-chords, one per beat, no gap`, async () => {
        mockExtract.mockResolvedValue({ ...FIXTURE, bars: null });

        const result = await generateContractFromPrompt(storedPrompt, regenBars, undefined, {
          barsAuthority: 'caller',
        });

        expect(result.effectiveBars).toBe(regenBars);
        const chords = result.chords!;
        // Exactly regenBars*4 — never the stale count baked into the prompt.
        expect(chords).toHaveLength(regenBars * 4);
        // Contiguous: no undefined slot anywhere in the grid.
        expect(chords.every((c) => typeof c === 'string' && c.length > 0)).toBe(true);
      });
    });
  });
});
