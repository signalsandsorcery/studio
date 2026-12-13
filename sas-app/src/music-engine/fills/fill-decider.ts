/**
 * Fill decider — the PURE family/param picker for programmed drum fills.
 *
 * Given a seed (and optional family/density/role constraints), deterministically
 * decides WHICH fill family fires and WITH WHICH parameters. The realised MIDI
 * is then produced by `fill-patterns.ts:buildFillMidi`.
 *
 * Design goals:
 *   1. **Deterministic per seed.** Same seed + same constraints → byte-identical
 *      decision, always. A caller that wants reproducibility passes a stable
 *      numeric seed; a caller that wants a fresh roll passes a new one.
 *   2. **Varied across seeds.** Different seeds produce a spread of families +
 *      density + character knobs so back-to-back fills feel distinct.
 *   3. **Constrainable.** An explicit `family` / `density` (e.g. from a tool
 *      input) overrides the random pick; an `availableRoles` set narrows the
 *      family pool to those a scene can actually back with a preset.
 *
 * RNG: cyrb128 → mulberry32. Pure TS, zero deps, fully deterministic. Both
 * primitives are the well-known public-domain implementations by Bryc
 * (https://github.com/bryc/code/blob/master/jshash/PRNGs.md).
 *
 * Relocated to `src/music-engine/fills/` (was the
 * `decideProgrammedFill` half of `services/transition-fill-variety.ts`) when
 * the legacy transition pipeline was retired. The dead "chop mutation" half
 * (`decideFillVariety` + reverse/kick/stutter/ghost coin-flips) was dropped.
 */

import { DRUM_ROLES } from '../constants/instrument-classification';
import {
  FILL_FAMILIES,
  type FillDensityLevel,
  type FillFamily,
  type FillParams,
  type FillRoleFamily,
} from './fill-patterns';

/**
 * A fill decision — whether a MIDI drum fill should be produced, and if so,
 * which family + parameters to use.
 *
 *   { enabled: false }                       → no fill (no drum-capable role).
 *   { enabled: true, family, ..., params }   → produce this fill.
 */
export type FillDecision =
  | { enabled: false }
  | {
      enabled: true;
      family: FillFamily;
      /** Which drum role family this fill targets — used to pick a preset. */
      targetRoleFamily: FillRoleFamily;
      params: FillParams;
    };

export interface DecideFillArgs {
  /**
   * Seed for the deterministic pick. Accepts a string (hashed via cyrb128) or
   * a 32-bit number used directly. Same seed → identical decision.
   */
  seed: string | number;
  /**
   * Loop length in bars of the destination scene. Fill MIDI is parameterized
   * on this so a 2-bar scene does not produce notes in bars 3-4 and an 8-bar
   * scene can carry a fill across bars 6-8. Defaults to 4.
   */
  barCount?: 2 | 4 | 8;
  /**
   * Optional explicit family override — replaces the random pick (still draws
   * the same PRNG bits for the other knobs so unrelated params stay stable).
   */
  family?: FillFamily;
  /** Optional explicit density override — replaces the random pick. */
  density?: FillDensityLevel;
  /**
   * Optional set of drum roles the destination scene can back with a preset.
   * When provided, the family pool is narrowed to families whose target role
   * is supported (with a graceful fallback to ALL families when none match —
   * the caller's preset layer covers the gap). When omitted, every family is
   * eligible (the common "manual fill, any kit" case).
   */
  availableRoles?: readonly string[];
}

/**
 * Map each FillFamily to the drum-role tokens that can back it. A generic
 * 'drums' kit is accepted for every family (it contains kicks/snares/hats/etc).
 */
const FAMILY_ELIGIBILITY: Record<FillFamily, readonly string[]> = {
  'kick-ramp':   ['kicks', 'drums', '808s'],
  'kick-pulse':  ['kicks', 'drums', '808s'],
  'snare-roll':  ['snares', 'drums'],
  'snare-build': ['snares', 'drums'],
  'hat-run':     ['hats', 'drums'],
  'perc-fill':   ['perc', 'drums'],
  'crash-hit':   ['cymbals', 'drums'],
  'ghost-tease': ['kicks', 'snares', 'drums', '808s'],
};

/**
 * Map a FillFamily to the target drum role family it wants a preset from.
 */
const FAMILY_TARGET_ROLE: Record<FillFamily, FillRoleFamily> = {
  'kick-ramp':   'kicks',
  'kick-pulse':  'kicks',
  'snare-roll':  'snares',
  'snare-build': 'snares',
  'hat-run':     'hats',
  'perc-fill':   'perc',
  'crash-hit':   'cymbals',
  'ghost-tease': 'kicks',
};

/**
 * Deterministically decide a fill family + parameters from a seed.
 *
 * PRNG draw order (fixed — do not reorder; reordering changes every seed's
 * output):
 *   familyIdx → barFocus → subdivision → velocityCurve → densityLevel
 *     → swing → accentPattern → humanizationSeed32 → noteChoiceSeed32
 */
