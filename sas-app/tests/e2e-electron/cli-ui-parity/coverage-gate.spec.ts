/**
 * CLI ↔ UI parity coverage gate.
 *
 * Reads every registered tool from the running app (GET /api/v1/actions?all=true),
 * filters to mutating + composite actions, and asserts each has at
 * least one `test(...)` entry somewhere under `cli-ui-parity/*.spec.ts`.
 *
 * **Hard-fail mode (PR 5)**: a mutation tool without a parity test is
 * a CI blocker. Any new mutation added to the registry must land in
 * the same PR as its parity test.
 *
 * The allowlist distinguishes mutating from read-only tools *by name
 * convention* — `*_get_*`, `*_list_*`, `*_find_*`, `*_search_*`,
 * `get_*`, `list_*`, `search_*`, `project_get_status`, and the
 * Surge-XT probe. Everything else is presumed a mutation until proven
 * otherwise.
 */

import { test, expect } from './_harness';
import * as fs from 'fs/promises';
import * as path from 'path';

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

async function readSpecActions(): Promise<Set<string>> {
  const dir = __dirname;
  const entries = await fs.readdir(dir);
  const specs = entries.filter((e) => e.endsWith('.spec.ts') && e !== 'coverage-gate.spec.ts');

  const tested = new Set<string>();
  for (const spec of specs) {
    const content = await fs.readFile(path.join(dir, spec), 'utf8');
    // Match cli.execute('action_name', ...) — the canonical pattern used
    // by the harness. A single action may be referenced many times; we
    // only care whether it appears at least once.
    const matches = content.matchAll(/cli\.execute\(\s*['"]([a-zA-Z0-9_]+)['"]/g);
    for (const m of matches) {
      tested.add(m[1]);
    }
  }
  return tested;
}

test.describe('CLI ↔ UI parity · coverage gate', () => {
  test('every mutating tool has a parity test', async ({ cli }) => {
    const actions = await cli.listActions(true);
    const mutations = actions.map((a) => a.name).filter((n) => !isQueryAction(n));
    const tested = await readSpecActions();

    const missing = mutations.filter((name) => !tested.has(name)).sort();

    if (missing.length === 0) {
      // eslint-disable-next-line no-console
      console.log(`[coverage-gate] All ${mutations.length} mutating tools have at least one parity test.`);
    }

    expect(
      missing,
      `Missing parity tests for ${missing.length} mutating tool(s). Add a \`cli.execute('<name>', ...)\` call in tests/e2e-electron/cli-ui-parity/ for:\n  - ${missing.join('\n  - ')}`
    ).toEqual([]);
  });
});
