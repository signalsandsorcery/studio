/**
 * @jest-environment node
 *
 * The arrangement EDITING tools (S-061) over the real fixture DB and runtime:
 * the project's ONE arrangement (S-105) / get, instance
 * insert / move / duplicate / delete / resize, set_layer, undo / redo — every
 * edit through the workspace (op log + undo labels), `dropped` surfaced, and
 * (S-591C: the legacy runtime's replan / seek / loop cases are gone with it; the store is the fixture workspace.)
 */
import type { OperationResult } from '../../../shared/types/tool-registry.types';

jest.mock('../lib/prerequisites', () => ({ requireProjectAsync: jest.fn() }));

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
  arrangement_delete_instance,
  arrangement_duplicate_instance,
  arrangement_get,
  arrangement_insert_instance,
  arrangement_move_instance,
  arrangement_resize_instance,
  arrangement_set_layer,
} from '../arrangement-edit-tools';

const mockGate = requireProjectAsync as jest.MockedFunction<typeof requireProjectAsync>;

let p: SeededArrangerProject;
let fx: WorkspaceEditStore;

beforeEach(async () => {
  jest.clearAllMocks();
  p = await seedArrangerProject('edit-tools');
  fx = workspaceEditStore(p.db, p.projectId);
  mockOpenStore = fx.open;
  mockGate.mockResolvedValue({ ok: true, project: { id: p.projectId } } as never);
});
afterEach(() => {
  p.destroy();
});

type Tool = { handler: (params: Record<string, unknown>) => Promise<OperationResult> };
const run = (tool: Tool, params: Record<string, unknown> = {}): Promise<OperationResult> => tool.handler(params);
const changes = (r: OperationResult): Record<string, unknown> => (r.changes ?? {}) as Record<string, unknown>;
const timelineOf = (r: OperationResult): string[] => changes(r).timeline as string[];

describe('one arrangement per project (S-105, D-051)', () => {
  it('none yet → arrangement_start; the tools act on the most recently updated one and ignore an arrangementId', async () => {
    const none = await run(arrangement_get);
    expect(none).toMatchObject({ success: false, error: 'no_arrangement' });
    expect(none.remediation?.mcp?.tool).toBe('arrangement_start');

    const legacy = fx.workspace.createArrangement(p.projectId, { name: 'Legacy', seed: true }).arrangementId;
    const theOne = fx.workspace.createArrangement(p.projectId, { name: 'Song', seed: true }).arrangementId;
    p.db.prepare(`UPDATE arrangements SET updated_at = '2020-01-01 00:00:00' WHERE id = ? AND project_id = ?`).run(legacy, p.projectId);
    p.db.prepare(`UPDATE arrangements SET updated_at = '2030-01-01 00:00:00' WHERE id = ? AND project_id = ?`).run(theOne, p.projectId);

    expect(changes(await run(arrangement_get)).arrangementId).toBe(theOne);
    const r = await run(arrangement_insert_instance, { sceneId: p.sceneB, index: 0, arrangementId: legacy });
    expect(changes(r).arrangementId).toBe(theOne);
    expect(r.events?.map((e) => e.type)).toEqual(['arrangement:edited']);
    expect(Object.keys(fx.workspace.load(p.projectId, legacy)?.instances ?? {})).toHaveLength(2); // the legacy one is untouched
  });
});

