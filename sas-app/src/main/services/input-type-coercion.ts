/**
 * Input-parameter type coercion.
 *
 * Runs after `normalizeInputAliases` and before the canonical-taxonomy
 * gate in `ToolRegistry.execute`. Coerces string-shaped values into the
 * type their schema property declares — so an HTTP / CLI caller can pass
 * `{ bars: "4" }` and the handler receives `{ bars: 4 }`. Without this
 * shimming, JSON Schema validators would either reject the request or
 * silently pass the wrong type along to the handler.
 *
 * Why this lives in the registry rather than only on the CLI:
 *  - The CLI used to be the only string-shaped caller (argv flags), but
 *    several external integrations (the Errantry-PI bridge, scripted
 *    Python callers via `POST /api/v1/execute`) post raw form-encoded
 *    payloads and expect server-side coercion.
 *  - Two coercion implementations historically drifted in subtle ways
 *    (the CLI normalised `"1"` to `1`, the server didn't). Centralising
 *    means the contract is "the registry coerces; everyone else stays
 *    dumb." See C-6 in `docs/chat-cli-architecture.md`.
 *
 * Mirrors `sas-cli/src/generated-commands.ts:coerceValue` deliberately.
 * If the two implementations need to diverge, prefer adding a new field
 * in the schema (e.g. `acceptsStringNumber: false`) over forking the
 * logic.
 */

import type { ToolInputSchema } from '../../shared/types/tool-registry.types';

/**
 * Walk the params object once, coercing each value whose schema declares
 * a primitive type. Untyped properties pass through unchanged. The
 * function is total — it always returns a new object.
 *
 * Rules (per property schema):
 *  - `type: 'boolean'` — string `"true"`/`"1"` → true; `"false"`/`"0"` → false.
 *  - `type: 'integer'` — string of digits → `parseInt`.
 *  - `type: 'number'` — any numeric string → `Number(...)`.
 *  - `type: 'string'` — pass through (no stringification — non-string
 *    values keep their original type so the validator can flag them).
 *  - No declared type — best-effort: `"true"`/`"false"` → boolean, pure
 *    digit strings → number. Matches the CLI's legacy fallback.
 *  - Already-coerced values pass through (a real number isn't re-Numbered).
 *  - S-291: a UNION type (`type: ['number', 'null']`, `['boolean', 'null']`, `['integer', 'null']` …)
 *    tries each member IN ITS DECLARED ORDER, strictly: `"null"` → null for a `null` member, a numeric
 *    string → number for `number`, digits → integer for `integer`, `"true"`/`"1"`/`"false"`/`"0"` →
 *    boolean for `boolean`, anything → string for `string`. Nothing matching → the raw string, for
 *    the handler to refuse. (A union used to fall through as a string: `gainDb=-2` / `gainDb=null`
 *    reached arrangement_set_scene_gain as text and were refused.)
 */
export function coerceInputParams(
  schema: ToolInputSchema | undefined,
  params: Record<string, unknown>,
): Record<string, unknown> {
  if (!schema?.properties) return { ...params };
  const props = schema.properties;
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(params)) {
    const propSchema = props[key] as { type?: string | string[] } | undefined;
    out[key] = coerceOne(raw, propSchema);
  }
  return out;
}

/** S-291: no union member matched. */
const NO_MATCH: unique symbol = Symbol('no-match');

/** One union member, strictly (a value it can't be → NO_MATCH, so the next member gets a try). */
function coerceAsMember(raw: string, type: string): unknown {
  switch (type) {
    case 'null':
      return raw === 'null' ? null : NO_MATCH;
    case 'boolean':
      if (raw === 'true' || raw === '1') return true;
      if (raw === 'false' || raw === '0') return false;
      return NO_MATCH;
    case 'integer':
      return /^-?\d+$/.test(raw.trim()) ? parseInt(raw, 10) : NO_MATCH;
    case 'number': {
      if (raw.trim() === '') return NO_MATCH;
      const n = Number(raw);
      return Number.isNaN(n) ? NO_MATCH : n;
    }
    case 'string':
      return raw;
    default:
      return NO_MATCH; // array / object members: not from a bare string
  }
}

function coerceOne(raw: unknown, propSchema?: { type?: string | string[] }): unknown {
  if (typeof raw !== 'string') return raw;
  if (Array.isArray(propSchema?.type)) {
    for (const member of propSchema.type) {
      const value = coerceAsMember(raw, member);
      if (value !== NO_MATCH) return value;
    }
    return raw;
  }
  if (!propSchema || !propSchema.type) {
    // No declared type — best-effort. Matches CLI legacy fallback.
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (/^-?\d+$/.test(raw)) return Number(raw);
    if (/^-?\d+\.\d+$/.test(raw)) return Number(raw);
    return raw;
  }
  switch (propSchema.type) {
    case 'boolean':
      return raw === 'true' || raw === '1';
    case 'integer': {
      const n = parseInt(raw, 10);
      return Number.isNaN(n) ? raw : n;
    }
    case 'number': {
      const n = Number(raw);
      return Number.isNaN(n) ? raw : n;
    }
    default:
      return raw;
  }
}
