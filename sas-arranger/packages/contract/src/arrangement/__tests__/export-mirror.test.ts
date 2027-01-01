/**
 * The public contract repository's tree (scripts/mirror-export-contract.mjs,
 * D-130): exactly the listed files, byte for byte the same on every run, never
 * into a non-empty folder; nothing internal leaks into it (task or decision
 * ids, internal repo names, a real home folder); every relative link in its
 * Markdown resolves inside it.
 */
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../scripts/mirror-export-contract.mjs');
type Mirror = {
  mirrorPlan: () => Array<{ from: string; to: string }>;
  mirror: (target: string) => string[];
};
const load = async (): Promise<Mirror> => (await import(SCRIPT)) as Mirror;
const tmp = () => mkdtempSync(join(tmpdir(), 'export-mirror-'));

describe('the public contract repository', () => {
  it('holds exactly the spec, schemas, fixtures, the reader\'s sources and the repo files', async () => {
    const paths = (await load()).mirrorPlan().map((p) => p.to);
    expect(paths.filter((p) => !p.startsWith('export/'))).toEqual(['.github/workflows/validate.yml', '.gitignore', 'AGENTS.md', 'LICENSE', 'README.md', 'docs/images/arrangement-export.png']);
    for (const p of paths.filter((x) => x.startsWith('export/'))) {
      expect(p).toMatch(
        /^export\/(SPEC\.md|CHANGELOG\.md|schema\/[^/]+\.(schema\.json|mjs)|fixtures\/(README\.md|(examples|semantics)\/[^/]+\.json|consumers\/[^/]+\/[^/]+\.(json|md))|reader\/(package\.json|tsconfig(\.build)?\.json|\.gitignore|src\/.+\.ts))$/
      );
    }
    for (const must of ['export/SPEC.md', 'export/schema/sas-arrangement-export.v1.schema.json', 'export/fixtures/examples/export-1.2.0-score.json', 'export/reader/src/read.ts', 'export/reader/src/bin.ts']) {
      expect(paths).toContain(must);
    }
    expect(paths.some((p) => /node_modules|\/dist\/|\.orig$|\.bak$/.test(p))).toBe(false);
    expect([...paths].sort()).toEqual(paths);
  });

  it('the same tree on every run; never into a non-empty folder', async () => {
    const { mirror } = await load();
    const [a, b] = [tmp(), tmp()];
    expect(mirror(a)).toEqual(mirror(b));
    const busy = tmp();
    writeFileSync(join(busy, 'keep.txt'), 'x');
    expect(() => mirror(busy)).toThrow(/not empty/);
    expect(readdirSync(busy)).toEqual(['keep.txt']);
  });

  it('nothing internal in it: no task or decision ids, internal repo names or a real home folder', async () => {
    for (const { from, to } of (await load()).mirrorPlan().filter((p) => !p.to.endsWith('.png'))) {
      const text = readFileSync(from, 'utf8');
      const leaks = text.match(/\b[SD]-\d{2,3}[a-z]?\b|sas-app\b|sas-app-mgmt|sas-gateway|sas-platform|\/Users\/(?!example\b)[A-Za-z]+/g);
      expect([to, leaks]).toEqual([to, null]);
    }
  });

  it('every relative Markdown link resolves inside the repository', async () => {
    const plan = (await load()).mirrorPlan();
    const files = new Set(plan.map((p) => p.to));
    const dirs = new Set(plan.flatMap((p) => p.to.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'))));
    for (const { from, to } of plan.filter((p) => p.to.endsWith('.md'))) {
      for (const [, target] of readFileSync(from, 'utf8').matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
        if (/^[a-z]+:/i.test(target)) continue;
        const path = join(dirname(to), target).replace(/\/$/, '');
        expect([to, target, files.has(path) || dirs.has(path)]).toEqual([to, target, true]);
      }
    }
  });
});
