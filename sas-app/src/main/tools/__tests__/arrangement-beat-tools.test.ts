/**
 * @jest-environment node
 *
 * S-373 (D-162 / D-163, contract 0.12.0): audio regions at BEAT resolution for agents — Steve: "trim,
 * cut, copy … at a 1 bar resolution. Let's get that down to 1 beat". The region tools take an optional
 * beat next to each bar (1-based, the meter's beat: eighths in 6/8): delete_region / copy / duplicate /
 * join fromBeat / toBeat, clip / run `beat`, paste at { bar, beat }, split `beat`, and the new
 * arrangement_trim_clip (the editor's clip-edge drag). Calls that name only bars behave exactly as
 * before. arrangement_get shows a layer's sub-bar detail in beats. On the fixture DB + runtime (only
 * the project gate is faked): #0 Verse (bars 1–4, 4/4: kick, pad), #1 Hook (bars 5–6, 6/8: lead) —
 * 4 cells a bar, then 6.
 */
import {
  asTrackId,
  clipStarts,
  copyRegion,
  layerCells,
  type ArrangementDoc,
} from '@signalsandsorcery/arranger-contract';

import type { OperationResult } from '../../../shared/types/tool-registry.types';

jest.mock('../lib/prerequisites', () => ({ ...jest.requireActual('../lib/prerequisites'), requireProjectAsync: jest.fn() }));

let mockOpenStore: ((action: string) => Promise<unknown>) | null = null;
jest.mock('../lib/core-shared-route', () => ({ ...jest.requireActual('../lib/core-shared-route'), isCoreSharedRoute: (): boolean => true }));
jest.mock('../../services/core-arrangement-store', () => ({
  ...jest.requireActual('../../services/core-arrangement-store'),
  openCoreArrangementStore: (action: string): Promise<unknown> => (mockOpenStore as (a: string) => Promise<unknown>)(action),
}));

import { requireProjectAsync } from '../lib/prerequisites';
import { arrangementClipboard } from '../../services/arranger/arrangement-clipboard';
import { workspaceEditStore, type WorkspaceEditStore } from './helpers/workspace-edit-store';
import { seedArrangerProject, type SeededArrangerProject } from '../../services/arranger/__tests__/arranger-stem-fixtures';
import {
  arrangement_copy,
  arrangement_delete_region,
  arrangement_duplicate,
  arrangement_get,
  arrangement_join,
  arrangement_paste,
  arrangement_split,
  arrangement_trim_clip,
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

/** A layer's cells over song bars from..to as '1' / '0' per beat, a space between bars (4/4: 4 a bar; 6/8: 6). */
function beats(trackId: string, from: number, to: number): string {
  const cells = layerCells(doc(), catalog(), asTrackId(trackId));
  const perBar = (bar: number): number => (bar <= 4 ? 4 : 6);
  const startOf = (bar: number): number => (bar <= 4 ? (bar - 1) * 4 : 16 + (bar - 5) * 6);
  const bars: string[] = [];
  for (let b = from; b <= to; b++) {
    bars.push(Array.from({ length: perBar(b) }, (_, i) => (cells[startOf(b) + i]?.on ? '1' : '0')).join(''));
  }
  return bars.join(' ');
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
  p = await seedArrangerProject('beat-tools');
  fx = workspaceEditStore(p.db, p.projectId);
  mockOpenStore = fx.open;
  mockGate.mockResolvedValue({ ok: true, project: { id: p.projectId } } as never);
  arrangementClipboard.set(p.projectId, null, 'editor');
  arrangementId = fx.workspace.getOrCreateProjectArrangement(p.projectId);
});
afterEach(() => {
  arrangementClipboard.set(p.projectId, null, 'editor');
  p.destroy();
});

describe('the fixture', () => {
  it('Verse (4/4) is 4 beats a bar, Hook (6/8) 6: the kick plays the whole verse, the lead the whole hook', () => {
    expect(beats(p.tracks.a1, 1, 4)).toBe('1111 1111 1111 1111');
    expect(beats(p.tracks.b1, 5, 6)).toBe('111111 111111');
  });
});

