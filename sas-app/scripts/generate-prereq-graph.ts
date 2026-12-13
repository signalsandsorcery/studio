/**
 * AST extraction generator for the prerequisite graph.
 *
 * Walks every `*.ts` file under `src/main/tools/` and `src/main/workflows/`,
 * looks for direct calls to the prereq helpers
 * (`requireProject`, `requireActiveScene`, `requireSceneHasTracks`,
 * `findSceneBySelector`, `findTrackBySelector`), associates each call with
 * its enclosing `ToolDefinition.name = '...'`, and emits
 * `src/main/services/prerequisite-graph.generated.ts`.
 *
 * Why the simple direct-call detector is enough: an ESLint rule restricts
 * the helpers to *this* directory tree (see `.eslintrc.js`), so callers
 * cannot wrap them through an intermediate function. If you need to add
 * indirection, the lint rule will flag it before the AST walker has to
 * deal with it.
 *
 * Run with:
 *   npm run generate:prereq-graph
 *   (or directly: npx ts-node --transpile-only scripts/generate-prereq-graph.ts)
 *
 * It runs at `prebuild`, never at `pretest` (S-807): `npm test` must see the
 * committed file, so a stale one fails the drift gate instead of being rewritten.
 * The drift gate is `scripts/__tests__/prereq-graph-fresh.s807.test.ts`: it runs
 * `generatePrereqGraph()` in memory and fails when the committed file differs.
 */

import * as ts from 'typescript';
import * as fs from 'fs';
import * as path from 'path';
import { HELPER_PREREQS } from '../src/main/tools/lib/prereq-helpers';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const PROJECT_ROOT = path.resolve(__dirname, '..');
const SCAN_DIRS = [
  path.join(PROJECT_ROOT, 'src/main/tools'),
  path.join(PROJECT_ROOT, 'src/main/workflows'),
];
const OUTPUT_FILE = path.join(
  PROJECT_ROOT,
  'src/main/services/prerequisite-graph.generated.ts'
);

/**
 * Helper-name → `PrereqId[]` projection. Sourced from
 * `src/main/tools/lib/prereq-helpers.ts` so the codegen + the runtime
 * tracer (in `prerequisites.ts`) share one map. Adding a new helper is
 * a single-file change; the walker picks it up on the next codegen run.
 *
 * `prereq-helpers.ts` has no runtime imports — it loads cleanly under
 * `ts-node --transpile-only` without pulling in Electron / better-sqlite3.
 */
const HELPER_TO_PREREQS: Record<string, readonly string[]> = HELPER_PREREQS;

/**
 * S-387: calls that start an async job (the `startAsyncJob` contract: the tool answers `{ changes: { jobId } }`).
 * A tool whose definition literal contains one is listed in `TOOL_ASYNC_JOBS`, which the manifest surfaces as
 * `asyncJob: true`. `startArrangementExport` wraps `startAsyncJob` for the arrangement export tools.
 */
const ASYNC_JOB_STARTERS: ReadonlySet<string> = new Set(['startAsyncJob', 'startArrangementExport']);

/**
 * Canonical ordering used to deduplicate / sort the chain produced by a
 * single tool. Mirrors `PREREQ_ORDER` in `prerequisite-graph.ts`.
 */
const PREREQ_ORDER: readonly string[] = [
  'engine_running',
  'project_bound',
  'plugin_enabled',
  'sample_lib_indexed',
  'scene_active',
  'scene_exists',
  'transition_exists',
  'transition_not_rendering',
  'deck_has_clip',
  'track_exists',
  'track_role',
  'track_has_plugin',
  'track_has_midi',
  'sample_in_lib',
];

// ---------------------------------------------------------------------------
// Walker
// ---------------------------------------------------------------------------

interface ToolPrereqEntry {
  toolName: string;
  prereqs: string[]; // ordered, deduped
  sourceFile: string;
  /** S-387: the definition literal starts an async job (see ASYNC_JOB_STARTERS). */
  asyncJob?: boolean;
}

function findFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (entry.name === '__tests__') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findFiles(full));
    else if (entry.isFile() && /\.ts$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Build a map from variable / property name to the `name` literal of the
 * adjacent ToolDefinition. We accept two shapes:
 *
 *   export const fooTool: ToolDefinition = { name: 'foo', handler: ... }
 *   const fooTool = { name: 'foo', handler: ... } as const;
 *
 * For arrays of definitions we walk each ObjectLiteralExpression element
 * and extract its `name` literal.
 */
function findToolDefinitionsInFile(
  source: ts.SourceFile,
  helperCallsByLine: Map<number, string[]>
): ToolPrereqEntry[] {
  const entries: ToolPrereqEntry[] = [];

  function recordTool(name: string | undefined, obj: ts.ObjectLiteralExpression): void {
    if (!name) return;
    const found = collectHelpersInsideNode(obj, helperCallsByLine, source);
    // S-591C: a definition may declare prerequisites its own body no longer shows (its core handler resolves them).
    const declared = readDeclaredPrerequisites(obj);
    const prereqs = PREREQ_ORDER.filter((id) => found.includes(id) || declared.includes(id));
    // S-591C: a literal `manifestAsyncJob: true` counts too (a job the walker cannot see in this body).
    const asyncJob = nodeStartsAsyncJob(obj, helperCallsByLine, source) || declaresAsyncJob(obj);
    if (prereqs.length === 0 && !asyncJob) return;
    entries.push(asyncJob ? { toolName: name, prereqs, sourceFile: source.fileName, asyncJob } : { toolName: name, prereqs, sourceFile: source.fileName });
  }

  function visit(node: ts.Node): void {
    // Variable initializer: `export const fooTool: ToolDefinition = { ... }`
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (decl.initializer && ts.isObjectLiteralExpression(decl.initializer)) {
          const literalName = readNameProperty(decl.initializer);
          recordTool(literalName, decl.initializer);
        } else if (decl.initializer && ts.isArrayLiteralExpression(decl.initializer)) {
          for (const el of decl.initializer.elements) {
            if (ts.isObjectLiteralExpression(el)) {
              const literalName = readNameProperty(el);
              recordTool(literalName, el);
            } else if (ts.isIdentifier(el)) {
              // Element is a reference (e.g. `[fooTool]`) — handled when
              // visiting the variable statement that declares fooTool.
            }
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(source);
  return entries;
}

/** S-591C: whether the definition literal says `manifestAsyncJob: true` (ToolDefinition.manifestAsyncJob). */
function declaresAsyncJob(obj: ts.ObjectLiteralExpression): boolean {
  return obj.properties.some(
    (p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'manifestAsyncJob' && p.initializer.kind === ts.SyntaxKind.TrueKeyword
  );
}

/**
 * S-591C (D-879): the ids in a definition's `prerequisites: [...]` literal (ToolDefinition.prerequisites). Used where a
 * tool's legacy body (which called the helpers) is gone but its core handler still requires the same state, so the
 * manifest and the refusal's prerequisite chain stay what they were. Unknown ids fail the run.
 */
function readDeclaredPrerequisites(obj: ts.ObjectLiteralExpression): string[] {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'prerequisites') {
      if (!ts.isArrayLiteralExpression(prop.initializer)) throw new Error('prerequisites must be an array literal');
      return prop.initializer.elements.map((el) => {
        if (!ts.isStringLiteralLike(el) || !PREREQ_ORDER.includes(el.text)) throw new Error(`unknown prerequisite ${el.getText()}`);
        return el.text;
      });
    }
  }
  return [];
}

function readNameProperty(obj: ts.ObjectLiteralExpression): string | undefined {
  for (const prop of obj.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      ts.isIdentifier(prop.name) &&
      prop.name.text === 'name' &&
      ts.isStringLiteralLike(prop.initializer)
    ) {
      return prop.initializer.text;
    }
  }
  return undefined;
}

/**
 * Return the prereq ids implied by every helper call inside `node`,
 * deduped + sorted by the canonical order.
 */
function collectHelpersInsideNode(
  node: ts.Node,
  helperCallsByLine: Map<number, string[]>,
  source: ts.SourceFile
): string[] {
  const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
  const end = source.getLineAndCharacterOfPosition(node.getEnd()).line;
  const seen = new Set<string>();
  for (let line = start; line <= end; line++) {
    const helpers = helperCallsByLine.get(line);
    if (!helpers) continue;
    for (const helper of helpers) {
      const ids = HELPER_TO_PREREQS[helper];
      if (!ids) continue;
      for (const id of ids) seen.add(id);
    }
  }
  return PREREQ_ORDER.filter((id) => seen.has(id));
}

/** S-387: whether any async-job starter is called inside `node` (indexed under the same by-line map). */
function nodeStartsAsyncJob(node: ts.Node, helperCallsByLine: Map<number, string[]>, source: ts.SourceFile): boolean {
  const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
  const end = source.getLineAndCharacterOfPosition(node.getEnd()).line;
  for (let line = start; line <= end; line++) {
    if ((helperCallsByLine.get(line) ?? []).some((h) => ASYNC_JOB_STARTERS.has(h))) return true;
  }
  return false;
}

/**
 * First pass: index every direct call to a known helper, by source line.
 *
 * Direct call detection: identifier whose text matches a helper name AND
 * is the callee of a `CallExpression`. We don't track imports because the
 * eslint rule restricts helper imports to this directory tree, so any
 * call here is genuine.
 */
function indexHelperCalls(source: ts.SourceFile): Map<number, string[]> {
  const byLine = new Map<number, string[]>();

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      // Direct call: `requireProject(...)`
      if (ts.isIdentifier(callee) && (HELPER_TO_PREREQS[callee.text] || ASYNC_JOB_STARTERS.has(callee.text))) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
        const list = byLine.get(line) ?? [];
        list.push(callee.text);
        byLine.set(line, list);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  return byLine;
}

// ---------------------------------------------------------------------------
// Emitter
// ---------------------------------------------------------------------------

function emit(entries: ToolPrereqEntry[]): string {
  // Sort by tool name for stable output.
  const sorted = [...entries].sort((a, b) => a.toolName.localeCompare(b.toolName));

  // De-duplicate (a tool defined in two files would be a bug — surface it
  // by including a comment on the offender).
  const byName = new Map<string, ToolPrereqEntry>();
  const dupes: ToolPrereqEntry[] = [];
  for (const e of sorted) {
    if (byName.has(e.toolName)) dupes.push(e);
    else byName.set(e.toolName, e);
  }

  const lines: string[] = [];
  lines.push('// THIS FILE IS GENERATED. Do not edit by hand.');
  lines.push('// Run `npm run generate:prereq-graph` to regenerate.');
  lines.push(
    '// Source: AST walk of src/main/tools/**/*.ts + src/main/workflows/**/*.ts'
  );
  lines.push(
    '// for direct calls to prereq helpers in src/main/tools/lib/prerequisites.ts.'
  );
  lines.push('');
  lines.push("import type { PrereqId } from '../../shared/types/tool-result';");
  lines.push('');
  lines.push(
    'export const TOOL_PREREQUISITES: Readonly<Record<string, readonly PrereqId[]>> = {'
  );
  for (const [name, entry] of byName) {
    if (entry.prereqs.length === 0) continue;
    const list = entry.prereqs.map((p) => `'${p}'`).join(', ');
    lines.push(`  ${JSON.stringify(name)}: [${list}],`);
  }
  lines.push('};');
  lines.push('');
  lines.push('// S-387: tools whose definition starts an async job (startAsyncJob contract) — the manifest\'s `asyncJob`.');
  lines.push('export const TOOL_ASYNC_JOBS: ReadonlySet<string> = new Set([');
  for (const [name, entry] of byName) {
    if (entry.asyncJob === true) lines.push(`  ${JSON.stringify(name)},`);
  }
  lines.push(']);');
  if (dupes.length > 0) {
    lines.push('');
    lines.push('// Duplicate tool names detected — investigate:');
    for (const d of dupes) {
      lines.push(`//   ${d.toolName} also defined in ${path.relative(PROJECT_ROOT, d.sourceFile)}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Programmatic API (for tests)
// ---------------------------------------------------------------------------

/**
 * Build the prereq-graph emission string for a single TS source.
 * Used by the unit test to validate the AST walker against fixtures.
 */
export function extractFromSource(filename: string, text: string): ToolPrereqEntry[] {
  const source = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true);
  const helperCalls = indexHelperCalls(source);
  // S-591C: a definition may declare its manifest fields with no helper call in the file, so every file is walked.
  return findToolDefinitionsInFile(source, helperCalls);
}

/** Render the emission text from a list of entries. Pure function. */
export function emitGraph(entries: ToolPrereqEntry[]): string {
  return emit(entries);
}

export type { ToolPrereqEntry };

/** The committed output path (`src/main/services/prerequisite-graph.generated.ts`). */
export const PREREQ_GRAPH_OUTPUT_FILE = OUTPUT_FILE;

/**
 * S-807: build the whole graph file text from the current sources, in memory. Reads the scanned
 * trees, writes nothing. `main()` writes this text; the freshness guard test compares it with the
 * committed file.
 */
export function generatePrereqGraph(): { text: string; entryCount: number } {
  const allEntries: ToolPrereqEntry[] = [];
  for (const file of SCAN_DIRS.flatMap(findFiles)) {
    allEntries.push(...extractFromSource(file, fs.readFileSync(file, 'utf8')));
  }
  return { text: emit(allEntries), entryCount: allEntries.length };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main(): void {
  const { text: out, entryCount } = generatePrereqGraph();
  const existing = fs.existsSync(OUTPUT_FILE) ? fs.readFileSync(OUTPUT_FILE, 'utf8') : '';
  if (existing === out) {
    console.log(
      `[generate-prereq-graph] No changes — ${entryCount} tool entries`
    );
    return;
  }
  fs.writeFileSync(OUTPUT_FILE, out, 'utf8');
  console.log(
    `[generate-prereq-graph] Wrote ${entryCount} tool entries → ${path.relative(PROJECT_ROOT, OUTPUT_FILE)}`
  );
}

// Only run when executed directly (not when imported by tests).
if (require.main === module) {
  main();
}
