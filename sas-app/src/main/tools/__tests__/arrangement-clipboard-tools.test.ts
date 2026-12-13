/**
 * @jest-environment node
 *
 * Copy / paste for agents (S-097, D-048): arrangement_copy / arrangement_paste
 * / arrangement_delete_region / arrangement_duplicate over the real fixture
 * DB and runtime, the real prerequisites helpers (names through the
 * EntityResolver) and the SAME session clipboard the editor uses:
 *  - "copy the kick in the first verse to the second verse" round-trips
 *    through the workspace: the pasted bars play what was copied, phase
 *    included; one undoable step each;
 *  - a run ("the kick in Verse 1"), sections (linked or not), duplicates;
 *  - the clipboard spans the project's arrangements, never another project;
 *  - errors are plain: an empty clipboard, no target, an ambiguous name
 *    (a clarification), an unknown layer;
 *  - copying writes nothing; editing writes only arrangement rows (D-045).
 */
import type Database from 'better-sqlite3';
import { layerBars, lowerLiteral, timelineSlots, asTrackId, type ArrangementDoc } from '@signalsandsorcery/arranger-contract';

import type { OperationResult } from '../../../shared/types/tool-registry.types';

jest.mock('../lib/prerequisites', () => ({ ...jest.requireActual('../lib/prerequisites'), requireProjectAsync: jest.fn() }));

let mockOpenStore: ((action: string) => Promise<unknown>) | null = null;
jest.mock('../lib/core-shared-route', () => ({ ...jest.requireActual('../lib/core-shared-route'), isCoreSharedRoute: (): boolean => true }));
jest.mock('../../services/core-arrangement-store', () => ({
  ...jest.requireActual('../../services/core-arrangement-store'),
  openCoreArrangementStore: (action: string): Promise<unknown> => (mockOpenStore as (a: string) => Promise<unknown>)(action),
}));

import { requireProjectAsync } from '../lib/prerequisites';
import { arrangementClipboard, type ArrangementClipboardChange } from '../../services/arranger/arrangement-clipboard';
import { workspaceEditStore, type WorkspaceEditStore } from './helpers/workspace-edit-store';
import { seedArrangerProject, type SeededArrangerProject } from '../../services/arranger/__tests__/arranger-stem-fixtures';
import {
  arrangement_copy,
  arrangement_delete_region,
  arrangement_duplicate,
  arrangement_get,
  arrangement_insert_instance,
  arrangement_paste,
} from '../arrangement-edit-tools';

const mockGate = requireProjectAsync as jest.MockedFunction<typeof requireProjectAsync>;

let p: SeededArrangerProject;
let fx: WorkspaceEditStore;
let arrangementId: string;
let changes: ArrangementClipboardChange[];
let off: () => void;

type Tool = { handler: (params: Record<string, unknown>) => Promise<OperationResult> };
const run = (tool: Tool, params: Record<string, unknown> = {}): Promise<OperationResult> => tool.handler(params);
const out = (r: OperationResult): Record<string, unknown> => (r.changes ?? {}) as Record<string, unknown>;

const doc = (id = arrangementId): ArrangementDoc => fx.workspace.load(p.projectId, id) as ArrangementDoc;
/** What a layer plays at song bars from..to: 'off' or its phase (quarter notes). */
function plays(trackId: string, from: number, to: number, id = arrangementId): Array<number | 'off'> {
  const bars = layerBars(doc(id), fx.workspace.catalog(p.projectId), asTrackId(trackId));
  const outp: Array<number | 'off'> = [];
  for (let b = from; b <= to; b++) outp.push(bars[b - 1]?.on ? (bars[b - 1].phaseBeats ?? 0) : 'off');
  return outp;
}
function snapshotAll(db: Database.Database): Map<string, string> {
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string }>).map((r) => r.name);
  return new Map(tables.map((t) => [t, JSON.stringify(db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all())]));
}

beforeEach(async () => {
  jest.clearAllMocks();
  p = await seedArrangerProject('clip-tools');
  fx = workspaceEditStore(p.db, p.projectId);
  mockOpenStore = fx.open;
  mockGate.mockResolvedValue({ ok: true, project: { id: p.projectId } } as never);
  arrangementClipboard.set(p.projectId, null, 'editor');
  changes = [];
  off = arrangementClipboard.onChange((c) => changes.push(c));
  arrangementId = fx.workspace.getOrCreateProjectArrangement(p.projectId);
  // Verse 1 (bars 1–4), Hook 1 (5–6, 6/8), Verse 2 (7–10).
  expect((await run(arrangement_insert_instance, { scene: 'Verse' })).success).toBe(true);
});
afterEach(() => {
  off();
  arrangementClipboard.set(p.projectId, null, 'editor');
  p.destroy();
});

