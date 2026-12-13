/**
 * S-807: freshness guard for `src/main/services/prerequisite-graph.generated.ts`.
 *
 * The committed file went stale on main once (rows for removed tools stayed, new tools were
 * missing). This test runs the generator in memory (it writes nothing) and fails when the result
 * differs from the file on disk.
 */

import * as fs from 'fs';
import { generatePrereqGraph, PREREQ_GRAPH_OUTPUT_FILE } from '../generate-prereq-graph';

const FIX = 'run npm run generate:prereq-graph and commit';

function firstDifference(a: string[], b: string[]): string {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      return `line ${i + 1}: committed ${JSON.stringify(a[i])}, generated ${JSON.stringify(b[i])}`;
    }
  }
  return 'no line differs (trailing whitespace?)';
}

describe('prerequisite-graph.generated.ts (S-807)', () => {
  it('matches what the generator produces from the current sources', () => {
    expect(fs.existsSync(PREREQ_GRAPH_OUTPUT_FILE)).toBe(true);
    const committed = fs.readFileSync(PREREQ_GRAPH_OUTPUT_FILE, 'utf8');
    const { text: generated } = generatePrereqGraph();
    if (committed !== generated) {
      const c = committed.split('\n');
      const g = generated.split('\n');
      const gone = c.filter((l) => !g.includes(l));
      const added = g.filter((l) => !c.includes(l));
      throw new Error(
        `prerequisite-graph.generated.ts is stale: ${FIX}.\n` +
          `first difference at ${firstDifference(c, g)}\n` +
          `only in the committed file:\n${gone.map((l) => `  - ${l}`).join('\n') || '  (none)'}\n` +
          `only in the generated text:\n${added.map((l) => `  + ${l}`).join('\n') || '  (none)'}`
      );
    }
  });

  it('generates without writing the file', () => {
    const before = fs.statSync(PREREQ_GRAPH_OUTPUT_FILE).mtimeMs;
    const { entryCount } = generatePrereqGraph();
    expect(entryCount).toBeGreaterThan(0);
    expect(fs.statSync(PREREQ_GRAPH_OUTPUT_FILE).mtimeMs).toBe(before);
  });
});