export function decideFill(args: DecideFillArgs): FillDecision {
  const barCount = args.barCount ?? 4;
  const seedNum = typeof args.seed === 'number' ? args.seed >>> 0 : cyrb128(args.seed)[0];
  const rand = mulberry32(seedNum);

  // Build the eligible-family pool. When the caller restricts to a scene's
  // available drum roles, intersect; otherwise every family is fair game.
  let familyPool: readonly FillFamily[] = FILL_FAMILIES;
  if (args.availableRoles && args.availableRoles.length > 0) {
    const roleSet = normalizeRoleSet(args.availableRoles);
    if (roleSet.size === 0) {
      // The caller passed roles but none are drum roles → nothing to back a
      // fill. (A purely melodic scene.) Burn no extra logic — report disabled.
      return { enabled: false };
    }
    const eligible = FILL_FAMILIES.filter((fam) =>
      FAMILY_ELIGIBILITY[fam].some((r) => roleSet.has(r)),
    );
    familyPool = eligible.length > 0 ? eligible : FILL_FAMILIES;
  }

  // PRNG draws — keep this order stable.
  const familyRoll = rand();
  const barFocusRoll = rand();
  const subdivisionRoll = rand();
  const velocityCurveRoll = rand();
  const densityRoll = rand();
  const swingRoll = rand();
  const accentRoll = rand();
  const humanizationSeed = Math.floor(rand() * 0x1_0000_0000);
  const noteChoiceSeed = Math.floor(rand() * 0x1_0000_0000);

  const family =
    args.family ?? (familyPool[Math.floor(familyRoll * familyPool.length)] ?? familyPool[0]);

  const barFocus = (barFocusRoll < 0.34 ? 1 : barFocusRoll < 0.75 ? 2 : 3) as 1 | 2 | 3;
  const subdivision: 8 | 16 | 32 | 'dotted-8' =
    subdivisionRoll < 0.25 ? 8 :
    subdivisionRoll < 0.6 ? 16 :
    subdivisionRoll < 0.85 ? 32 : 'dotted-8';
  const velocityCurve: FillParams['velocityCurve'] =
    velocityCurveRoll < 0.4 ? 'linear' :
    velocityCurveRoll < 0.6 ? 'exp' :
    velocityCurveRoll < 0.75 ? 'reverse' :
    velocityCurveRoll < 0.9 ? 'two-stage' : 'constant';
  const densityLevel: FillDensityLevel = args.density ?? (
    densityRoll < 0.33 ? 'sparse' :
    densityRoll < 0.66 ? 'medium' : 'dense'
  );
  const swing: 0 | 0.55 | 0.6 =
    swingRoll < 0.6 ? 0 :
    swingRoll < 0.85 ? 0.55 : 0.6;
  const accentPattern: FillParams['accentPattern'] =
    accentRoll < 0.3 ? 'every' :
    accentRoll < 0.6 ? 'alt' :
    accentRoll < 0.85 ? 'downbeat' : 'synco';

  return {
    enabled: true,
    family,
    targetRoleFamily: FAMILY_TARGET_ROLE[family],
    params: {
      barCount,
      barFocus,
      subdivision,
      velocityCurve,
      densityLevel,
      swing,
      humanizationSeed,
      accentPattern,
      noteChoiceSeed,
    },
  };
}

/**
 * Canonicalize a list of role strings to lowercase, trimmed, whitespace-
 * collapsed tokens, and intersect with `DRUM_ROLES`. Tolerates compound
 * strings like "drums + perc" by tokenizing on whitespace.
 */
export function normalizeRoleSet(raw: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const r of raw) {
    if (typeof r !== 'string') continue;
    const normalized = r.toLowerCase().replace(/[\s_-]+/g, ' ').trim();
    if (DRUM_ROLES.has(normalized)) {
      out.add(normalized);
      continue;
    }
    for (const token of normalized.split(/\s+/)) {
      if (DRUM_ROLES.has(token)) out.add(token);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Deterministic RNG — cyrb128 hash + mulberry32 PRNG (public domain).
// ---------------------------------------------------------------------------

/**
 * cyrb128 — a tiny, public-domain 128-bit string hash by Bryc. Produces
 * four 32-bit unsigned integers that are well-suited as seeds for the
 * mulberry32 PRNG.
 */
function cyrb128(str: string): [number, number, number, number] {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let i = 0; i < str.length; i++) {
    const k = str.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;
  return [h1 >>> 0, h2 >>> 0, h3 >>> 0, h4 >>> 0];
}

/**
 * mulberry32 — a well-known small 32-bit PRNG by Bryc. Returns a function
 * that yields uniformly distributed floats in [0, 1).
 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return function next(): number {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