describe('arrangement_copy / paste / delete_region / duplicate (S-097)', () => {
  it('"copy the kick in the first verse to the second verse" round-trips through the workspace, phase included; undo restores', async () => {
    expect(timelineSlots(doc(), fx.workspace.catalog(p.projectId)).map((s) => [s.label, s.startBar])).toEqual([
      // S-108 labels: a repeated scene is numbered "(n)", a single one is its bare name.
      ['Verse (1)', 1],
      ['Hook', 5],
      ['Verse (2)', 7],
    ]);
    const cleared = await run(arrangement_delete_region, { instance: 'the second verse', track: 'kick' });
    expect(cleared).toMatchObject({ success: true });
    expect(cleared.events?.map((e) => e.type)).toEqual(['arrangement:edited']);
    expect(plays(p.tracks.a1, 7, 10)).toEqual(['off', 'off', 'off', 'off']);

    const ops = (p.db.prepare(`SELECT COUNT(*) AS n FROM arrangement_ops`).get() as { n: number }).n;
    const copied = await run(arrangement_copy, { region: { instance: 'the first verse', track: 'kick', fromBar: 1, toBar: 2 } });
    expect(copied).toMatchObject({ success: true });
    expect(out(copied).clipboard).toMatchObject({ kind: 'region', lengthBars: 2, lanes: 1 });
    expect(copied.events).toEqual([expect.objectContaining({ type: 'arrangement:clipboard', payload: expect.objectContaining({ kind: 'region' }) })]);
    expect(arrangementClipboard.get(p.projectId)).toMatchObject({ kind: 'region', lengthBars: 2 });
    expect(changes.at(-1)).toMatchObject({ projectId: p.projectId, source: 'agent' });
    expect((p.db.prepare(`SELECT COUNT(*) AS n FROM arrangement_ops`).get() as { n: number }).n).toBe(ops); // a copy edits nothing

    const pasted = await run(arrangement_paste, { at: { instance: 'the second verse', bar: 3 } });
    expect(pasted).toMatchObject({ success: true });
    expect(out(pasted).label).toMatch(/^Paste/);
    // The second verse's bars 3–4 play what the first verse's bars 1–2 played — the same phases.
    expect(plays(p.tracks.a1, 9, 10)).toEqual(plays(p.tracks.a1, 1, 2));
    expect(plays(p.tracks.a1, 7, 8)).toEqual(['off', 'off']);
    // …and what renders: the lowered lane (the planner's / export's input) starts on the copied loop bar.
    // (Before migration 091 the store dropped phaseOffsetBeats, and it lowered to phase 8.)
    const lowered = lowerLiteral(doc(), fx.workspace.catalog(p.projectId));
    const kick = lowered.blocks[2].lanes.filter((l) => lowered.stems[l.stem_ref]?.trackId === p.tracks.a1);
    expect(kick).toEqual([expect.objectContaining({ enter_bar: 3, source_offset_beats: 0 })]);

    expect((await fx.undo()).success).toBe(true);
    expect(plays(p.tracks.a1, 9, 10)).toEqual(['off', 'off']);
  });

  it('S-098 (contract 0.5.0): a paste inside a section where the layer plays replaces those bars; a repeat says so', async () => {
    expect(plays(p.tracks.a1, 1, 4)).toEqual([0, 4, 8, 12]);
    await run(arrangement_copy, { region: { instance: 'Verse 1', track: 'kick', fromBar: 1, toBar: 2 } });
    const pasted = await run(arrangement_paste, { at: { instance: 'Verse 1', bar: 3 } });
    expect(pasted).toMatchObject({ success: true });
    expect(plays(p.tracks.a1, 1, 4)).toEqual([0, 4, 0, 4]); // bars 3–4 now play loop bars 1–2
    // What renders: the verse's kick splits at bar 3 into two lanes, the second restarting the loop.
    const lowered = lowerLiteral(doc(), fx.workspace.catalog(p.projectId));
    const kick = lowered.blocks[0].lanes.filter((l) => lowered.stems[l.stem_ref]?.trackId === p.tracks.a1);
    expect(kick.map((l) => [l.enter_bar, l.exit_bar ?? null, l.source_offset_beats])).toEqual([
      [1, 3, 0],
      [3, null, 0],
    ]);
    // The same paste again changes nothing: the contract's note is the tool's answer.
    const again = await run(arrangement_paste, { at: { instance: 'Verse 1', bar: 3 } });
    expect(again).toMatchObject({ success: false, error: 'no_change' });
    expect(again.message).toContain('already plays exactly that');
  });

  it('a run copies the whole continuous stretch a layer plays ("the kick in Verse 1": 4 bars)', async () => {
    const copied = await run(arrangement_copy, { run: { track: 'kick', instance: 'Verse 1' } });
    expect(out(copied).clipboard).toMatchObject({ kind: 'region', lengthBars: 4 });
    const bad = await run(arrangement_copy, { run: { track: 'kick', bar: 5 } }); // the Hook: no kick there
    expect(bad).toMatchObject({ success: false, error: 'nothing_to_copy' });
  });

  it('sections: copy, paste linked after an instance; duplicate sections and a region', async () => {
    expect((await run(arrangement_copy, { sections: ['Verse 1'] })).success).toBe(true);
    const pasted = await run(arrangement_paste, { afterSection: 'Hook 1', linked: true });
    expect(pasted).toMatchObject({ success: true });
    const got = out(await run(arrangement_get));
    const instances = got.instances as Array<{ label: string; linkedWith: string[]; variantId: string }>;
    expect(instances).toHaveLength(4);
    expect(instances[2].variantId).toBe(instances[0].variantId); // linked: plays Verse 1's variant
    expect(instances[0].linkedWith).toHaveLength(1);

    const dup = await run(arrangement_duplicate, { sections: ['Hook 1'] });
    expect(dup).toMatchObject({ success: true });
    expect(out(dup).label).toMatch(/^Duplicate/);
    const after = out(await run(arrangement_get)).instances as Array<{ sceneName: string; variantId: string }>;
    expect(after.map((i) => i.sceneName)).toEqual(['Verse', 'Hook', 'Hook', 'Verse', 'Verse']);
    expect(after[2].variantId).not.toBe(after[1].variantId); // an independent copy

    // A region lands right after itself: clear the last two bars of the final verse, duplicate its first two into them.
    const last = (out(await run(arrangement_get)).instances as unknown[]).length - 1;
    expect((await run(arrangement_delete_region, { index: last, track: 'kick', fromBar: 3, toBar: 4 })).success).toBe(true);
    const end = timelineSlots(doc(), fx.workspace.catalog(p.projectId)).at(-1)!;
    expect(plays(p.tracks.a1, end.startBar + 2, end.startBar + 3)).toEqual(['off', 'off']);
    const region = await run(arrangement_duplicate, { region: { index: last, track: 'kick', fromBar: 1, toBar: 2 } });
    expect(region).toMatchObject({ success: true });
    expect(plays(p.tracks.a1, end.startBar + 2, end.startBar + 3).every((b) => b !== 'off')).toBe(true);
    // Again: those bars already play exactly that — a no-op is said plainly (the contract's note when it
    // gives one, else the tool's own), never a silent success.
    const same = await run(arrangement_duplicate, { region: { index: last, track: 'kick', fromBar: 1, toBar: 2 } });
    expect(same).toMatchObject({ success: false, error: 'no_change' });
    expect(same.message).toMatch(/^Nothing duplicated: \S/);
    expect(arrangementClipboard.get(p.projectId)).toMatchObject({ kind: 'sections' }); // duplicate leaves the clipboard alone
  });

  it('the clipboard belongs to the project (S-105: one arrangement): it outlives edits and undo; another project reads it empty', async () => {
    await run(arrangement_copy, { region: { instance: 'Verse 1', track: 'kick' } });
    expect((await run(arrangement_delete_region, { instance: 'Verse 1', track: 'kick' })).success).toBe(true);
    expect((await fx.undo()).success).toBe(true);
    const pasted = await run(arrangement_paste, { at: { instance: 'Hook 1' } });
    expect(pasted).toMatchObject({ success: true });
    expect(plays(p.tracks.a1, 5, 6)).not.toEqual(['off', 'off']);
    expect(arrangementClipboard.get(p.otherProjectId)).toBeNull();
  });

  it('plain errors: empty clipboard, no target, ambiguous and unknown names, a section target for a region', async () => {
    expect(await run(arrangement_paste, { at: { instance: 'Verse 2' } })).toMatchObject({ success: false, error: 'clipboard_empty' });
    await run(arrangement_copy, { region: { instance: 'Verse 1', track: 'kick' } });
    expect(await run(arrangement_paste, {})).toMatchObject({ success: false, error: 'missing_at' });
    const ambiguous = await run(arrangement_copy, { region: { instance: 'the verse', track: 'kick' } });
    expect(ambiguous).toMatchObject({ success: false });
    expect(ambiguous.remediation?.category).toBe('clarification_needed');
    const unknown = await run(arrangement_delete_region, { instance: 'Verse 1', track: 'tuba' });
    expect(unknown).toMatchObject({ success: false });
    expect(unknown.remediation?.category).toBe('track_not_found');
    const out1 = await run(arrangement_delete_region, { instance: 'Verse 1', track: 'kick', fromBar: 3, toBar: 9 });
    expect(out1.message).toMatch(/1 ≤ fromBar ≤ toBar ≤ 4/);
    expect(await run(arrangement_copy, {})).toMatchObject({ success: false, error: 'missing_selection' });
  });

  it('D-045: copying writes nothing; pasting / deleting write only arrangement rows', async () => {
    const before = snapshotAll(p.db);
    await run(arrangement_copy, { region: { instance: 'Verse 1', tracks: ['kick', 'pad'] } });
    expect([...snapshotAll(p.db)].filter(([t, v]) => before.get(t) !== v)).toEqual([]);
    await run(arrangement_paste, { at: { instance: 'Verse 2' } });
    await run(arrangement_delete_region, { tracks: ['kick'], fromBar: 1, toBar: 2 });
    const changed = [...snapshotAll(p.db)].filter(([t, v]) => before.get(t) !== v).map(([t]) => t);
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.every((t) => t.startsWith('arrangement'))).toBe(true);
  });
});
