/**
 * @jest-environment node
 *
 * S-550 guards (note §5 T2, §2.7 N9, §8.2):
 *   T2 — the import-graph lint: no module the converter reaches (runtime imports, type-only imports skipped) is a DB
 *        writer, `getDatabase`, an engine client, a capture, `exportProject` or `importProject`; the live DB is opened
 *        read-only and only by the snapshot worker; the one runtime better-sqlite3 import outside it is the read-only
 *        store.
 *   The schema ledger — every column of every table of the v1 schema (the frozen snapshot of a freshly migrated DB) is classified, nothing stale.
 *   The contract copies — the contributor schema bytes and historical Core bytes have separate pins.
 *        Only the reviewed descriptions may differ from the pinned Core revisions.
 */
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { applyV1Schema } from './helpers/v1-schema/apply-v1-schema';
import { SCHEMA_LEDGER, NEVER_READ_TABLES } from '../schema-ledger';

const CONVERT = path.join(__dirname, '..');
const SRC = path.join(__dirname, '..', '..', '..', '..');

// ---- T2 -----------------------------------------------------------------------------------------------------------------

/** Runtime import specifiers of a TS file (`import type` / `export type` skipped; `import { type X }` alone skipped). */
export function runtimeImports(source: string): string[] {
  const out: string[] = [];
  const re = /(?:^|\n)\s*(import|export)\s+([^'";]*?)\s*from\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    if (m[3]) {
      const clause = (m[2] ?? '').trim();
      if (/^type\s/.test(clause)) continue;
      const braces = /^\{([^}]*)\}$/.exec(clause);
      if (braces && (braces[1] as string).split(',').map((s) => s.trim()).filter(Boolean).every((s) => s.startsWith('type '))) continue;
      out.push(m[3]);
    } else out.push((m[4] ?? m[5] ?? m[6]) as string);
  }
  return out;
}

function resolveLocal(from: string, spec: string): string | null {
  const base = path.resolve(path.dirname(from), spec);
  for (const c of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) if (fs.existsSync(c)) return c;
  return null;
}

const FORBIDDEN_MODULES: RegExp[] = [
  /\/music-engine\/database\.ts$/,
  /\/audio-engine\//,
  /\/project-export-service\.ts$/,
  /\/project-import-service\.ts$/,
  /\/live-state-capture\.ts$/,
  /\/core-intents\.ts$/,
  /\/core-app-data\.ts$/,
  /\/core-project-session\.ts$/,
  /\/debounced-project-save\.ts$/,
  /\/project-switch-service\.ts$/,
];
const FORBIDDEN_TEXT: RegExp[] = [/\bgetDatabase\s*\(/, /\bgetSharedEngine\b/, /\bliveSharedEngine\b/, /\bexportProject\s*\(/, /\bimportProject\s*\(/, /\bcaptureLiveState/];
const ALLOWED_BARE = new Set(['crypto', 'fs', 'path', 'os', 'child_process', 'worker_threads', 'better-sqlite3']);

function reachable(entries: string[]): { files: Set<string>; bare: Map<string, string> } {
  const files = new Set<string>();
  const bare = new Map<string, string>();
  const stack = [...entries];
  while (stack.length) {
    const f = stack.pop() as string;
    if (files.has(f)) continue;
    files.add(f);
    for (const spec of runtimeImports(fs.readFileSync(f, 'utf8'))) {
      if (spec.startsWith('.')) {
        const r = resolveLocal(f, spec);
        if (r) stack.push(r);
      } else bare.set(spec, f);
    }
  }
  return { files, bare };
}

const convertModules = fs.readdirSync(CONVERT).filter((n) => n.endsWith('.ts')).map((n) => path.join(CONVERT, n));

describe('T2: the import-graph lint', () => {
  it('the runtime-import reader skips type-only imports', () => {
    expect(runtimeImports(`import type { A } from './a';\nimport { type B } from './b';\nimport { c, type D } from './c';\nexport { e } from './e';\nconst x = require('x');`)).toEqual(['./c', './e', 'x']);
  });

  it('no convert module reaches a DB writer, the engine, a capture, export or import', () => {
    const { files, bare } = reachable(convertModules);
    const bad = [...files].filter((f) => FORBIDDEN_MODULES.some((r) => r.test(f)));
    expect(bad.map((f) => path.relative(SRC, f))).toEqual([]);
    const text = [...files].flatMap((f) => FORBIDDEN_TEXT.filter((r) => r.test(fs.readFileSync(f, 'utf8'))).map((r) => `${path.relative(SRC, f)}: ${r}`));
    expect(text).toEqual([]);
    const bareBad = [...bare.entries()].filter(([m]) => !ALLOWED_BARE.has(m) && !m.startsWith('@signalsandsorcery/'));
    expect(bareBad).toEqual([]);
    expect([...bare.keys()]).not.toContain('electron');
  });

  it('better-sqlite3 is imported only by the read-only store; the live DB is opened read-only, by the worker only', () => {
    const { files } = reachable(convertModules);
    const importers = [...files].filter((f) => runtimeImports(fs.readFileSync(f, 'utf8')).includes('better-sqlite3')).map((f) => path.basename(f));
    expect(importers).toEqual(['readonly-store.ts']);
    expect(fs.readFileSync(path.join(CONVERT, 'readonly-store.ts'), 'utf8')).toContain('new Database(snapshotPath, { readonly: true, fileMustExist: true })');
    const snap = fs.readFileSync(path.join(CONVERT, 'snapshot.ts'), 'utf8');
    expect(snap).toContain("new Database(input.live, { readonly: true, fileMustExist: true })");
    expect(snap).toContain("prepare('VACUUM INTO ?').run(input.target)"); // bound, never interpolated (R2-N2)
    expect(snap).not.toMatch(/VACUUM INTO '/);
  });

  it('the run lock module is pure (the four choke points import it at no cost)', () => {
    expect(runtimeImports(fs.readFileSync(path.join(CONVERT, 'run-lock.ts'), 'utf8'))).toEqual([]);
  });
});

// ---- the schema ledger (N9) ---------------------------------------------------------------------------------------------

describe('the schema ledger classifies every column of a freshly migrated DB', () => {
  it('PRAGMA table_info of every table equals the ledger', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's550-ledger-'));
    const db = new Database(path.join(dir, 'm.db'));
    applyV1Schema(db); // the frozen v1 schema (fa61ac5c's migrations; v1-schema.pin.test.ts pins it equal)
    const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>).map((t) => t.name);
    const actual: Record<string, string[]> = {};
    for (const t of tables) actual[t] = (db.prepare(`PRAGMA table_info("${t}")`).all() as Array<{ name: string }>).map((c) => c.name).sort();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    const ledger: Record<string, string[]> = {};
    for (const [t, cols] of Object.entries(SCHEMA_LEDGER)) ledger[t] = Object.keys(cols).sort();
    expect(ledger).toEqual(actual);
  });

  it('plugin_secrets and plugin_presets are never read (N9)', () => {
    expect(NEVER_READ_TABLES).toEqual(expect.arrayContaining(['plugin_secrets', 'plugin_presets', 'plugins', 'plugin_consents']));
    const plan = fs.readFileSync(path.join(CONVERT, 'plan-builder.ts'), 'utf8');
    for (const t of NEVER_READ_TABLES) expect(plan).not.toMatch(new RegExp(`FROM ${t}\\b`));
  });
});

