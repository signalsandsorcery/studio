/**
 * @jest-environment node
 *
 * Clips for agents (S-118, contract 0.7.0 / S-117, S-120; D-054): Steve's
 * case — a duplicated / pasted piece merged into the run and couldn't be
 * selected or deleted on its own. Now it's its own CLIP: `clip` selectors on
 * copy / delete_region / duplicate pick just that piece; arrangement_split
 * (⌘E) and arrangement_join (⌘J) move boundaries (no audio change); section
 * starts always stay clip edges. On the fixture DB + runtime (only the
 * project gate is faked): #0 Verse (4 bars, 4/4: kick, pad), #1 Hook (2 bars, 6/8: lead).
 */
import { asTrackId, clipRegion, layerBars, type ArrangementDoc } from '@signalsandsorcery/arranger-contract';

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
import {
  arrangement_copy,
  arrangement_delete_region,
  arrangement_duplicate,
  arrangement_insert_instance,
  arrangement_join,
  arrangement_paste,
  arrangement_set_layer,
  arrangement_split,
} from '../arrangement-edit-tools';

const mockGate = requireProjectAsync as jest.MockedFunction<typeof requireProjectAsync>;

let p: SeededArrangerProject;
let fx: WorkspaceEditStore;
let arrangementId: string;

type Tool = { handler: (params: Record<string, unknown>) => Promise<OperationResult> };
const run = (tool: Tool, params: Record<string, unknown> = {}): Promise<OperationResult> => tool.handler(params);
const out = (r: OperationResult): Record<string, unknown> => (r.changes ?? {}) as Record<string, unknown>;
const doc = (): ArrangementDoc => fx.workspace.load(p.projectId, arrangementId) as ArrangementDoc;
const catalog = (): ReturnType<WorkspaceEditStore['workspace']['catalog']> => fx.workspace.catalog(p.projectId);
/** The clip around a song bar, as [from, to] (null: off there). */
const clipAt = (trackId: string, bar: number): [number, number] | null => {
  const span = clipRegion(doc(), catalog(), asTrackId(trackId), bar);
  return span ? [span.fromBar, span.toBar] : null;
};
const on = (trackId: string, from: number, to: number): boolean[] => {
  const bars = layerBars(doc(), catalog(), asTrackId(trackId));
  return Array.from({ length: to - from + 1 }, (_, i) => bars[from - 1 + i]?.on === true);
};

beforeEach(async () => {
  jest.clearAllMocks();
  p = await seedArrangerProject('clip-tools');
  fx = workspaceEditStore(p.db, p.projectId);
  mockOpenStore = fx.open;
  mockGate.mockResolvedValue({ ok: true, project: { id: p.projectId } } as never);
  arrangementId = fx.workspace.getOrCreateProjectArrangement(p.projectId);
});
afterEach(() => {
  p.destroy();
});

describe('Steve\'s case: a duplicated piece is its own clip (select / copy / delete it alone)', () => {
  it('duplicate the kick\'s bars 1–2 → bars 3–4 are a separate clip; copy and delete just that clip', async () => {
    expect(clipAt(p.tracks.a1, 3)).toEqual([1, 4]); // one run, one clip
    const dup = await run(arrangement_duplicate, { region: { instance: 'the verse', track: 'kick', fromBar: 1, toBar: 2 } });
    expect(dup).toMatchObject({ success: true });
    expect(clipAt(p.tracks.a1, 1)).toEqual([1, 2]);
    expect(clipAt(p.tracks.a1, 3)).toEqual([3, 4]);

    const copiedClip = await run(arrangement_copy, { clip: { track: 'kick', bar: 4 } });
    expect(out(copiedClip).clipboard).toMatchObject({ kind: 'region', lengthBars: 2 });
    const copiedRun = await run(arrangement_copy, { run: { track: 'kick', bar: 4 } });
    expect(out(copiedRun).clipboard).toMatchObject({ kind: 'region', lengthBars: 4 }); // the run still spans both

    const deleted = await run(arrangement_delete_region, { clip: { track: 'kick', bar: 3 } });
    expect(deleted).toMatchObject({ success: true });
    expect(on(p.tracks.a1, 1, 4)).toEqual([true, true, false, false]); // only the duplicated piece went
  });

  it('a clip selector says where the layer is off, and needs one track', async () => {
    const off = await run(arrangement_copy, { clip: { track: 'lead', bar: 1 } }); // the lead plays in the Hook only
    expect(off).toMatchObject({ success: false, error: 'nothing_to_copy' });
    const two = await run(arrangement_delete_region, { clip: { tracks: ['kick', 'pad'], bar: 1 } });
    expect(two.success).toBe(false);
    expect(two.message).toContain('A clip is one layer');
  });
});