describe('bar-only calls behave exactly as before', () => {
  it('copy: the same whole-bar (v1) clipboard the contract writes; delete / split leave no sub-bar detail', async () => {
    const copied = await run(arrangement_copy, { region: { track: 'kick', fromBar: 1, toBar: 2 } });
    expect(out(copied).clipboard).toEqual({ kind: 'region', label: expect.any(String), lengthBars: 2, lanes: 1 });
    expect(arrangementClipboard.get(p.projectId)).toEqual(copyRegion(doc(), catalog(), { spans: [{ trackId: asTrackId(p.tracks.a1), fromBar: 1, toBar: 2 }] }));
    expect(arrangementClipboard.get(p.projectId)).toMatchObject({ v: 1 });

    const deleted = await run(arrangement_delete_region, { track: 'kick', fromBar: 2, toBar: 2 });
    expect(deleted).toMatchObject({ success: true });
    expect(beats(p.tracks.a1, 1, 4)).toBe('1111 0000 1111 1111');
    await run(arrangement_split, { track: 'kick', bar: 4 });
    const kick = await layerView(0, p.tracks.a1);
    expect(kick.play).toBe('1011');
    expect(kick.splits).toEqual([4]);
    expect(kick.subBar).toBeUndefined();
  });

  it('duplicate of whole bars lands on the next bar line, as before', async () => {
    await run(arrangement_delete_region, { track: 'kick', fromBar: 3, toBar: 4 });
    const dup = await run(arrangement_duplicate, { region: { track: 'kick', fromBar: 1, toBar: 2 } });
    expect(dup).toMatchObject({ success: true });
    expect(out(dup).pasted).toEqual({ spans: [{ trackId: p.tracks.a1, fromBar: 3, toBar: 4 }] });
    expect(beats(p.tracks.a1, 1, 4)).toBe('1111 1111 1111 1111');
  });
});

describe('delete_region by the beat (cut)', () => {
  it('4/4: the kick loses beats 3–4 of bar 2; arrangement_get shows it; undo brings them back', async () => {
    const r = await run(arrangement_delete_region, { track: 'kick', fromBar: 2, fromBeat: 3, toBar: 2, toBeat: 4 });
    expect(r).toMatchObject({ success: true });
    expect(beats(p.tracks.a1, 1, 4)).toBe('1111 1100 1111 1111');
    const kick = await layerView(0, p.tracks.a1);
    expect(kick.play).toBe('on'); // the covering bars: every bar still sounds
    expect(kick.subBar).toEqual({ play: { '2': '1100' } });

    await fx.undo();
    expect(beats(p.tracks.a1, 1, 4)).toBe('1111 1111 1111 1111');
    expect((await layerView(0, p.tracks.a1)).subBar).toBeUndefined();
  });

  it('within an instance, across bars: beat 4 of bar 1 to beat 2 of bar 2', async () => {
    const r = await run(arrangement_delete_region, { instance: 'the verse', track: 'kick', fromBar: 1, fromBeat: 4, toBar: 2, toBeat: 2 });
    expect(r).toMatchObject({ success: true });
    expect(beats(p.tracks.a1, 1, 2)).toBe('1110 0011');
  });

  it('6/8: a beat is an eighth (1–6); the lead loses the second half of the hook\'s first bar', async () => {
    const r = await run(arrangement_delete_region, { instance: 'the hook', track: 'lead', fromBar: 1, fromBeat: 4, toBar: 1, toBeat: 6 });
    expect(r).toMatchObject({ success: true });
    expect(beats(p.tracks.b1, 5, 6)).toBe('111000 111111');
    expect((await layerView(1, p.tracks.b1)).subBar).toEqual({ play: { '1': '111000' } });

    const seven = await run(arrangement_delete_region, { instance: 'the hook', track: 'lead', fromBar: 2, fromBeat: 7 });
    expect(seven).toMatchObject({ success: false });
    expect(seven.message).toContain('from 1 to 6');
  });

  it('plain refusals: a beat outside the bar, fromBeat after toBeat in one bar', async () => {
    expect((await run(arrangement_delete_region, { track: 'kick', fromBar: 1, toBar: 1, toBeat: 5 })).message).toContain('from 1 to 4');
    expect((await run(arrangement_delete_region, { track: 'kick', fromBar: 1, toBar: 1, fromBeat: 0 })).success).toBe(false);
    expect((await run(arrangement_delete_region, { track: 'kick', fromBar: 1, toBar: 1, fromBeat: 1.5 })).success).toBe(false);
    const backwards = await run(arrangement_delete_region, { track: 'kick', fromBar: 2, fromBeat: 3, toBar: 2, toBeat: 2 });
    expect(backwards.message).toContain("can't come after");
    expect(beats(p.tracks.a1, 1, 4)).toBe('1111 1111 1111 1111');
  });
});

