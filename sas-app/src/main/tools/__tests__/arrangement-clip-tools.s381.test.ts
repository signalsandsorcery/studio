/**
 * @jest-environment node
 *
 * S-381 (D-174 / D-175, contract 0.13.0): per-clip fades and gain for agents — arrangement_set_clip,
 * the editor's clip fade handles and clip gain (the contract's clipEditOps). Only the clip named
 * changes; a fade or level change at a split inside continuous audio makes it a real edge (two lowered
 * lanes, the loop carried on in phase); the layer's variant-wide fades / gain become each clip's own in
 * the same undoable step. arrangement_get shows a layer's clip entries in beats. On the fixture DB +
 * runtime (only the project gate is faked): #0 Verse (bars 1–4, 4/4: kick, pad), #1 Hook (bars 5–6,
 * 6/8: lead).
 */
import { lowerLiteral, type ArrangementDoc, type SectionLane } from '@signalsandsorcery/arranger-contract';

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
  arrangement_fade_section,
  arrangement_get,
  arrangement_set_clip,
  arrangement_set_layer,
  arrangement_split,
  arrangementEditTools,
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

/** The lowered lanes of `trackId` in the instance at `index` (what plays), enter bar first. */
function lanes(index: number, trackId: string): SectionLane[] {
  const lowered = lowerLiteral(doc(), catalog());
  const block = lowered.blocks[index];
  if (!block || block.kind !== 'section') throw new Error(`no section block ${index}`);
  return block.lanes
    .filter((l) => String(lowered.stems[l.stem_ref]?.trackId ?? l.stem_ref) === trackId)
    .sort((a, b) => a.enter_bar - b.enter_bar);
}

/** The layer's summary in arrangement_get (the variant of instance `index`). */
async function layerView(index: number, trackId: string): Promise<Record<string, unknown>> {
  const got = out(await run(arrangement_get));
  const instances = got.instances as Array<{ variantId: string }>;
  const variants = got.variants as Array<{ variantId: string; layers: Array<Record<string, unknown>> }>;
  const variant = variants.find((v) => v.variantId === instances[index].variantId);
  const layer = variant?.layers.find((l) => l.trackId === trackId);
  if (!layer) throw new Error(`no layer ${trackId}`);
  return layer;
}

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

describe('arrangement_set_clip: one clip\'s own fades', () => {
  it('a fade-out on the second clip of a split kick: only that clip fades; the first plays on unfaded; one undo step', async () => {
    await run(arrangement_split, { track: 'kick', bar: 3 });
    const before = lanes(0, p.tracks.a1);
    expect(before).toHaveLength(1); // a split alone changes nothing that plays

    const r = await run(arrangement_set_clip, { track: 'kick', bar: 3, fadeOutBeats: 4, fadeOutCurve: 'sCurve' });
    expect(r).toMatchObject({ success: true });
    expect(out(r).clip).toEqual({ fromBar: 3, toBar: 4 });
    // The clip ends with the run: still one lane, its fade-out the clip's own.
    expect(lanes(0, p.tracks.a1)).toEqual([expect.objectContaining({ enter_bar: 1, fade_out_beats: 4, fade_out_curve: 'sCurve' })]);
    // arrangement_get shows the entry: at the section's end (bar 5, beat 1), the clip ending there.
    expect((await layerView(0, p.tracks.a1)).clips).toEqual([{ bar: 5, beat: 1, fadeOutBeats: 4, fadeOutCurve: 'sCurve' }]);

    // A fade-in on the second clip makes the split a real edge: two lanes, the loop carried on.
    const inner = await run(arrangement_set_clip, { track: 'kick', bar: 4, fadeInBeats: 2 });
    expect(inner).toMatchObject({ success: true });
    const split = lanes(0, p.tracks.a1);
    expect(split).toHaveLength(2);
    expect(split[0]).toMatchObject({ enter_bar: 1, exit_bar: 3 });
    expect(split[0].fade_out_beats ?? 0).toBe(0);
    expect(split[1]).toMatchObject({ enter_bar: 3, fade_in_beats: 2, fade_out_beats: 4, source_offset_beats: 8 });

    await fx.undo();
    expect(lanes(0, p.tracks.a1)).toEqual([expect.objectContaining({ enter_bar: 1, fade_out_beats: 4 })]);
  });

  it('6/8: the lead\'s fade-in by the beat of its clip, named within the instance', async () => {
    const r = await run(arrangement_set_clip, { instance: 'the hook', track: 'lead', fadeInBeats: 1.5, fadeInCurve: 'linear' });
    expect(r).toMatchObject({ success: true });
    expect(lanes(1, p.tracks.b1)).toEqual([expect.objectContaining({ enter_bar: 1, fade_in_beats: 1.5, fade_in_curve: 'linear' })]);
  });
});