describe('arrangement_split (⌘E) / arrangement_join (⌘J)', () => {
  it('split the kick at bar 3 (within the verse): two clips, no audio change; undo joins it back', async () => {
    const before = on(p.tracks.a1, 1, 4);
    const r = await run(arrangement_split, { instance: 'the verse', track: 'kick', bar: 3 });
    expect(r).toMatchObject({ success: true });
    expect(clipAt(p.tracks.a1, 2)).toEqual([1, 2]);
    expect(clipAt(p.tracks.a1, 3)).toEqual([3, 4]);
    expect(on(p.tracks.a1, 1, 4)).toEqual(before);
    await fx.undo();
    expect(clipAt(p.tracks.a1, 3)).toEqual([1, 4]);
  });

  it('join the verse\'s kick: its splits go, one clip again', async () => {
    await run(arrangement_split, { track: 'kick', bars: [2, 4] }); // song bars
    expect(clipAt(p.tracks.a1, 3)).toEqual([2, 3]);
    const r = await run(arrangement_join, { instance: 'the verse', track: 'kick' });
    expect(r).toMatchObject({ success: true });
    expect(clipAt(p.tracks.a1, 3)).toEqual([1, 4]);
  });

  it('section starts always stay clip edges (S-120): split there is refused, join says so', async () => {
    // The kick also plays through the Hook: one continuous run across the section start (bar 5).
    expect(await run(arrangement_set_layer, { instance: 'the hook', trackId: p.tracks.a1, play: 'on' })).toMatchObject({ success: true });
    expect(clipAt(p.tracks.a1, 4)).toEqual([1, 4]);
    expect(clipAt(p.tracks.a1, 5)).toEqual([5, 6]);

    const atSection = await run(arrangement_split, { track: 'kick', bar: 5 });
    expect(atSection).toMatchObject({ success: false, error: 'no_change' });
    expect(atSection.message).toContain('nothing to split there');

    const across = await run(arrangement_join, { track: 'kick', fromBar: 1, toBar: 6 });
    expect(across).toMatchObject({ success: false, error: 'no_change' });
    expect(across.message).toContain('sections always split clips');
  });

  it('refuses without a bar or a track', async () => {
    expect(await run(arrangement_split, { track: 'kick' })).toMatchObject({ success: false, error: 'missing_bar' });
    expect(await run(arrangement_split, { bar: 3 })).toMatchObject({ success: false, error: 'missing_track' });
  });
});

describe('arrangement_get shows the clips', () => {
  it('a layer\'s splits appear in its summary (variant-local bars)', async () => {
    const { arrangement_get } = await import('../arrangement-edit-tools');
    await run(arrangement_split, { instance: 'the verse', track: 'kick', bar: 3 });
    const got = out(await run(arrangement_get));
    const variants = got.variants as Array<{ sceneId: string; layers: Array<{ trackId: string; splits?: number[] }> }>;
    const verse = variants.find((v) => v.sceneId === p.sceneA);
    expect(verse?.layers.find((l) => l.trackId === p.tracks.a1)?.splits).toEqual([3]);
    expect(verse?.layers.find((l) => l.trackId === p.tracks.a2)?.splits).toBeUndefined();
  });
});

describe('clip boundaries travel through the clipboard (RegionClipLane.splits)', () => {
  it('copy a split kick, paste it into a second verse: the paste arrives as the same two clips', async () => {
    await run(arrangement_split, { instance: 'the verse', track: 'kick', bar: 3 });
    const copied = await run(arrangement_copy, { region: { instance: 'the verse', track: 'kick' } });
    expect(copied).toMatchObject({ success: true });
    expect(await run(arrangement_insert_instance, { scene: 'Verse' })).toMatchObject({ success: true }); // #2 Verse (2), bars 7–10
    // Silence the new verse's kick first, so the paste (not the fresh drop) is what plays there.
    expect(await run(arrangement_delete_region, { instance: 'Verse (2)', track: 'kick' })).toMatchObject({ success: true });
    const pasted = await run(arrangement_paste, { at: { instance: 'Verse (2)' } });
    expect(pasted).toMatchObject({ success: true });
    expect(clipAt(p.tracks.a1, 7)).toEqual([7, 8]);
    expect(clipAt(p.tracks.a1, 9)).toEqual([9, 10]);
  });
});
