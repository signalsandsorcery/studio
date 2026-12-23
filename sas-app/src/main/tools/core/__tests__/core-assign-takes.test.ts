/**
 * @jest-environment node
 *
 * `arrangement_assign_takes` on a core project: which take each section plays. Through the registry (an agent's door)
 * and the arranger's button (coreIpcAssignTakes), over the fake core that applies the contract's own ops.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('../../../services/core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));

import { altChoice, orderedInstances, type ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import type { AssignTakesGroup } from '../../../../shared/types/assign-takes.types';
import type { OperationResult } from '../../../../shared/types/tool-registry.types';
import { ArrangementDocClient, noteArrangementSessionChanged } from '../../../../audio-engine/arrangement-doc-client';
import { BatchIdMinter } from '../../../../audio-engine/arrangement-batch-ids';
import { ARRANGEMENT_ID, FakeCoreS7, listingWith } from '../../../services/__tests__/fixtures/core-s7-fake-core';
import { installFakeCoreS6, uninstallFakeCoreS6 } from '../../../services/__tests__/fixtures/core-s6-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { coreIpcAssignTakes } from '../../../services/core-arrangement-pane';
import { _setCoreArrangementClientForTests, _setCoreArrangementListingForTests } from '../../../services/core-arrangement-doc';
import { _setCoreEditFollowForTests } from '../../../services/core-arrangement-store';
import { arrangementEditTools } from '../../arrangement-edit-tools';

type Json = Record<string, unknown>;

let fake: FakeCoreS7;
const registry = ToolRegistry.getInstance();
const run = (name: string, params: Json = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });
const applies = (): number => fake.arrCalls.filter((c) => c.method === 'arrangement.applyOps').length;
const docNow = (): ArrangementDoc => fake.arrDoc as ArrangementDoc;
const picks = (): Array<Record<string, number> | undefined> => orderedInstances(docNow()).map((i) => i.altPicks);

/** Verse, Verse, Verse, Chorus, on a project whose verse tracks are grouped as `groups` says (name → group, order). */
async function open(groups: Record<string, [string, number]>): Promise<void> {
  const core = new FakeCoreS7();
  for (const t of (core as unknown as { scene(id: string): Json }).scene(IDS.verse).tracks as Json[]) {
    const g = groups[String(t.name)];
    if (g) [t.altGroupId, t.altOrder] = g;
  }
  fake = installFakeCoreS6(core) as FakeCoreS7;
  const client = new ArrangementDocClient(() => fake, { batchIds: new BatchIdMinter('abcdefghijklmnopqrst'), sleep: async () => undefined, log: () => undefined });
  _setCoreArrangementClientForTests(async () => client);
  _setCoreArrangementListingForTests(() => listingWith([ARRANGEMENT_ID]));
  noteArrangementSessionChanged();
  _setCoreEditFollowForTests(async () => 'not-playing');
  await run('arrangement_duplicate_instance', { index: 0 });
  await run('arrangement_duplicate_instance', { index: 0 });
  fake.arrCalls.length = 0;
}

const THREE: Record<string, [string, number]> = { Drums: ['vox', 0], Bass: ['vox', 4], 'Synth Lead': ['vox', 9] };

/** The takes of the first group a reply names: "1", or "1!" when it is pinned. */
function takes(r: OperationResult): string[] {
  const groups = (r.changes as { assignments: AssignTakesGroup[] }).assignments;
  return (groups[0]?.instances ?? []).map((i) => `${i.take}${i.picked ? '!' : ''}`);
}

/** Which of the three layers the contract lets play in each verse: what the engine's plan reads. */
function sounding(): string[] {
  const catalog = fake.catalog();
  let verse = 0;
  return orderedInstances(docNow()).flatMap((i) => {
    const sceneId = docNow().variants[i.variantId].sceneId;
    if (String(sceneId) !== IDS.verse) return [];
    verse += 1;
    return catalog.tracks.filter((t) => altChoice(catalog, t, i, verse, sceneId) === 'chosen').map((t) => String(t.name));
  });
}

