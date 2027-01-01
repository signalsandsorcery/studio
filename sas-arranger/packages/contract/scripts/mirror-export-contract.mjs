#!/usr/bin/env node
/**
 * Assemble the public arrangement-export contract repository (D-130: MIT, the
 * spec + schemas + fixtures + the reference reader) into an EMPTY target
 * folder, from this package's export/:
 *
 *   export/SPEC.md, export/CHANGELOG.md
 *   export/schema/        *.schema.json, schemas.mjs
 *   export/fixtures/      README.md, examples/*.json, semantics/*.json, consumers/<name>/*.json|*.md
 *   export/reader/        package.json, tsconfig*.json, .gitignore, src/**\/*.ts
 *   README.md, AGENTS.md, LICENSE, .gitignore, docs/images/*.png, .github/workflows/validate.yml   (from export/repo/)
 *
 * Deterministic (the same sources give the same tree, byte for byte; paths
 * sorted), and it copies nothing else: no build output, no node_modules, no
 * symlinks, no file of another kind. Prints the manifest (sha256  size  path).
 *
 * Usage: node scripts/mirror-export-contract.mjs <empty or new target dir>
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXPORT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'export');

/** Files under `dir` (relative, '/' separated, sorted) matching `keep`; refuses symlinks; never enters node_modules or dist. */
function walk(root, dir, keep) {
  const out = [];
  const visit = (abs) => {
    for (const name of readdirSync(abs).sort()) {
      const path = join(abs, name);
      const st = lstatSync(path);
      if (st.isSymbolicLink()) throw new Error(`refusing a symlink: ${relative(root, path)}`);
      if (st.isDirectory()) {
        if (name === 'node_modules' || name === 'dist') continue;
        visit(path);
      } else if (st.isFile()) {
        const rel = relative(root, path).split(sep).join('/');
        if (keep(rel)) out.push(rel);
      }
    }
  };
  if (existsSync(join(root, dir))) visit(join(root, dir));
  return out;
}

/** Every file the public repo gets: [{ from (absolute), to (repo-relative) }], sorted by `to`. */
export function mirrorPlan(exportDir = EXPORT_DIR) {
  const plan = [];
  const add = (rel, to = `export/${rel}`) => plan.push({ from: join(exportDir, ...rel.split('/')), to });
  for (const f of ['SPEC.md', 'CHANGELOG.md']) add(f);
  for (const f of walk(exportDir, 'schema', (r) => /^schema\/[^/]+\.schema\.json$/.test(r) || r === 'schema/schemas.mjs')) add(f);
  for (const f of walk(exportDir, 'fixtures', (r) =>
    r === 'fixtures/README.md' ||
    /^fixtures\/(examples|semantics)\/[^/]+\.json$/.test(r) ||
    /^fixtures\/consumers\/[^/]+\/[^/]+\.(json|md)$/.test(r)
  )) add(f);
  for (const f of walk(exportDir, 'reader', (r) =>
    ['reader/package.json', 'reader/tsconfig.json', 'reader/tsconfig.build.json', 'reader/.gitignore'].includes(r) ||
    /^reader\/src\/(.+\/)?[^/]+\.ts$/.test(r)
  )) add(f);
  add('repo/README.md', 'README.md');
  add('repo/AGENTS.md', 'AGENTS.md');
  for (const f of walk(exportDir, 'repo/docs', (r) => /^repo\/docs\/images\/[^/]+\.png$/.test(r))) add(f, f.slice('repo/'.length));
  add('repo/LICENSE', 'LICENSE');
  add('repo/gitignore', '.gitignore');
  add('repo/github/workflows/validate.yml', '.github/workflows/validate.yml');
  for (const { from, to } of plan) if (!existsSync(from)) throw new Error(`missing source for ${to}: ${from}`);
  return plan.sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
}

/** Write the plan into `target` (created if missing; must be empty). Returns the manifest lines. */
export function mirror(target, exportDir = EXPORT_DIR) {
  if (existsSync(target) && readdirSync(target).length > 0) throw new Error(`target is not empty: ${target}`);
  const manifest = [];
  for (const { from, to } of mirrorPlan(exportDir)) {
    const bytes = readFileSync(from);
    const dest = join(target, ...to.split('/'));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes, { mode: 0o644 });
    manifest.push(`${createHash('sha256').update(bytes).digest('hex')}  ${String(bytes.length).padStart(7)}  ${to}`);
  }
  return manifest;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const target = process.argv[2];
  if (!target || process.argv.length > 3) {
    console.error('usage: node scripts/mirror-export-contract.mjs <empty or new target dir>');
    process.exit(2);
  }
  try {
    for (const line of mirror(target)) console.log(line);
  } catch (e) {
    console.error(String(e instanceof Error ? e.message : e));
    process.exit(1);
  }
}
