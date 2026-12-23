/**
 * Every agent tool that changes something is called by a test in this folder, is seen by a test elsewhere, or is on the
 * written list of tools no test sees (tools-unseen.ts). That list may only get shorter. A tool that needs a device, an
 * account or a network says so in TO_VALIDATE_LATER.
 *
 * The tools come from the running app (GET /api/v1/actions?all=true). A tool only reads when the app marks it
 * `readOnly`, or when its name says so.
 */

import { test, expect } from './_harness';
import * as fs from 'fs/promises';
import * as path from 'path';
import { SEEN_ELSEWHERE, TO_VALIDATE_LATER, UNSEEN, UNSEEN_COUNT } from './tools-unseen';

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
  test('every mutating tool has a test, or is listed as unseen', async ({ cli }) => {
    const actions = await cli.listActions(true);
    const mutations = actions.filter((a) => !a.readOnly && !isQueryAction(a.name)).map((a) => a.name);
    expect(mutations.length).toBeGreaterThan(200);
    const tested = await readSpecActions();
    const elsewhere = SEEN_ELSEWHERE.flatMap(([, , tools]) => tools);
    const unseen = Object.values(UNSEEN).flat();
    const later = Object.keys(TO_VALIDATE_LATER);
    const listed = [...elsewhere, ...unseen, ...later];

    expect.soft(mutations.filter((name) => !tested.has(name) && !listed.includes(name)).sort(), 'in no list and without a test').toEqual([]);
    expect.soft(listed.filter((name) => !mutations.includes(name)), 'listed, but not a tool that changes something').toEqual([]);
    expect.soft([...unseen, ...later].filter((name) => tested.has(name)), 'has a test now: take it off the list').toEqual([]);
    expect.soft(listed.filter((name, i) => listed.indexOf(name) !== i), 'listed twice').toEqual([]);
    expect(unseen, 'the list may only get shorter').toHaveLength(UNSEEN_COUNT);
  });

  test('the tests named for tools elsewhere are still there and run', async () => {
    for (const [spec, title] of SEEN_ELSEWHERE) {
      const text = await fs.readFile(path.join(__dirname, '..', `${spec}.spec.ts`), 'utf8');
      const at = text.indexOf(title.replace(/'/g, "\\'"));
      expect(at, `${spec}: ${title}`).toBeGreaterThan(-1);
      expect(text.slice(text.lastIndexOf('\n', at), at), `${spec}: ${title}`).not.toMatch(/\.(skip|fixme|only)\(/);
    }
  });
});
