/** Note-value token → quarter-note period. Tokens are meter-independent.
 *  Exported for the animate tools so both surfaces share one vocabulary. */
export const RATE_TOKEN_QN: Readonly<Record<string, number>> = {
  '1/1': 4,
  bar: 4,
  '1/2': 2,
  '1/2T': 4 / 3,
  '1/4': 1,
  '1/4T': 2 / 3,
  '1/8': 0.5,
  '1/8T': 1 / 3,
  '1/16': 0.25,
  '1/16T': 1 / 6,
  '1/32': 0.125,
};

export function rateTokenToQn(raw: unknown): number | null {
  const token = String(raw ?? '').trim();
  return RATE_TOKEN_QN[token] ?? RATE_TOKEN_QN[token.toUpperCase()] ?? null;
}
