/**
 * CLI ↔ UI parity: query-smoke.
 *
 * Asserts every READ-ONLY tool exposed by the app responds with a
 * 2xx envelope. Separate from the per-action parity suite because
 * query tools don't mutate UI — they deserve a single shared sweep,
 * not one spec apiece.
 *
 * Query identification uses the same convention as coverage-gate.spec.ts
 * (name patterns + allowlist). Tools that require missing params or a
 * bound project are exercised with a minimal probe — we treat
 * `success=false` with a descriptive suggestion as a VALID response
 * (that's the envelope contract) and only fail if the transport layer
 * erred (5xx).
 */

import { test, expect } from './_harness';

const QUERY_PATTERNS: RegExp[] = [
  /_get_/,
  /_list_/,
  /_find_/,
  /_search_/,
  /^get_/,
  /^list_/,
  /^search_/,
];

const QUERY_ALLOWLIST = new Set<string>([
  'project_get_status',
  'CheckSurgeXTLoadable',
  'tool_search',
]);

function isQueryAction(name: string): boolean {
  if (QUERY_ALLOWLIST.has(name)) return true;
  return QUERY_PATTERNS.some((r) => r.test(name));
}

// Minimal probe params per tool — enough to reach the handler without
// tripping obvious "missing required arg" gates. We don't care if the
// tool reports a domain-level failure; we care that it responds.
const PROBE_PARAMS: Record<string, Record<string, unknown>> = {
  scene_find_by_name: { name: '__parity_probe__' },
  scene_get_tracks: { sceneId: '__parity_probe__' },
  search_samples: { query: '__parity_probe_never_matches__' },
  tool_search: { query: 'scene' },
};

test.describe('CLI ↔ UI parity · query-smoke', () => {
  test('every query tool responds (regardless of domain success)', async ({ cli }) => {
    const actions = await cli.listActions(true);
    const queries = actions.map((a) => a.name).filter(isQueryAction).sort();
    expect(queries.length).toBeGreaterThan(0);

    const failures: Array<{ tool: string; reason: string }> = [];
    for (const name of queries) {
      const params = PROBE_PARAMS[name] ?? {};
      try {
        const r = await cli.execute(name, params);
        // `r.success` may be false — that's a valid domain response. We
        // only flag transport-layer weirdness (missing action, unknown
        // envelope shape) which `cli.execute` already throws on.
        expect(typeof r.success).toBe('boolean');
      } catch (err) {
        failures.push({ tool: name, reason: String(err) });
      }
    }

    expect(failures, `Tools that failed to respond:\n${JSON.stringify(failures, null, 2)}`).toEqual([]);
  });
});
