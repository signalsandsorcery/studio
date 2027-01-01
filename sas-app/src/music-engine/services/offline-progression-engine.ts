/**
 * Offline (no-LLM) chord-progression engine.
 *
 * WHY THIS EXISTS
 * ---------------
 * The legacy offline path picked ONE template from a tiny hand-authored pool
 * (`PROGRESSIONS[style][mode]`, ~4-5 entries) and tiled it to fill the bar
 * count. Across a whole album that pool repeats almost immediately — every
 * blank scene and every 🎲 shuffle in the same key+genre landed on the same
 * handful of shapes (most visibly a generic I-IV-V-I), just transposed.
 *
 * This module replaces the "pick one template" step with a small
 * functional-harmony grammar (Tonic / Sub-dominant / Dominant Markov walk) that
 * composes a fresh progression of EXACTLY `bars` chords on every call. The
 * surface is combinatorially large, so repeats are rare, while every bar still
 * resolves in-key and the phrase still cadences.
 *
 * CONTRACT (load-bearing — covered by chord-progression-generator.test.ts)
 * -----------------------------------------------------------------------
 * - Returns EXACTLY `bars` Roman-numeral tokens, one per bar (no tiling — the
 *   caller expands each to beats).
 * - Every token is a key of `MAJOR_CHORD_QUALITIES` / `MINOR_CHORD_QUALITIES`
 *   so `romanToChord` resolves it to a real in-key chord with zero drift.
 * - NON-static styles stay strictly diatonic (the regression net forbids
 *   out-of-key roots like F/Bb in E minor — it guards a real past "refresh →
 *   wrong key" bug). In minor, bVI/bVII/bIII coincide with the natural VI/VII/
 *   III, so we use the plain diatonic degrees; the only truly chromatic borrowed
 *   chord (bII) is reserved for explicitly static/vamp genres.
 * - STATIC styles (techno/house/minimal/…) stay sparse — a 1-2 chord vamp — so
 *   they read as a groove, not a forced cadence (that was the "I-IV-V-I on a
 *   techno track" complaint). This also keeps `minimal` within its ≤3-unique
 *   regression guarantee.
 * - `rng` is injectable for deterministic tests; defaults to `Math.random`.
 *
 * The hand-authored `PROGRESSIONS` table is retained elsewhere as (a) LLM
 * style-seed examples and (b) the last-resort fallback for callers that bypass
 * this engine.
 */

export interface OfflineProgressionOptions {
  mode: 'major' | 'minor';
  /** Style key (as returned by detectStyle) used to bias the grammar. */
  style?: string;
  /** Number of bars (one chord per bar). Typically 2 | 4 | 8 | 16. */
  bars: number;
  /** Injectable RNG for deterministic tests. Defaults to Math.random. */
  rng?: () => number;
}

type HarmonicFunction = 'T' | 'S' | 'D';

interface FunctionBuckets {
  /** Plain triads for this function. */
  triads: string[];
  /** 7th / extended flavors for this function. */
  sevenths: string[];
}

interface ModeVocabulary {
  T: FunctionBuckets;
  S: FunctionBuckets;
  D: FunctionBuckets;
}

/**
 * Roman tokens grouped by harmonic function. Every token is a key of the quality
 * tables in chord-progression-generator.ts (so romanToChord never degrades one
 * to a bare `:maj`) AND is DIATONIC to its mode (so non-static progressions stay
 * in-key). In minor, VII/VI/III are the natural subtonic/submediant/mediant
 * (D:maj/C:maj/G:maj in E minor) — all diatonic.
 */
const MAJOR_VOCAB: ModeVocabulary = {
  T: { triads: ['I', 'vi', 'iii'], sevenths: ['IMaj7', 'VIm7', 'IIIm7'] },
  S: { triads: ['IV', 'ii'], sevenths: ['IVMaj7', 'IIm7'] },
  D: { triads: ['V', 'vii'], sevenths: ['V7'] },
};

const MINOR_VOCAB: ModeVocabulary = {
  // III / VI are tonic-function substitutes (share tones with i); both diatonic.
  T: { triads: ['i', 'III', 'VI'], sevenths: ['Im7', 'IIIMaj7', 'VIMaj7'] },
  S: { triads: ['iv', 'ii'], sevenths: ['IVm7', 'IIm7b5'] },
  // V7 gives the strong harmonic-minor pull; VII (subtonic) is the Aeolian
  // cadence. Both roots are diatonic to natural/harmonic minor.
  D: { triads: ['V', 'VII'], sevenths: ['V7'] },
};