describe('instances', () => {
  beforeEach(() => {
    fx.workspace.getOrCreateProjectArrangement(p.projectId);
  });

  it('insert / move / duplicate (linked) / resize (linked copies reported) / delete, with undo labels', async () => {
    const inserted = await run(arrangement_insert_instance, { sceneId: p.sceneB, index: 0, lengthBars: 4, label: 'Intro' });
    expect(timelineOf(inserted)).toEqual(['#0 Intro (4 bars)', '#1 Verse (4 bars)', '#2 Hook (2) (2 bars)']);
    expect(changes(inserted).created).toMatchObject({ instanceId: expect.any(String), variantId: expect.any(String) });

    const moved = await run(arrangement_move_instance, { index: 0, toIndex: 2 });
    expect(timelineOf(moved)).toEqual(['#0 Verse (4 bars)', '#1 Hook (1) (2 bars)', '#2 Intro (4 bars)']);

    const linked = await run(arrangement_duplicate_instance, { index: 0, linked: true });
    expect(timelineOf(linked).slice(0, 2)).toEqual(['#0 Verse (1) (4 bars, linked ×2)', '#1 Verse (2) (4 bars, linked ×2)']);

    const resized = await run(arrangement_resize_instance, { index: 0, lengthBars: 8 });
    expect(changes(resized).alsoAffects).toHaveLength(1);
    expect(timelineOf(resized).slice(0, 2)).toEqual(['#0 Verse (1) (8 bars, linked ×2)', '#1 Verse (2) (8 bars, linked ×2)']);

    const own = await run(arrangement_resize_instance, { index: 1, lengthBars: 2, unlink: true });
    expect(timelineOf(own).slice(0, 2)).toEqual(['#0 Verse (1) (8 bars)', '#1 Verse (2) (2 bars)']);

    const removed = await run(arrangement_delete_instance, { index: 3 });
    expect(timelineOf(removed)).toHaveLength(3);

    // S-591C: the edit is one undoable step labelled "Delete Intro" (the store's own undo; a core project's
    // arrangement_undo is core-arrangement-handlers.ts).
    expect(fx.workspace.undoState(p.projectId, fx.workspace.projectArrangementId(p.projectId) as string).undoLabel).toBe('Delete Intro');
    expect((await fx.undo()).success).toBe(true);
    expect(changes(await run(arrangement_get)).instances as unknown[]).toHaveLength(4);
    expect((await fx.redo()).success).toBe(true);
  });

  it('bad refs list the valid choices; out-of-range values explain the range', async () => {
    const miss = await run(arrangement_move_instance, { instanceId: 'nope', toIndex: 0 });
    expect(miss).toMatchObject({ success: false, error: 'unknown_instance' });
    expect(miss.remediation?.fix).toContain('#0 Verse');
    expect(await run(arrangement_insert_instance, { sceneId: 'bridge' })).toMatchObject({ success: false, error: 'unknown_scene' });
    expect(await run(arrangement_resize_instance, { index: 0, lengthBars: 0 })).toMatchObject({ success: false, error: 'invalid' });
    // S-105: the seed step ("Start arrangement") is never undone — the project keeps its arrangement.
    expect(await fx.undo()).toMatchObject({ success: false });
    expect(fx.workspace.projectArrangementId(p.projectId)).not.toBeNull();
  });
});

describe('layers', () => {
  beforeEach(() => {
    fx.workspace.getOrCreateProjectArrangement(p.projectId);
  });

  it('set_layer: enter at a bar, mute, fade + gain, a guest layer; arrangement_get shows the effective states', async () => {
    expect(await run(arrangement_set_layer, { index: 0, trackId: p.tracks.a2, fromBar: 3 })).toMatchObject({ success: true });
    expect(await run(arrangement_set_layer, { index: 0, trackId: p.tracks.a1, play: 'off' })).toMatchObject({ success: true });
    expect(await run(arrangement_set_layer, { index: 0, trackId: p.tracks.loop, fadeInBeats: 4, gainDb: -3 })).toMatchObject({ success: true });
    expect(await run(arrangement_set_layer, { index: 0, trackId: p.tracks.b1, play: 'on' })).toMatchObject({ success: true });

    const got = changes(await run(arrangement_get));
    const verse = (got.variants as Array<{ sceneId: string; layers: Array<{ trackId: string; play: string; home: boolean; fadeInBeats?: number; gainDb?: number }> }>).find(
      (v) => v.sceneId === p.sceneA
    );
    const layer = (id: string): Record<string, unknown> | undefined => verse?.layers.find((l) => l.trackId === id);
    expect(layer(p.tracks.a2)).toMatchObject({ play: '0011', home: true });
    expect(layer(p.tracks.a1)).toMatchObject({ play: 'off' });
    expect(layer(p.tracks.loop)).toMatchObject({ play: 'on', fadeInBeats: 4, gainDb: -3 });
    expect(layer(p.tracks.b1)).toMatchObject({ play: 'on', home: false });
    expect(got.undo).toMatchObject({ canUndo: true, undoLabel: 'Edit Lead' });
  });

  it('rejects an invalid play value and an unknown track (listing the layers)', async () => {
    expect(await run(arrangement_set_layer, { index: 0, trackId: p.tracks.a1, play: 'loud' })).toMatchObject({ success: false, error: 'invalid_play' });
    const miss = await run(arrangement_set_layer, { index: 0, trackId: 'nope', play: 'on' });
    expect(miss).toMatchObject({ success: false, error: 'unknown_track' });
    expect(miss.remediation?.category).toBe('track_not_found');
    expect(miss.remediation?.fix).toContain('Kick');
  });
});
