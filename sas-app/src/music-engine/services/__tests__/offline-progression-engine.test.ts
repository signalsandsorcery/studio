import { generateProgressionRomans } from '../offline-progression-engine';
import {
  romanToChord,
  MAJOR_CHORD_QUALITIES,
  MINOR_CHORD_QUALITIES,
} from '../chord-progression-generator';

/** Deterministic PRNG so the assertions below are reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALLOWED_BARS = [2, 4, 8, 16] as const;
const MAJOR_TONIC_TOKENS = new Set(['I', 'vi', 'iii', 'IMaj7', 'VIm7', 'IIIm7']);
const MINOR_TONIC_TOKENS = new Set(['i', 'III', 'VI', 'Im7', 'IIIMaj7', 'VIMaj7']);
const MAJOR_DOMINANT_TOKENS = new Set(['V', 'vii', 'V7']);
const MINOR_DOMINANT_TOKENS = new Set(['V', 'VII', 'V7']);

describe('offline-progression-engine', () => {
  describe('length contract', () => {
    it.each(ALLOWED_BARS)('returns exactly %i tokens (major)', (bars) => {
      const romans = generateProgressionRomans({ mode: 'major', style: 'pop', bars, rng: mulberry32(bars) });
      expect(romans).toHaveLength(bars);
    });

    it.each(ALLOWED_BARS)('returns exactly %i tokens (minor)', (bars) => {
      const romans = generateProgressionRomans({ mode: 'minor', style: 'pop', bars, rng: mulberry32(bars + 99) });
      expect(romans).toHaveLength(bars);
    });

    it('clamps non-positive / fractional bars to at least one token', () => {
      expect(generateProgressionRomans({ mode: 'major', bars: 0, rng: mulberry32(1) })).toHaveLength(1);
      expect(generateProgressionRomans({ mode: 'major', bars: 3.7, rng: mulberry32(2) })).toHaveLength(3);
    });
  });

  describe('in-key vocabulary (no romanToChord drift)', () => {
    it('every emitted token resolves through the quality table for its mode (static + non-static)', () => {
      const styles = ['pop', 'minimal', 'electronic', 'jazz', 'punk'];
      for (let seed = 1; seed <= 200; seed++) {
        const mode = seed % 2 === 0 ? 'major' : 'minor';
        const style = styles[seed % styles.length];
        const table = mode === 'major' ? MAJOR_CHORD_QUALITIES : MINOR_CHORD_QUALITIES;
        const romans = generateProgressionRomans({ mode, style, bars: 16, rng: mulberry32(seed) });
        for (const token of romans) {
          // A token absent from the table would silently degrade to ":maj" —
          // the engine must only emit tokens the resolver knows.
          expect(table).toHaveProperty(token);
        }
      }
    });

    it('produces well-formed chords for many keys (both modes, static + non-static)', () => {
      const cases = [
        { tonic: 'C', mode: 'minor' as const, style: 'pop' },
        { tonic: 'F#', mode: 'minor' as const, style: 'minimal' },
        { tonic: 'Bb', mode: 'major' as const, style: 'pop' },
        { tonic: 'Eb', mode: 'major' as const, style: 'electronic' },
      ];
      for (const { tonic, mode, style } of cases) {
        const romans = generateProgressionRomans({ mode, style, bars: 8, rng: mulberry32(tonic.length * 7) });
        for (const roman of romans) {
          const chord = romanToChord(roman, tonic, mode);
          expect(chord).toMatch(/^[A-G][#b]?:[a-z0-9]+$/i); // "Root:quality"
        }
      }
    });
  });

  describe('variety (the core fix)', () => {
    it('generates many distinct progressions, not a handful of templates', () => {
      const seen = new Set<string>();
      for (let seed = 1; seed <= 200; seed++) {
        const romans = generateProgressionRomans({ mode: 'major', style: 'pop', bars: 4, rng: mulberry32(seed) });
        seen.add(romans.join('-'));
      }
      // The legacy pool had ~5 templates; the engine should blow past that.
      expect(seen.size).toBeGreaterThan(30);
    });
  });

  describe('cadence', () => {
    it('non-static genres start on tonic and end on a dominant (loops back)', () => {
      for (let seed = 1; seed <= 100; seed++) {
        const major = generateProgressionRomans({ mode: 'major', style: 'pop', bars: 8, rng: mulberry32(seed) });
        expect(MAJOR_TONIC_TOKENS.has(major[0])).toBe(true);
        expect(MAJOR_DOMINANT_TOKENS.has(major[major.length - 1])).toBe(true);

        const minor = generateProgressionRomans({ mode: 'minor', style: 'pop', bars: 8, rng: mulberry32(seed + 500) });
        expect(MINOR_TONIC_TOKENS.has(minor[0])).toBe(true);
        expect(MINOR_DOMINANT_TOKENS.has(minor[minor.length - 1])).toBe(true);
      }
    });
  });

  describe('genre flavor', () => {
    it('static genres (techno/minimal) stay sparser than pop', () => {
      const avgDistinct = (style: string): number => {
        let total = 0;
        const runs = 60;
        for (let seed = 1; seed <= runs; seed++) {
          const romans = generateProgressionRomans({ mode: 'minor', style, bars: 8, rng: mulberry32(seed) });
          total += new Set(romans).size;
        }
        return total / runs;
      };
      // electronic/minimal are vamp-driven → fewer distinct chords than pop.
      expect(avgDistinct('minimal')).toBeLessThan(avgDistinct('pop'));
      expect(avgDistinct('electronic')).toBeLessThan(avgDistinct('pop'));
    });
  });
});