/** Single-tonic token (kept to ONE root) for static vamps. */
const STATIC_TONIC = { major: 'I', minor: 'i' } as const;

/**
 * Neighbor chords a static vamp may lean on (besides the tonic). For static
 * genres a chromatic borrowed chord (bVII / bVI) is idiomatic — e.g. the
 * i-bVII vamp of techno, or the I-bVII of a minimal-house riff. Bounded to ONE
 * neighbor per progression so the vamp stays ≤ 2 distinct chords.
 */
const STATIC_NEIGHBORS = {
  major: ['IV', 'V', 'vi', 'bVII'],
  minor: ['iv', 'VII', 'VI', 'bVII'],
} as const;

interface GenreFlavor {
  /** Probability a bar ADVANCES function vs. repeating (vamp). 0..1. */
  motion: number;
  /** Probability of choosing a 7th/extended flavor over a plain triad. 0..1. */
  prefer7ths: number;
  /** Static = a sparse 1-2 chord vamp instead of a cadenced progression. */
  static: boolean;
}

const DEFAULT_FLAVOR: GenreFlavor = { motion: 0.7, prefer7ths: 0.15, static: false };

/**
 * Per-style flavor overrides. Keys match the style names detectStyle returns.
 * Genres that are LEGITIMATELY static (techno/house/minimal → a vamp) stay near
 * a 1-2 chord groove instead of being forced through a generic cadence — that
 * was the core "I-IV-V-I on a techno track" complaint.
 */
const STYLE_FLAVORS: Record<string, Partial<GenreFlavor>> = {
  // Static / vamp-driven electronic
  electronic: { static: true, motion: 0.3, prefer7ths: 0.1 },
  minimal: { static: true, motion: 0.22, prefer7ths: 0.1 },
  dubstep: { static: true, motion: 0.3, prefer7ths: 0.05 },
  psytrance: { static: true, motion: 0.28, prefer7ths: 0.05 },
  industrial: { static: true, motion: 0.3, prefer7ths: 0.05 },
  // 7th / extended-heavy (still diatonic — ii-V-I etc.)
  jazz: { motion: 0.78, prefer7ths: 0.85 },
  blues: { motion: 0.7, prefer7ths: 0.7 },
  bossanova: { motion: 0.75, prefer7ths: 0.8 },
  lofi: { motion: 0.6, prefer7ths: 0.75 },
  soul: { motion: 0.72, prefer7ths: 0.7 },
  rnb: { motion: 0.7, prefer7ths: 0.7 },
  deephouse: { static: true, motion: 0.35, prefer7ths: 0.7 },
  funk: { motion: 0.7, prefer7ths: 0.6 },
  disco: { motion: 0.72, prefer7ths: 0.5 },
  afrobeat: { motion: 0.55, prefer7ths: 0.5 },
  // Triad-forward
  punk: { motion: 0.75, prefer7ths: 0.0 },
  rock: { motion: 0.72, prefer7ths: 0.05 },
  pop: { motion: 0.7, prefer7ths: 0.12 },
};

function resolveFlavor(style?: string): GenreFlavor {
  const override = style ? STYLE_FLAVORS[style] : undefined;
  return { ...DEFAULT_FLAVOR, ...(override ?? {}) };
}

function pick<T>(arr: readonly T[], rng: () => number): T {
  return arr[Math.floor(rng() * arr.length)];
}

/** Weighted advance from the current harmonic function. */
function advanceFunction(current: HarmonicFunction, rng: () => number): HarmonicFunction {
  const r = rng();
  switch (current) {
    case 'T':
      // Tonic → pre-dominant (common) or straight to dominant.
      return r < 0.7 ? 'S' : 'D';
    case 'S':
      // Sub-dominant → dominant (resolve) or back to tonic (plagal-ish).
      return r < 0.75 ? 'D' : 'T';
    case 'D':
    default:
      // Dominant → tonic (resolve) or a deceptive step back to pre-dominant.
      return r < 0.8 ? 'T' : 'S';
  }
}