// ---- the contract copies -------------------------------------------------------------------------------------------------

const SHARED = path.join(SRC, 'shared', 'convert');
const SCHEMAS = [
  {
    name: 'convert-plan-1.schema.json',
    contributorSha: '469599476ab050b340c1678f0083705bd9e8b344d0b9caa573b4bd1c54ef79c5',
    coreRevision: '8e31caba',
    coreSha: '138780fad7afaeea4ce534d5d1902ecde25e4e75ace21251dd398be4236e150e',
    descriptionParents: [
      ['$defs', '$external', 'properties', '$external', 'properties', 'legacy'],
      ['$defs', '$faderCurve'],
    ],
  },
  {
    name: 'edit-json-1.schema.json',
    contributorSha: 'c6d21709fd92b0f196bda3f1f4c583db139e0df12283596c5626002874e2eaa3',
    coreRevision: 'de0992f',
    coreSha: '7503f77775424cef4638e362de04c14d2877accd0f8ad766101e4228dfdf75d8',
    descriptionParents: [
      [],
      ['$defs', 'plugin', 'properties', 'state'],
      ['$defs', 'plugin', 'properties', 'other'],
    ],
  },
];
const CORE = path.join(os.userInfo().homedir, 'sas-lab', 'sas-engine-core');

describe('the contributor schema copies preserve the Core contracts', () => {
  it.each(SCHEMAS)('$name matches its pinned contributor sha256', ({ name, contributorSha }) => {
    expect(createHash('sha256').update(fs.readFileSync(path.join(SHARED, name))).digest('hex')).toBe(contributorSha);
  });
  it('S-627: $derivedFaderCurve has exactly $faderCurve\'s grammar and bounds', () => {
    const defs = (JSON.parse(fs.readFileSync(path.join(SHARED, 'convert-plan-1.schema.json'), 'utf8')) as { $defs: Record<string, { required: string[]; additionalProperties: boolean; properties: Record<string, unknown> }> }).$defs;
    expect(defs.$derivedFaderCurve?.required).toEqual(['$derivedFaderCurve']);
    expect(defs.$derivedFaderCurve?.additionalProperties).toBe(false);
    expect(defs.$derivedFaderCurve?.properties.$derivedFaderCurve).toEqual(defs.$faderCurve?.properties.$faderCurve);
  });
  (fs.existsSync(path.join(CORE, '.git')) ? it : it.skip)('differ from the pinned Core schemas only in reviewed descriptions', () => {
    for (const { name, coreRevision, coreSha, descriptionParents } of SCHEMAS) {
      const core = execFileSync('git', ['-C', CORE, 'show', `${coreRevision}:crates/convert/schema/${name}`]);
      expect(createHash('sha256').update(core).digest('hex')).toBe(coreSha);
      const historical = JSON.parse(core.toString()) as Record<string, unknown>;
      const contributor = JSON.parse(fs.readFileSync(path.join(SHARED, name), 'utf8')) as Record<string, unknown>;
      for (const keys of descriptionParents) {
        const descend = (parent: Record<string, unknown>, key: string) => parent[key] as Record<string, unknown>;
        const historicalParent = keys.reduce(descend, historical);
        const contributorParent = keys.reduce(descend, contributor);
        expect(typeof historicalParent.description).toBe('string');
        expect(typeof contributorParent.description).toBe('string');
        expect(contributorParent.description).not.toBe(historicalParent.description);
        contributorParent.description = historicalParent.description;
      }
      expect(contributor).toEqual(historical);
    }
  });
});
