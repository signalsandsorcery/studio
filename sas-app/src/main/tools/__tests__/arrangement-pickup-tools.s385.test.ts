/**
 * @jest-environment node
 *
 * S-385 (D-179 / D-180, contract 0.14.0): the song's pickup bars for agents — arrangement_set_pickup, the
 * editor's "+ Bar" / "−" left of bar 1 (the contract's set_pickup_bars) — and arrangement_get showing them.
 * Song bar 1 stays the first section's downbeat; quarter-note positions count from the song start, so they
 * move by the pickup. On the fixture DB + runtime (only the project gate is faked): #0 Verse (bars 1–4,
 * 4/4, 16 qn: kick, pad), #1 Hook (bars 5–6, 6/8, 6 qn: lead).
 */
import { lowerLiteral, type ArrangementDoc, type Op } from '@signalsandsorcery/arranger-contract';

import type { OperationResult } from '../../../shared/types/tool-registry.types';

jest.mock('../lib/prerequisites', () => ({ ...jest.requireActual('../lib/prerequisites'), requireProjectAsync: jest.fn() }));

let mockOpenStore: ((action: string) => Promise<unknown>) | null = null;
jest.mock('../lib/core-shared-route', () => ({ ...jest.requireActual('../lib/core-shared-route'), isCoreSharedRoute: (): boolean => true }));
jest.mock('../../services/core-arrangement-store', () => ({
  ...jest.requireActual('../../services/core-arrangement-store'),
  openCoreArrangementStore: (action: string): Promise<unknown> => (mockOpenStore as (a: string) => Promise<unknown>)(action),
}));

import { requireProjectAsync } from '../lib/prerequisites';
import { workspaceEditStore, type WorkspaceEditStore } from './helpers/workspace-edit-store';
import { seedArrangerProject, type SeededArrangerProject } from '../../services/arranger/__tests__/arranger-stem-fixtures';
import { arrangement_get, arrangement_move_instance, arrangement_set_pickup, arrangementEditTools } from '../arrangement-edit-tools';
import { CHANNEL_TOOL_MAP } from '../tool-coverage-ledger';
import { TOOL_PREREQUISITES } from '../../services/prerequisite-graph.generated';

const mockGate = requireProjectAsync as jest.MockedFunction<typeof requireProjectAsync>;

let p: SeededArrangerProject;
let fx: WorkspaceEditStore;
let arrangementId: string;

type Tool = { handler: (params: Record<string, unknown>) => Promise<OperationResult> };
const run = (tool: Tool, params: Record<string, unknown> = {}): Promise<OperationResult> => tool.handler(params);
const out = (r: OperationResult): Record<string, unknown> => (r.changes ?? {}) as Record<string, unknown>;
const doc = (): ArrangementDoc => fx.workspace.load(p.projectId, arrangementId) as ArrangementDoc;
const catalog = (): ReturnType<WorkspaceEditStore['workspace']['catalog']> => fx.workspace.catalog(p.projectId);
type InstanceView = { label: string; startBar: number; startQn: number };

beforeEach(async () => {
  jest.clearAllMocks();
  p = await seedArrangerProject('pickup-tools');
  fx = workspaceEditStore(p.db, p.projectId);
  mockOpenStore = fx.open;
  mockGate.mockResolvedValue({ ok: true, project: { id: p.projectId } } as never);
  arrangementId = fx.workspace.getOrCreateProjectArrangement(p.projectId);
});
afterEach(() => {
  p.destroy();
});