describe('arrangement_set_clip: one clip\'s own level', () => {
  it('gain on the first of two clips: a level change at the split cuts the run in phase; the other clip stays at unity', async () => {
    await run(arrangement_split, { track: 'kick', bar: 3 });
    const splitDoc = JSON.stringify(doc());
    const r = await run(arrangement_set_clip, { track: 'kick', bar: 1, gainDb: -6 });
    expect(r).toMatchObject({ success: true });
    const [first, second] = lanes(0, p.tracks.a1);
    expect(first).toMatchObject({ enter_bar: 1, exit_bar: 3, gain_db: -6 });
    expect(second).toMatchObject({ enter_bar: 3, source_offset_beats: 8 });
    expect(second.gain_db ?? 0).toBe(0);
    // A clip's level holds on through the audio after it, so the next clip pins its own 0 dB.
    expect((await layerView(0, p.tracks.a1)).clips).toEqual([{ bar: 1, beat: 1, gainDb: -6 }, { bar: 3, beat: 1, gainDb: 0 }]);

    // 0 = unity: the edge goes away again — one lane, no seam, and the doc as it was before the gain.
    const reset = await run(arrangement_set_clip, { track: 'kick', bar: 1, gainDb: 0 });
    expect(reset).toMatchObject({ success: true });
    expect(lanes(0, p.tracks.a1)).toEqual([expect.objectContaining({ enter_bar: 1, source_offset_beats: 0 })]);
    expect((await layerView(0, p.tracks.a1)).clips).toBeUndefined();
    expect(JSON.stringify(doc())).toBe(splitDoc);
  });

  it('the layer\'s variant-wide gain becomes each clip\'s own in the same step: nothing else changes sound', async () => {
    await run(arrangement_split, { track: 'kick', bar: 3 });
    await run(arrangement_set_layer, { index: 0, track: 'kick', gainDb: -3 });
    expect(lanes(0, p.tracks.a1)).toEqual([expect.objectContaining({ gain_db: -3 })]);
    const r = await run(arrangement_set_clip, { track: 'kick', bar: 3, gainDb: 2 });
    expect(r).toMatchObject({ success: true });
    const [first, second] = lanes(0, p.tracks.a1);
    expect(first).toMatchObject({ enter_bar: 1, exit_bar: 3, gain_db: -3 });
    expect(second).toMatchObject({ enter_bar: 3, gain_db: 2 });
    expect((await layerView(0, p.tracks.a1)).gainDb).toBeUndefined(); // handed to the clips
    await fx.undo(); // one step: the lane gain is back, the clip entries gone
    expect(lanes(0, p.tracks.a1)).toEqual([expect.objectContaining({ gain_db: -3 })]);
    expect((await layerView(0, p.tracks.a1)).clips).toBeUndefined();
  });
});

describe('arrangement_set_clip: refusals and no-ops', () => {
  it('nothing to change, bad values, no clip there, already like that', async () => {
    expect(await run(arrangement_set_clip, { track: 'kick', bar: 1 })).toMatchObject({ success: false, error: 'nothing_to_change' });
    expect(await run(arrangement_set_clip, { track: 'kick', bar: 1, gainDb: 30 })).toMatchObject({ success: false, error: 'invalid_gain' });
    expect(await run(arrangement_set_clip, { track: 'kick', bar: 1, fadeInBeats: -1 })).toMatchObject({ success: false, error: 'invalid_fade' });
    expect(await run(arrangement_set_clip, { track: 'kick', bar: 1, fadeInCurve: 'wobbly' })).toMatchObject({ success: false, error: 'invalid_curve' });
    expect(await run(arrangement_set_clip, { track: 'lead', bar: 1, gainDb: -3 })).toMatchObject({ success: false, error: 'nothing_to_copy' });
    const same = await run(arrangement_set_clip, { track: 'kick', bar: 1, gainDb: 0 });
    expect(same).toMatchObject({ success: false, error: 'no_change' });
    expect(same.message).toContain('already plays like that');
  });

  it('is registered with the other edit tools; the layer and section fade tools point to it', () => {
    expect(arrangementEditTools.map((t) => t.name)).toContain('arrangement_set_clip');
    expect(arrangement_set_clip).toMatchObject({ scope: 'project', deferLoading: true, emits: ['arrangement:edited'], cli: { command: 'arrangement clip' } });
    expect(arrangement_set_layer.description).toContain('arrangement_set_clip');
    expect(arrangement_fade_section.description).toContain('arrangement_set_clip');
  });
});