/** Choose a concrete Roman token for a function, honoring 7th preference. */
function chordForFunction(
  fn: HarmonicFunction,
  vocab: ModeVocabulary,
  flavor: GenreFlavor,
  rng: () => number
): string {
  const bucket = vocab[fn];
  const useSeventh = bucket.sevenths.length > 0 && rng() < flavor.prefer7ths;
  const pool = useSeventh ? bucket.sevenths : bucket.triads;
  return pick(pool, rng);
}

/**
 * Static vamp: tonic for most bars, an occasional single neighbor. Bounded to
 * <= 2 distinct chords so the groove reads as a vamp (and stays within the
 * `minimal` ≤3-unique regression guarantee). Variety across calls comes from
 * the chosen neighbor, the vamp rhythm, and the key.
 */
function generateStaticVamp(
  mode: 'major' | 'minor',
  bars: number,
  flavor: GenreFlavor,
  rng: () => number
): string[] {
  const tonic = STATIC_TONIC[mode];
  const neighbor = pick(STATIC_NEIGHBORS[mode], rng);
  const result: string[] = [tonic];
  for (let bar = 1; bar < bars; bar++) {
    result.push(rng() < flavor.motion ? neighbor : tonic);
  }
  return result;
}

/**
 * Functional progression: a Tonic/Sub-dominant/Dominant Markov walk with a
 * turnaround cadence in the final phrase, kept strictly diatonic.
 */
function generateFunctionalProgression(
  vocab: ModeVocabulary,
  bars: number,
  flavor: GenreFlavor,
  rng: () => number
): string[] {
  // 4-bar phrase periods so 8/16-bar scenes "develop" rather than repeat one
  // cell: tonic is re-established at each period boundary, the strong
  // turnaround cadence lands only in the final period.
  const PERIOD = 4;
  const lastPeriodStart = bars > PERIOD ? bars - (((bars - 1) % PERIOD) + 1) : 0;

  const result: string[] = [];
  let fn: HarmonicFunction = 'T';
  let lastChord = '';

  for (let bar = 0; bar < bars; bar++) {
    const isBarOne = bar === 0;
    const isPeriodStart = bar % PERIOD === 0;
    const barsRemaining = bars - 1 - bar;
    const inFinalPeriod = bar >= lastPeriodStart;
    let reuse = false;

    if (isBarOne) {
      fn = 'T';
    } else if (isPeriodStart) {
      // Re-establish tonic at each 4-bar phrase boundary (most of the time).
      fn = rng() < 0.7 ? 'T' : advanceFunction(fn, rng);
    } else if (inFinalPeriod && barsRemaining === 1) {
      // Penultimate bar of the final period → pre-dominant (sets up the cadence).
      fn = 'S';
    } else if (inFinalPeriod && barsRemaining === 0) {
      // Final bar → dominant, so the loop pulls back to the tonic on bar 1.
      fn = 'D';
    } else if (rng() < flavor.motion) {
      fn = advanceFunction(fn, rng);
    } else {
      // Stay on the current function — hold the previous chord (a vamp moment).
      reuse = lastChord !== '';
    }

    const chord = reuse ? lastChord : chordForFunction(fn, vocab, flavor, rng);
    result.push(chord);
    lastChord = chord;
  }

  if (flavor.prefer7ths >= 0.7 && result.length > 0) {
    const seventhTokens = new Set([...vocab.T.sevenths, ...vocab.S.sevenths, ...vocab.D.sevenths]);
    if (!result.some(token => seventhTokens.has(token))) {
      const fallbackPool = vocab[fn].sevenths;
      if (fallbackPool.length > 0) {
        result[result.length - 1] = pick(fallbackPool, rng);
      }
    }
  }

  return result;
}

/**
 * Compose a fresh in-key progression of EXACTLY `bars` Roman-numeral tokens.
 */
export function generateProgressionRomans(opts: OfflineProgressionOptions): string[] {
  const { mode, style, bars } = opts;
  const rng = opts.rng ?? Math.random;
  const safeBars = Math.max(1, Math.floor(bars));
  const flavor = resolveFlavor(style);

  if (flavor.static) {
    return generateStaticVamp(mode, safeBars, flavor, rng);
  }
  const vocab = mode === 'minor' ? MINOR_VOCAB : MAJOR_VOCAB;
  return generateFunctionalProgression(vocab, safeBars, flavor, rng);
}