describe('arrangement_set_pickup', () => {
  it('2 pickup bars before the verse: one undoable edit; arrangement_get counts quarter notes from the song start, bars from the verse', async () => {
    const before = out(await run(arrangement_get));
    expect(before).toMatchObject({ pickupBars: 0, pickupQn: 0, totalBars: 6, totalQn: 22 });
    expect((before.instances as InstanceView[]).map((i) => [i.label, i.startBar, i.startQn])).toEqual([['Verse', 1, 0], ['Hook', 5, 16]]);

    const r = await run(arrangement_set_pickup, { bars: 2 });
    expect(r).toMatchObject({ success: true, changes: { pickupBars: 2, pickupQn: 8, leadsInto: 'Verse' } });
    expect(r.message).toMatch(/Set the pickup to 2 bars\. Verse's loop leads in to bar 1/);
    expect(doc().pickupBars).toBe(2);
    // What plays: the verse's loop leads in from the song start (the contract's lowering).
    expect(lowerLiteral(doc(), catalog()).pickup).toMatchObject({ bars: 2, beats: 8 });

    const got = await run(arrangement_get);
    expect(out(got)).toMatchObject({ pickupBars: 2, pickupQn: 8, totalBars: 6, totalQn: 30 });
    expect((out(got).instances as InstanceView[]).map((i) => [i.label, i.startBar, i.startQn])).toEqual([['Verse', 1, 8], ['Hook', 5, 24]]);
    expect(got.message).toMatch(/2 pickup bars/);

    await fx.undo();
    expect('pickupBars' in doc()).toBe(false);
    expect(out(await run(arrangement_get))).toMatchObject({ pickupBars: 0, pickupQn: 0, totalQn: 22 });
  });

  it('they are the song\'s: move the hook first and it fills them, in its own meter (2 bars of 6/8 = 6 qn)', async () => {
    await run(arrangement_set_pickup, { bars: 2 });
    expect(await run(arrangement_move_instance, { index: 1, toIndex: 0 })).toMatchObject({ success: true });
    expect(doc().pickupBars).toBe(2);
    const got = out(await run(arrangement_get));
    expect(got).toMatchObject({ pickupBars: 2, pickupQn: 6 });
    expect((got.instances as InstanceView[]).map((i) => [i.label, i.startBar, i.startQn])).toEqual([['Hook', 1, 6], ['Verse', 3, 12]]);
  });

  it('0 removes them; the same count again is no change', async () => {
    await run(arrangement_set_pickup, { bars: 3 });
    expect(await run(arrangement_set_pickup, { bars: 3 })).toMatchObject({ success: false, error: 'no_change' });
    const removed = await run(arrangement_set_pickup, { bars: 0 });
    expect(removed).toMatchObject({ success: true, changes: { pickupBars: 0, pickupQn: 0 } });
    expect('pickupBars' in doc()).toBe(false);
    expect(await run(arrangement_set_pickup, { bars: 0 })).toMatchObject({ success: false, error: 'no_change' });
  });

  it('refuses anything but a whole number from 0 to 64, before touching the arrangement', async () => {
    for (const bad of [-1, 1.5, 65, 'two', null, undefined]) {
      const r = await run(arrangement_set_pickup, bad === undefined ? {} : { bars: bad });
      expect({ bad, error: r.error, success: r.success }).toEqual({ bad, error: 'invalid_pickup', success: false });
      expect(r.remediation).toBeDefined();
    }
    expect('pickupBars' in doc()).toBe(false);
  });

  it('works on an arrangement with no sections yet: the bars wait, silent, for the first section', async () => {
    const ids = Object.keys(doc().instances);
    fx.workspace.apply(p.projectId, arrangementId, ids.map((id): Op => ({ op: 'delete_instance', instanceId: id as never })), 'edit', 'Clear');
    expect(Object.keys(doc().instances)).toEqual([]);
    const r = await run(arrangement_set_pickup, { bars: 1 });
    expect(r).toMatchObject({ success: true, changes: { pickupBars: 1, pickupQn: 0, leadsInto: null } });
    expect(r.message).toMatch(/first section/);
  });

  it('is registered with the edit tools, behind the editor\'s applyOps channel, with the project gate', () => {
    expect(arrangementEditTools.map((t) => t.name)).toContain('arrangement_set_pickup');
    expect(arrangement_set_pickup).toMatchObject({ scope: 'project', deferLoading: true, emits: ['arrangement:edited'], cli: { command: 'arrangement pickup' } });
    expect(CHANNEL_TOOL_MAP['arrangement:applyOps']?.tools).toContain('arrangement_set_pickup');
    expect(TOOL_PREREQUISITES.arrangement_set_pickup).toEqual(['project_bound']);
    expect(arrangement_get.description).toContain('pickupBars');
  });
});