beforeEach(() => {
  for (const m of ['warn', 'log', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registry.clear();
  registry.registerAll([...arrangementEditTools]);
});

afterEach(() => {
  _setCoreEditFollowForTests(null);
  _setCoreArrangementClientForTests(null);
  _setCoreArrangementListingForTests(null);
  uninstallFakeCoreS6();
  registry.clear();
  jest.restoreAllMocks();
});

describe('arrangement_assign_takes', () => {
  it('takes play by position until one is pinned; the pin changes what sounds, and one undo takes it back', async () => {
    await open(THREE);
    expect(sounding()).toEqual(['Drums', 'Bass', 'Synth Lead']);
    const r = await run('arrangement_assign_takes', { index: 2, take: 1 });
    expect(r.changes).toMatchObject({ status: 'applied', applied: 1, pruned: 0 });
    expect(takes(r)).toEqual(['1!']);
    expect(picks()).toEqual([undefined, undefined, { vox: 0 }, undefined]);
    expect(sounding()).toEqual(['Drums', 'Bass', 'Drums']);
    expect(applies()).toBe(1);
    expect(r.events?.map((e) => e.type)).toEqual(['arrangement:edited']);
    expect((await run('arrangement_undo')).success).toBe(true);
    expect(sounding()).toEqual(['Drums', 'Bass', 'Synth Lead']);
  });

  it('take=auto frees one section; no section frees them all in one step', async () => {
    await open(THREE);
    for (const index of [0, 1, 2]) await run('arrangement_assign_takes', { index, take: 3 });
    expect(sounding()).toEqual(['Synth Lead', 'Synth Lead', 'Synth Lead']);
    expect(takes(await run('arrangement_assign_takes', { index: 1, take: 'auto' }))).toEqual(['2']);
    expect(sounding()).toEqual(['Synth Lead', 'Bass', 'Synth Lead']);
    fake.arrCalls.length = 0;
    const all = await run('arrangement_assign_takes');
    expect(all.changes).toMatchObject({ status: 'applied', applied: 2 });
    expect(takes(all)).toEqual(['1', '2', '3']);
    expect(sounding()).toEqual(['Drums', 'Bass', 'Synth Lead']);
    expect(applies()).toBe(1);
  });

  it('a preview and a second run send nothing', async () => {
    await open(THREE);
    const plan = await run('arrangement_assign_takes', { index: 0, take: 2, apply: false });
    expect(plan.changes).toMatchObject({ status: 'planned', applied: 0 });
    expect(takes(plan)).toEqual(['2!']);
    expect(plan.events?.map((e) => (e.payload as Json).label)).toEqual([null]);
    expect(applies()).toBe(0);
    await run('arrangement_assign_takes', { index: 0, take: 2 });
    const again = await run('arrangement_assign_takes', { index: 0, take: 2 });
    expect(again.changes).toMatchObject({ status: 'already-assigned', applied: 0 });
    expect(applies()).toBe(1);
  });

  it('refuses a take that is not there, a section without takes, and a take with no section', async () => {
    await open(THREE);
    const error = async (params: Json): Promise<unknown> => (await run('arrangement_assign_takes', params)).error;
    expect(await error({ index: 0, take: 4 })).toBe('take_out_of_range');
    expect(await error({ index: 3, take: 1 })).toBe('not_a_take');
    expect(await error({ take: 1 })).toBe('missing_instance');
    expect(await error({ index: 0, take: 0 })).toBe('invalid_take');
    expect(applies()).toBe(0);
  });

  it('with two groups in a scene, a layer names the one meant; the other keeps its pins', async () => {
    await open({ Drums: ['a', 0], Bass: ['a', 1], 'Synth Lead': ['b', 0], 'Synth Lead 2': ['b', 1] });
    expect((await run('arrangement_assign_takes', { index: 0, take: 2 })).error).toBe('several_groups');
    await run('arrangement_assign_takes', { index: 0, take: 2, track: 'Bass' });
    await run('arrangement_assign_takes', { index: 0, take: 2, track: IDS.lead });
    expect(picks()[0]).toEqual({ a: 1, b: 1 });
    await run('arrangement_assign_takes', { track: 'Bass' });
    expect(picks()[0]).toEqual({ b: 1 });
  });

  it('a pin of a group that is no longer one is dropped, and counted', async () => {
    await open(THREE);
    const first = orderedInstances(docNow())[0];
    (first as unknown as Json).altPicks = { gone: 3 };
    const r = await run('arrangement_assign_takes');
    expect(r.changes).toMatchObject({ status: 'applied', pruned: 1, applied: 1 });
    expect(picks()[0]).toBeUndefined();
  });

  it('a project without takes has nothing to assign', async () => {
    await open({});
    const r = await run('arrangement_assign_takes');
    expect(r.changes).toMatchObject({ status: 'nothing-to-assign', assignments: [] });
    expect(applies()).toBe(0);
  });
});

describe("the arranger's button", () => {
  it('knows whether there is anything to put in order, and does it', async () => {
    await open(THREE);
    const plan = (): ReturnType<typeof coreIpcAssignTakes> => coreIpcAssignTakes({ apply: false });
    expect(await plan()).toMatchObject({ ok: true, data: { status: 'already-assigned' } });
    await run('arrangement_assign_takes', { index: 1, take: 1 });
    expect(await plan()).toMatchObject({ ok: true, data: { status: 'planned' } });
    const done = await coreIpcAssignTakes({ apply: true });
    expect(done).toMatchObject({ ok: true, data: { status: 'applied', applied: 1, groups: [{ takes: 3 }] } });
    expect(sounding()).toEqual(['Drums', 'Bass', 'Synth Lead']);
    expect(await coreIpcAssignTakes({ instanceId: String(orderedInstances(docNow())[0].id), take: 9 })).toMatchObject({ ok: false });
  });
});
