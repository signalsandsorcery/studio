/**
 * @jest-environment node
 *
 * S-391: the field-ownership table and its guard.
 * - Compile time (tsc runs over this file): the `@ts-expect-error` fixtures prove that two owners of one field, a field
 *   with no owner, and a via that names a non-owner are TYPE errors, with the same checks the real table carries.
 * - The guard (here, at test time): the table equals the ranked top-40 list, every entry names a registered,
 *   non-readOnly tool, every via names owners, every undo builder matches the declared strategy and every tool an
 *   inverse may call is registered.
 */
import * as path from 'path';
import * as ts from 'typescript';
import {
  COMMAND_FIELDS,
  FIELD_KEYS,
  FIELD_OWNER,
  FIELD_OWNERSHIP_CHECK,
  TOP_MUTATING_TOOLS,
  VIA_CHECK,
  conceptFieldsFor,
  instanceKey,
  intentFieldKeys,
  type AssertNoViolation,
  type CommandFieldsEntry,
  type FieldKey,
  type FieldOwnershipViolation,
  type ViaViolation,
} from '../command-fields';
import { UNDO_SPECS } from '../intent-undo';
import { collectToolDefinitions, findTsFiles, parse, type ScannedToolDefinition } from '../../__tests__/helpers/ast-scan';

// ─── compile-time fixtures ──────────────────────────────────────────────────────────────────────────────────────────

const GOOD = {
  set_a: { kind: 'owner', scope: ['track'], fields: ['x.a'], undo: 'inverse' },
  set_b: { kind: 'owner', scope: ['track'], fields: ['x.b'], undo: 'checkpoint' },
  combo: { kind: 'via', scope: ['track'], via: ['set_a', 'set_b'], undo: 'checkpoint' },
} as const;
const goodOwnership: AssertNoViolation<FieldOwnershipViolation<typeof GOOD, 'x.a' | 'x.b'>> = true;
const goodVia: AssertNoViolation<ViaViolation<typeof GOOD>> = true;

const TWO_OWNERS = {
  set_a: { kind: 'owner', scope: ['track'], fields: ['x.a'], undo: 'inverse' },
  also_a: { kind: 'owner', scope: ['track'], fields: ['x.a'], undo: 'inverse' },
} as const;
// @ts-expect-error — field 'x.a' has two owner commands (S-377 as a build failure)
const twoOwners: AssertNoViolation<FieldOwnershipViolation<typeof TWO_OWNERS, 'x.a'>> = true;

const NO_OWNER = {
  set_a: { kind: 'owner', scope: ['track'], fields: ['x.a'], undo: 'inverse' },
} as const;
// @ts-expect-error — field 'x.b' has no owner command
const noOwner: AssertNoViolation<FieldOwnershipViolation<typeof NO_OWNER, 'x.a' | 'x.b'>> = true;

const VIA_TO_VIA = {
  set_a: { kind: 'owner', scope: ['track'], fields: ['x.a'], undo: 'inverse' },
  alias: { kind: 'via', scope: ['track'], via: ['set_a'], undo: 'inverse' },
  alias_of_alias: { kind: 'via', scope: ['track'], via: ['alias'], undo: 'inverse' },
} as const;
// @ts-expect-error — 'alias_of_alias' is via 'alias', which is not an owner command
const viaToVia: AssertNoViolation<ViaViolation<typeof VIA_TO_VIA>> = true;

// ─── the registry scan (same universe as chat-promoted-tools-exist / ipc-tool-coverage) ───────────────────────────

const MAIN_DIR = path.resolve(__dirname, '..', '..');
const SCAN_FILES = [
  ...findTsFiles(path.join(MAIN_DIR, 'tools')),
  ...findTsFiles(path.join(MAIN_DIR, 'workflows')),
  path.join(MAIN_DIR, 'services', 'tool-search.ts'),
];

interface ScannedFlags {
  readOnly: boolean;
  file: string;
}

/** name → whether its definition literal says `readOnly: true`. */
function scanReadOnly(): Map<string, ScannedFlags> {
  const out = new Map<string, ScannedFlags>();
  for (const file of SCAN_FILES) {
    const src = parse(file);
    const consts = new Map<string, string>();
    const collect = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isStringLiteralLike(n.initializer)) {
        consts.set(n.name.text, n.initializer.text);
      }
      ts.forEachChild(n, collect);
    };
    collect(src);
    const visit = (n: ts.Node): void => {
      if (ts.isObjectLiteralExpression(n)) {
        let name: string | undefined;
        let hasHandler = false;
        let readOnly = false;
        for (const p of n.properties) {
          const pn = p.name && ts.isIdentifier(p.name) ? p.name.text : undefined;
          if (pn === 'handler') hasHandler = true;
          if (pn === 'name' && ts.isPropertyAssignment(p)) {
            if (ts.isStringLiteralLike(p.initializer)) name = p.initializer.text;
            else if (ts.isIdentifier(p.initializer)) name = consts.get(p.initializer.text);
          }
          if (pn === 'readOnly' && ts.isPropertyAssignment(p) && p.initializer.kind === ts.SyntaxKind.TrueKeyword) readOnly = true;
        }
        if (name && hasHandler) out.set(name, { readOnly, file });
      }
      ts.forEachChild(n, visit);
    };
    visit(src);
  }
  return out;
}

