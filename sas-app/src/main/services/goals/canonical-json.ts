/**
 * Canonical JSON for the goal ledger (S-388).
 *
 * Every JSON column the ledger writes goes through `canonicalJson`: object keys sorted, `undefined`
 * members dropped, arrays kept in order. That is what lets `goal_rebuild` reproduce a head row byte
 * for byte, and what keeps `goal_briefing` deterministic (no dependence on insertion order).
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v: unknown): unknown => (v === undefined ? null : normalise(v)));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (v === undefined) continue;
      out[key] = normalise(v);
    }
    return out;
  }
  return value;
}

/** JSON with sorted keys (recursively). `undefined` at the top level serialises as `null`. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  return JSON.stringify(normalise(value));
}

/** Parse a JSON column; a malformed or empty value yields `fallback`. */
export function parseJsonColumn(text: string | null | undefined, fallback: unknown): unknown {
  if (text === null || text === undefined || text === '') return fallback;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return fallback;
  }
}
