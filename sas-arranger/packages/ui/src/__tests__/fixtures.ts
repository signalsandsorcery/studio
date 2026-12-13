/**
 * Test documents: the contract's literal-lowering scenarios (the same op logs
 * the contract pins), plus small builders. Every doc goes through applyOps,
 * so the editor is tested on exactly what the ops engine produces.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyOps,
  asArrangementId,
  seedDoc,
  type ArrangementDoc,
  type InstanceId,
  type Op,
  type SceneCatalog,
  type SceneId,
  type TrackId,
  type VariantId,
} from '@signalsandsorcery/arranger-contract';
import { expect } from 'vitest';

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '../../../contract/fixtures');

export function readFixture<T>(rel: string): T {
  return JSON.parse(readFileSync(resolve(FIXTURES, rel), 'utf8')) as T;
}

export const CATALOG = readFixture<SceneCatalog>('literal/catalog.json');

/** A literal scenario's document (fixtures/literal/<name>/ops.json replayed). */
export function scenarioDoc(name: string): ArrangementDoc {
  const result = applyOps(null, readFixture<Op[]>(`literal/${name}/ops.json`));
  expect(result.dropped).toEqual([]);
  return result.doc!;
}

/** a, b, c (or `order`) seeded: instances arr:i1… → variants arr:v1…. */
export function seeded(order?: string[]): ArrangementDoc {
  return seedDoc(CATALOG, (order ?? null) as SceneId[] | null, { arrangementId: asArrangementId('arr'), projectId: 'p' });
}

/** applyOps that must apply every op (the editor's batches are always valid). */
export function applyAll(doc: ArrangementDoc, ops: Op[]): ArrangementDoc {
  const result = applyOps(doc, ops, { catalog: CATALOG });
  expect(result.dropped, JSON.stringify(result.dropped)).toEqual([]);
  return result.doc!;
}

export const I = (s: string) => s as InstanceId;
export const V = (s: string) => s as VariantId;
export const T = (s: string) => s as TrackId;
export const S = (s: string) => s as SceneId;