describe('copy / paste / duplicate by the beat', () => {
  it('a copy that starts or ends inside a bar is a beat (v2) clipboard; paste lands on the beat', async () => {
    await run(arrangement_delete_region, { track: 'kick', fromBar: 3, toBar: 3 });
    const copied = await run(arrangement_copy, { region: { track: 'kick', fromBar: 1, toBar: 1, toBeat: 2 } });
    expect(out(copied).clipboard).toEqual({ kind: 'region', label: expect.any(String), lengthBeats: 2, lanes: 1 });
    expect(arrangementClipboard.get(p.projectId)).toMatchObject({ kind: 'region', v: 2, lengthBeats: 2 });

    const pasted = await run(arrangement_paste, { at: { bar: 3, beat: 2 } });
    expect(pasted).toMatchObject({ success: true });
    expect(beats(p.tracks.a1, 3, 3)).toBe('0110');
    expect((await layerView(0, p.tracks.a1)).subBar).toMatchObject({ play: { '3': '0110' } });
  });

  it('paste at a beat of an instance bar; a whole-bar clipboard pastes on the bar line and says so', async () => {
    await run(arrangement_delete_region, { track: 'kick', fromBar: 3, toBar: 4 });
    await run(arrangement_copy, { region: { track: 'kick', fromBar: 1, toBar: 1 } });
    const r = await run(arrangement_paste, { at: { instance: 'the verse', bar: 3, beat: 3 } });
    expect(r).toMatchObject({ success: true });
    expect(beats(p.tracks.a1, 3, 4)).toBe('1111 0000');
    expect(out(r).notes).toEqual(expect.arrayContaining([expect.stringContaining('bar line')]));
    expect((await run(arrangement_paste, { at: { bar: 3, beat: 9 } })).success).toBe(false);
  });

  it('duplicate a beat region: the copy lands on the beat after it, across the bar line', async () => {
    await run(arrangement_delete_region, { track: 'kick', fromBar: 1, fromBeat: 4, toBar: 2, toBeat: 4 });
    expect(beats(p.tracks.a1, 1, 2)).toBe('1110 0000');
    const dup = await run(arrangement_duplicate, { region: { track: 'kick', fromBar: 1, toBar: 1, toBeat: 3 } });
    expect(dup).toMatchObject({ success: true });
    expect(beats(p.tracks.a1, 1, 2)).toBe('1111 1100');
    expect(out(dup).pasted).toEqual({ spans: [{ trackId: p.tracks.a1, fromBar: 1, fromBeat: 4, toBar: 2, toBeat: 2 }] });
  });

  it('a region that ends at the end of the song has nowhere to duplicate to', async () => {
    const r = await run(arrangement_duplicate, { region: { track: 'lead', fromBar: 6, fromBeat: 2, toBar: 6 } });
    expect(r).toMatchObject({ success: false, error: 'no_change' });
    expect(r.message).toContain('end of the arrangement');
  });
});

describe('split / join / clip / run by the beat', () => {
  it('split at a beat: a clip start inside the bar, no audio change; arrangement_get shows { bar, beat }', async () => {
    const before = beats(p.tracks.a1, 1, 4);
    const r = await run(arrangement_split, { track: 'kick', bar: 2, beat: 3 });
    expect(r).toMatchObject({ success: true });
    expect(beats(p.tracks.a1, 1, 4)).toBe(before);
    // clipStarts lists the starts INSIDE continuous content (a run's own first beat isn't one).
    expect(clipStarts(doc(), catalog(), asTrackId(p.tracks.a1))).toEqual([{ bar: 2, beat: 3 }]);
    expect((await layerView(0, p.tracks.a1)).subBar).toEqual({ splits: [{ bar: 2, beat: 3 }] });

    // The clip after it is 2.3 – 4.4 (10 beats): a beat clipboard.
    const copied = await run(arrangement_copy, { clip: { track: 'kick', bar: 3 } });
    expect(out(copied).clipboard).toMatchObject({ kind: 'region', lengthBeats: 10 });
    // A clip picked by a beat before the split is the first piece: 1.1 – 2.2.
    const first = await run(arrangement_copy, { clip: { track: 'kick', bar: 2, beat: 2 } });
    expect(out(first).clipboard).toMatchObject({ lengthBeats: 6 });
    // The run ignores clip boundaries: the whole verse — a beat clipboard, since the lane now has a clip start inside a bar.
    expect(out(await run(arrangement_copy, { run: { track: 'kick', bar: 2, beat: 4 } })).clipboard).toMatchObject({ lengthBeats: 16 });

    const joined = await run(arrangement_join, { track: 'kick', fromBar: 1, toBar: 4 });
    expect(joined).toMatchObject({ success: true });
    expect(clipStarts(doc(), catalog(), asTrackId(p.tracks.a1))).toEqual([]);
  });

  it('6/8: split the lead on the 4th eighth of the hook\'s first bar; bars as points ({ bar, beat })', async () => {
    const r = await run(arrangement_split, { track: 'lead', bars: [{ bar: 5, beat: 4 }, 6] });
    expect(r).toMatchObject({ success: true });
    expect(clipStarts(doc(), catalog(), asTrackId(p.tracks.b1))).toEqual([{ bar: 5, beat: 4 }, { bar: 6, beat: 1 }]);
    // Variant-local bar 1, the 4th eighth (1.5 quarter notes in).
    const lead = await layerView(1, p.tracks.b1);
    expect(lead.subBar).toEqual({ splits: [{ bar: 1, beat: 4 }] });
    expect(lead.splits).toEqual([2]);
  });

  it('refusals: a beat without its bar, a beat outside the bar', async () => {
    expect(await run(arrangement_split, { track: 'kick', beat: 2 })).toMatchObject({ success: false, error: 'missing_bar' });
    expect((await run(arrangement_split, { track: 'kick', bar: 2, beat: 5 })).success).toBe(false);
    expect((await run(arrangement_copy, { clip: { instance: 'the verse', track: 'kick', beat: 2 } })).message).toContain('give bar too');
    expect((await run(arrangement_copy, { clip: { track: 'kick', beat: 2 } })).message).toContain('Name where the clip is');
  });
});