const scanned = scanReadOnly();
const universe = new Map<string, ScannedToolDefinition>();
for (const f of SCAN_FILES) collectToolDefinitions(parse(f), universe);

describe('field ownership: compile-time checks (S-391)', () => {
  it('the real table carries both checks, and the fixtures type-check as expected', () => {
    expect(FIELD_OWNERSHIP_CHECK).toBe(true);
    expect(VIA_CHECK).toBe(true);
    expect([goodOwnership, goodVia, twoOwners, noOwner, viaToVia]).toEqual([true, true, true, true, true]);
  });
});

describe('field ownership: the guard (S-391)', () => {
  const entries = Object.entries(COMMAND_FIELDS) as Array<[string, CommandFieldsEntry]>;

  it('the scan found a meaningful tool universe', () => {
    expect(scanned.size).toBeGreaterThan(200);
  });

  it('the table is exactly the ranked list (the top 40, grown to 44 by S-406 and 46 by S-419, 45 after D-674 retired render_to_performance; no duplicates)', () => {
    expect(TOP_MUTATING_TOOLS).toHaveLength(45);
    expect(new Set(TOP_MUTATING_TOOLS).size).toBe(45);
    expect(Object.keys(COMMAND_FIELDS).sort()).toEqual([...TOP_MUTATING_TOOLS].sort());
  });

  it('every entry names a registered, mutating (not readOnly) tool', () => {
    const missing = entries.map(([name]) => name).filter((name) => !scanned.has(name));
    const readOnly = entries.map(([name]) => name).filter((name) => scanned.get(name)?.readOnly === true);
    expect({ missing, readOnly }).toEqual({ missing: [], readOnly: [] });
  });

  it('no field has two owner commands, and every field has one', () => {
    const owners = new Map<string, string[]>();
    for (const [name, entry] of entries) {
      if (entry.kind !== 'owner') continue;
      for (const f of entry.fields) owners.set(f, [...(owners.get(f) ?? []), name]);
    }
    const twice = [...owners].filter(([, cmds]) => cmds.length > 1);
    const orphaned = (Object.keys(FIELD_KEYS) as FieldKey[]).filter((f) => !owners.has(f));
    expect({ twice, orphaned }).toEqual({ twice: [], orphaned: [] });
    for (const [field, cmds] of owners) expect(FIELD_OWNER[field as FieldKey]).toBe(cmds[0]);
  });

  it('every via names owner commands only, and owners list at least one field', () => {
    for (const [name, entry] of entries) {
      if (entry.kind === 'owner') expect({ name, fields: entry.fields.length > 0 }).toEqual({ name, fields: true });
      else for (const v of entry.via) expect({ name, via: v, isOwner: COMMAND_FIELDS[v as keyof typeof COMMAND_FIELDS]?.kind }).toEqual({ name, via: v, isOwner: 'owner' });
    }
  });

  it('every entry declares a scope and an undo strategy whose builder exists with the same strategy', () => {
    for (const [name, entry] of entries) {
      expect(entry.scope.length).toBeGreaterThan(0);
      const spec = UNDO_SPECS[name as keyof typeof UNDO_SPECS];
      expect({ name, strategy: spec?.strategy }).toEqual({ name, strategy: entry.undo });
      expect(['inverse', 'checkpoint', 'inverse+checkpoint']).toContain(entry.undo);
    }
  });

  it('every tool an inverse may call is a registered tool; checkpoint-only builders call none', () => {
    for (const [name, entry] of entries) {
      const spec = UNDO_SPECS[name as keyof typeof UNDO_SPECS];
      for (const t of spec.inverseTools) expect({ name, inverseTool: t, registered: universe.has(t) }).toEqual({ name, inverseTool: t, registered: true });
      if (entry.undo === 'checkpoint') expect(spec.inverseTools).toEqual([]);
      else expect(spec.inverseTools.length).toBeGreaterThan(0);
    }
  });
});

describe('intent field keys (S-391)', () => {
  it('owners record their own fields; a via records the fields of the owners it names', () => {
    expect(conceptFieldsFor('dsl_track_volume')).toEqual(['track.volumeDb']);
    expect(conceptFieldsFor('arrangement_set_scene_gain')).toEqual(['scene.levelDb']);
    expect(conceptFieldsFor('compose_scene')).toEqual(['scene.create', 'track.create', 'track.midi', 'track.preset']);
    expect(conceptFieldsFor('not_a_declared_tool')).toEqual([]);
  });

  it('instance keys follow the arranger shape: property → entity:id:path, entity grain → entity:id', () => {
    expect(instanceKey('track.mute', 't1')).toBe('track:t1:mute');
    expect(instanceKey('track.fxChain', 't1')).toBe('track:t1:fx');
    expect(instanceKey('scene.delete', 's1')).toBe('scene:s1');
    expect(instanceKey('project.restore', 'p1')).toBe('project:p1');
  });

  it('keys are built only for scope refs of the field entity', () => {
    expect(intentFieldKeys('compose_scene', [{ kind: 'scene', id: 's9', engineId: '1095' }])).toEqual({
      fields: ['scene.create', 'track.create', 'track.midi', 'track.preset'],
      scope: [{ kind: 'scene', id: 's9', engineId: '1095' }],
      keys: ['scene:s9'],
    });
    expect(intentFieldKeys('dsl_track_mute', [{ kind: 'track', id: 'db-1' }]).keys).toEqual(['track:db-1:mute']);
  });
});
