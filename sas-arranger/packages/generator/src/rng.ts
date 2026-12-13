/**
 * Deterministic path-keyed RNG (blueprint §5): every decision draws from
 * sha256(seed | path...), so regenerating one block never reshuffles others,
 * and the same inputs always produce the same contract.
 */
import { createHash } from 'node:crypto';

export interface Rng {
  /** Uniform float in [0, 1). */
  float(...path: Array<string | number>): number;
  /** Uniform integer in [0, n). */
  int(n: number, ...path: Array<string | number>): number;
  /** Pick one element, optionally excluding a value (falls back if pool empties). */
  pick<T>(options: readonly T[], exclude: T | null, ...path: Array<string | number>): T;
  /**
   * Weighted pick on the SAME draw as `pick` (brain-0.16.0, duel priors):
   * a cumulative walk over `weightOf(option)`. With uniform weights it lands
   * on exactly the index `pick` would — priors only ever *bend* a stream,
   * never replace it. Non-positive/NaN weights count as 0; if every weight
   * is 0 the pick is uniform.
   */
  weightedPick<T>(
    options: readonly T[],
    exclude: T | null,
    weightOf: (option: T) => number,
    ...path: Array<string | number>
  ): T;
}

export function makeRng(seed: number): Rng {
  const draw = (path: Array<string | number>): number => {
    const digest = createHash('sha256')
      .update(`${seed}|${path.join('/')}`)
      .digest();
    // 6 bytes → 48-bit uniform.
    return digest.readUIntBE(0, 6) / 2 ** 48;
  };
  return {
    float: (...path) => draw(path),
    int: (n, ...path) => Math.floor(draw(path) * n) % Math.max(1, n),
    pick: (options, exclude, ...path) => {
      const pool = exclude === null ? [...options] : options.filter((o) => o !== exclude);
      const effective = pool.length > 0 ? pool : [...options];
      return effective[Math.floor(draw(path) * effective.length) % effective.length];
    },
    weightedPick: (options, exclude, weightOf, ...path) => {
      const pool = exclude === null ? [...options] : options.filter((o) => o !== exclude);
      const effective = pool.length > 0 ? pool : [...options];
      const weights = effective.map((o) => {
        const w = weightOf(o);
        return Number.isFinite(w) && w > 0 ? w : 0;
      });
      const total = weights.reduce((a, b) => a + b, 0);
      if (total <= 0) {
        return effective[Math.floor(draw(path) * effective.length) % effective.length];
      }
      const target = draw(path) * total;
      let acc = 0;
      for (let i = 0; i < effective.length; i++) {
        acc += weights[i];
        if (target < acc) return effective[i];
      }
      return effective[effective.length - 1];
    },
  };
}