describe('arrangement_trim_clip (the clip-edge drag, by the bar or the beat)', () => {
  it('trim the kick\'s end to beat 2 of bar 3, then extend it back to the bar line of bar 4', async () => {
    const trimmed = await run(arrangement_trim_clip, { track: 'kick', bar: 1, edge: 'end', toBar: 3, toBeat: 2 });
    expect(trimmed).toMatchObject({ success: true });
    expect(beats(p.tracks.a1, 1, 4)).toBe('1111 1111 1100 0000');
    expect(out(trimmed).span).toEqual({ trackId: p.tracks.a1, fromBar: 1, toBar: 3, toBeat: 2 });

    const extended = await run(arrangement_trim_clip, { track: 'kick', bar: 2, edge: 'end', toBar: 4 });
    expect(extended).toMatchObject({ success: true });
    expect(beats(p.tracks.a1, 1, 4)).toBe('1111 1111 1111 1111');
  });

  it('trim the start to beat 3 of bar 1 (within the verse); whole bars keep at least a bar', async () => {
    const r = await run(arrangement_trim_clip, { instance: 'the verse', track: 'kick', edge: 'start', toBar: 1, toBeat: 3 });
    expect(r).toMatchObject({ success: true });
    expect(beats(p.tracks.a1, 1, 2)).toBe('0011 1111');
    await fx.undo();
    const bars = await run(arrangement_trim_clip, { track: 'kick', bar: 1, edge: 'start', toBar: 4 });
    expect(bars).toMatchObject({ success: true });
    expect(beats(p.tracks.a1, 1, 4)).toBe('0000 0000 0000 1111');
  });

  it('6/8: trim the lead\'s end to the 2nd eighth of bar 6', async () => {
    const r = await run(arrangement_trim_clip, { track: 'lead', bar: 5, edge: 'end', toBar: 6, toBeat: 2 });
    expect(r).toMatchObject({ success: true });
    expect(beats(p.tracks.b1, 5, 6)).toBe('111111 110000');
  });

  it('refusals: no edge, no toBar, past the song, no clip there', async () => {
    expect(await run(arrangement_trim_clip, { track: 'kick', bar: 1, toBar: 2 })).toMatchObject({ success: false, error: 'missing_edge' });
    expect(await run(arrangement_trim_clip, { track: 'kick', bar: 1, edge: 'end' })).toMatchObject({ success: false, error: 'missing_bar' });
    expect((await run(arrangement_trim_clip, { track: 'kick', bar: 1, edge: 'end', toBar: 99 })).message).toContain('past the end');
    expect(await run(arrangement_trim_clip, { track: 'lead', bar: 1, edge: 'end', toBar: 2 })).toMatchObject({ success: false, error: 'nothing_to_copy' });
  });

  it('is registered with the other edit tools', () => {
    expect(arrangementEditTools.map((t) => t.name)).toContain('arrangement_trim_clip');
  });
});
