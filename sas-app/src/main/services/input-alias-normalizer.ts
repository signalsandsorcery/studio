/**
 * Input-parameter alias normalizer.
 *
 * Tools tag input properties with `aliases: ['<other-name>', ...]` (a TS
 * extension on JSON Schema — standard JSON Schema validators ignore the
 * field). The ToolRegistry walks the inputSchema before dispatch, finds
 * every alias for each canonical property, and renames matching keys in
 * the caller's params before the handler runs.
 *
 * Why this exists:
 *   The track-identifier surface uses three different names across tools
 *   (`trackId` from `sas track list`; `trackGuid` on rack/fx tools;
 *   `track` on the generation tools). Agents pick one — usually
 *   `trackId`, since that's what list output shows — and silently get an
 *   "undefined" downstream when a tool ignores the unknown key. The
 *   alias mechanism normalises at the boundary so a caller can pass
 *   either name and the handler always sees its canonical form.
 *
 * Order of operations in ToolRegistry.execute():
 *   1. Strip `idempotencyKey`.
 *   2. **Alias normalize** (this module).
 *   3. Canonical-taxonomy gate (`taxonomy-validators.ts`).
 *   4. Dispatch handler.
 *
 * Adding a new alias group:
 *   Just declare `aliases: ['old-name', 'other-name']` on the canonical
 *   property in any tool's `inputSchema`. No registry config needed.
 */

import type { ToolInputSchema } from '../../shared/types/tool-registry.types';

/**
 * Walk the tool's input schema, build an alias→canonical map, and return
 * a new params object with any matched alias keys renamed.
 *
 * Precedence: if the caller supplied BOTH the canonical key AND an alias
 * for the same canonical (e.g. `{ trackId: 'A', trackGuid: 'B' }`), the
 * canonical wins and the alias is dropped. This matches "the explicit
 * name was deliberate, the alias was guessing."
 *
 * Untagged keys pass through unchanged. The function is total — it always
 * returns a new object, even when no rename happened, so callers don't
 * branch on whether work was done.
 */
export function normalizeInputAliases(
  schema: ToolInputSchema | undefined,
  params: Record<string, unknown>
): Record<string, unknown> {
  if (!schema?.properties) return { ...params };
  const aliasMap = buildAliasMap(schema);
  if (aliasMap.size === 0) return { ...params };
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(params)) {
    const canonical = aliasMap.get(key);
    if (canonical !== undefined) {
      // Drop the alias when the caller already provided the canonical,
      // either in the original params or already-written into `out`.
      if (canonical in params || canonical in out) continue;
      out[canonical] = val;
    } else {
      // Pass-through — but don't clobber a canonical written by an
      // earlier alias rename.
      if (!(key in out)) out[key] = val;
    }
  }
  return out;
}

/**
 * Build the `alias → canonical-property-name` map for one tool's schema.
 *
 * Two sources of aliases:
 *   1. **Explicit** — the property declares `aliases: ['<other>', ...]`.
 *      Same alias declared on two canonicals is a config bug — first
 *      wins, second is silently ignored.
 *   2. **Implicit case variants** — agents commonly type snake_case
 *      (`track_id`) or kebab-case (`track-id`) when the canonical is
 *      camelCase (`trackId`). For every camelCase canonical we add the
 *      snake_case + kebab-case variants automatically. Skipped when
 *      the canonical IS already snake_case or kebab-case (no `[A-Z]`
 *      after the first character).
 *
 * Explicit aliases win over implicit case variants.
 */
function buildAliasMap(schema: ToolInputSchema): Map<string, string> {
  const out = new Map<string, string>();
  for (const [canonicalName, propRaw] of Object.entries(schema.properties ?? {})) {
    if (typeof propRaw !== 'object' || propRaw === null) continue;
    const propAny = propRaw as { aliases?: unknown };
    if (Array.isArray(propAny.aliases)) {
      for (const alias of propAny.aliases) {
        if (typeof alias !== 'string') continue;
        if (alias === canonicalName) continue;
        if (out.has(alias)) continue;
        out.set(alias, canonicalName);
      }
    }
  }
  // Second pass: implicit case variants. Done in a separate pass so
  // explicit aliases win on collision.
  for (const canonicalName of Object.keys(schema.properties ?? {})) {
    for (const variant of caseVariants(canonicalName)) {
      if (variant === canonicalName) continue;
      if (out.has(variant)) continue; // explicit wins
      // Don't shadow another canonical name (rare but possible if a
      // tool happens to have both `trackId` and `track_id` as
      // properties).
      if (variant in (schema.properties ?? {})) continue;
      out.set(variant, canonicalName);
    }
  }
  return out;
}

/**
 * Generate the case-variant aliases for a canonical name.
 *
 *   trackId    → track_id, track-id
 *   sceneId    → scene_id, scene-id
 *   presetPath → preset_path, preset-path
 *   trackid    → (none — already lowercased)
 *   track_id   → (none — explicit snake_case canonical, no implicit
 *                 conversion since we'd just be adding back what we
 *                 came from)
 *
 * Empty array when the input has no internal capital — saves work for
 * single-word canonicals (`bars`, `bpm`, `name`).
 */
function caseVariants(canonical: string): string[] {
  // Bail early when there's no internal capital after the first char —
  // nothing to convert.
  if (!/[A-Z]/.test(canonical.slice(1))) return [];
  const snake = canonical.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const kebab = canonical.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
  // De-dup in case the regex produced the same string for both.
  return Array.from(new Set([snake, kebab])).filter((v) => v !== canonical);
}
