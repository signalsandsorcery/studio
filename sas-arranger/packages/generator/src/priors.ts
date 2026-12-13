/**
 * Duel priors (brain-0.16.0, P3) — what months of A/B picks add up to,
 * handed in by the gateway as one small per-project blob (computed from
 * the duel log by Bradley–Terry; see sas-gateway duel_priors.py). The brain
 * never reads a store: `priors` is an input like the seed, and the contract
 * records `generator.priors_hash` so the same (seed, inputs, priors) always
 * reproduces the same bytes. ABSENT priors ⇒ every draw is exactly today's.
 *
 * Shape (values are Bradley–Terry log-strengths, clipped to ±3; n = games):
 *   { v:1, hash, n_events,
 *     entry: { "<form_role>": { "<mode>": {s,n} }, "<form_role>|after:<prev_role>": {…} },
 *     unit:  { "<scene_id>/<alt_group_id>": { "<alt_group_order>": {s,n} }, …|after:… },
 *     lane:  {…}, treat: {…}, len: {…} }      // readback-only families for now
 */

export interface PriorCell {
  s: number;
  n: number;
}

export type PriorFamily = Record<string, Record<string, PriorCell>>;

export interface Priors {
  v: 1;
  hash: string;
  n_events?: number;
  entry?: PriorFamily;
  unit?: PriorFamily;
  lane?: PriorFamily;
  treat?: PriorFamily;
  len?: PriorFamily;
}

const CLIP = 3;

/** Strength as a multiplicative weight; 1 when the item is unknown. */
export function weightFor(
  priors: Priors | null | undefined,
  family: 'entry' | 'unit',
  context: string,
  prevFormRole: string | null | undefined,
  value: string,
  minN = 1
): number {
  const cell = cellFor(priors, family, context, prevFormRole, value);
  if (!cell || cell.n < minN) return 1;
  return Math.exp(Math.max(-CLIP, Math.min(CLIP, cell.s)));
}

/** The conditioned ("after:<prev>") cell outranks the unconditioned one. */
export function cellFor(
  priors: Priors | null | undefined,
  family: 'entry' | 'unit',
  context: string,
  prevFormRole: string | null | undefined,
  value: string
): PriorCell | null {
  const table = priors?.[family];
  if (!table) return null;
  const conditioned = prevFormRole ? table[`${context}|after:${prevFormRole}`] : undefined;
  const cell = conditioned?.[value] ?? table[context]?.[value];
  return cell && Number.isFinite(cell.s) && Number.isFinite(cell.n) ? cell : null;
}

/** True when the priors say anything (n ≥ minN) about this context. */
export function hasOpinion(
  priors: Priors | null | undefined,
  family: 'entry' | 'unit',
  context: string,
  prevFormRole: string | null | undefined,
  minN = 2
): boolean {
  const table = priors?.[family];
  if (!table) return false;
  const rows = [
    prevFormRole ? table[`${context}|after:${prevFormRole}`] : undefined,
    table[context],
  ];
  return rows.some((row) => row && Object.values(row).some((c) => c.n >= minN));
}

/** Priors handed to the section builder, with the neighbour it needs. */
export interface PriorContext {
  priors: Priors;
  prevFormRole: string | null;
}
