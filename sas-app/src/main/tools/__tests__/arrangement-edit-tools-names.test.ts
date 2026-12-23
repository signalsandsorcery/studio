/**
 * @jest-environment node
 *
 * The arrangement editing tools take NAMES (S-082), through the EntityResolver
 * (the real prerequisites helpers; only the project gate is faked):
 *  - insert by scene name; move / duplicate / resize / delete / loop by an
 *    instance label ("Verse (2)", or "Verse 2"), a scene ("the hook") or a position
 *    ("the second verse");
 *  - set_layer by track name — the instance's own scene first, a guest from
 *    another scene when only it matches, `scene` to pick another scene's layer
 *    of the same name;
 *  - ambiguity → a clarification envelope (never first-match-wins); a miss →
 *    not-found with what exists; ids keep working.
 */
import { orderedInstances } from '@signalsandsorcery/arranger-contract';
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
  arrangement_delete_instance,
  arrangement_duplicate_instance,
  arrangement_get,
  arrangement_insert_instance,
  arrangement_move_instance,
  arrangement_move_row,
  arrangement_resize_instance,
  arrangement_set_instance,
  arrangement_set_layer,
} from '../arrangement-edit-tools';

const mockGate = requireProjectAsync as jest.MockedFunction<typeof requireProjectAsync>;

let p: SeededArrangerProject;
let fx: WorkspaceEditStore;

type Tool = { handler: (params: Record<string, unknown>) => Promise<OperationResult> };
const run = (tool: Tool, params: Record<string, unknown> = {}): Promise<OperationResult> => tool.handler(params);
const changes = (r: OperationResult): Record<string, unknown> => (r.changes ?? {}) as Record<string, unknown>;
const timelineOf = (r: OperationResult): string[] => changes(r).timeline as string[];

beforeEach(async () => {
  jest.clearAllMocks();
  p = await seedArrangerProject('edit-names');
  fx = workspaceEditStore(p.db, p.projectId);
  mockOpenStore = fx.open;
  mockGate.mockResolvedValue({ ok: true, project: { id: p.projectId } } as never);
  fx.workspace.getOrCreateProjectArrangement(p.projectId); // #0 Verse (4 bars), #1 Hook (2 bars)
});
afterEach(() => {
  p.destroy();
});

describe('instances and scenes by name', () => {
  it('insert by scene name; move / duplicate / resize / delete by label, scene and position', async () => {
    const inserted = await run(arrangement_insert_instance, { scene: 'verse', label: 'Verse B' });
    expect(inserted.success).toBe(true);
    expect(timelineOf(inserted)).toEqual(['#0 Verse (1) (4 bars)', '#1 Hook (2 bars)', '#2 Verse B (4 bars)']);

    // "the second verse" = the second instance of the Verse scene, in timeline order.
    const moved = await run(arrangement_move_instance, { instance: 'the second verse', toIndex: 0 });
    // (a repeated scene's unlabelled instances are numbered by occurrence, S-108: the original verse now reads "Verse (2)")
    expect(timelineOf(moved)).toEqual(['#0 Verse B (4 bars)', '#1 Verse (2) (4 bars)', '#2 Hook (2 bars)']);

    const resized = await run(arrangement_resize_instance, { instance: 'the hook', lengthBars: 4 });
    expect(timelineOf(resized)[2]).toBe('#2 Hook (4 bars)');

    const copied = await run(arrangement_duplicate_instance, { instance: 'Verse 2' });
    expect(timelineOf(copied)).toHaveLength(4);

    const deleted = await run(arrangement_delete_instance, { instance: 'verse b' });
    expect(timelineOf(deleted).some((t) => t.includes('Verse B'))).toBe(false);
  });

  it('an ambiguous name asks which one (a clarification listing the sections), never first-match-wins', async () => {
    await run(arrangement_insert_instance, { scene: 'Verse', label: 'Verse B' });
    const asked = await run(arrangement_move_instance, { instance: 'verse', toIndex: 0 });
    expect(asked).toMatchObject({ success: false, error: 'Clarification required' });
    expect(asked.remediation?.category).toBe('clarification_needed');
    expect(asked.clarification?.options.map((o) => o.label)).toEqual(['#0 Verse (1)', '#2 Verse B']);
    expect(asked.clarification?.options[1].mcp).toEqual({ tool: 'arrangement_move_instance', args: { index: 2 } });
  });

  it('a missing scene / section says what exists; ids and indexes keep working', async () => {
    const noScene = await run(arrangement_insert_instance, { scene: 'Bridge' });
    expect(noScene).toMatchObject({ success: false, error: 'scene_not_found' });
    expect(noScene.remediation?.fix).toContain('Verse');
    const noSection = await run(arrangement_delete_instance, { instance: 'Outro' });
    expect(noSection).toMatchObject({ success: false, error: 'unsupported_value' });
    expect(noSection.remediation?.fix).toContain('#1 Hook');

    const byIndex = await run(arrangement_move_instance, { index: 1, toIndex: 0 });
    expect(timelineOf(byIndex)[0]).toBe('#0 Hook (2 bars)');
    const byScene = await run(arrangement_insert_instance, { sceneId: p.sceneB });
    expect(timelineOf(byScene)).toHaveLength(3);
  });
});

describe('set_layer by track name', () => {
  const layers = async (sceneId: string): Promise<Array<{ trackId: string; play: string; home: boolean }>> => {
    const got = changes(await run(arrangement_get));
    const variants = got.variants as Array<{ sceneId: string; layers: Array<{ trackId: string; play: string; home: boolean }> }>;
    return variants.find((v) => v.sceneId === sceneId)?.layers ?? [];
  };

  it("the instance's own scene first; a guest from another scene when only it matches; `scene` picks another scene's namesake", async () => {
    // A second "Lead", in the Verse (scene A) — the Hook's Lead is scene B's.
    p.db.prepare(
      `INSERT INTO tracks (id, project_id, scene_id, display_name, engine_track_id, track_index, volume, pan, muted, midi_hash, preset_state, instrument_plugin_id, created_at, updated_at)
       VALUES (?, ?, ?, 'Lead', ?, 2, 0.75, 0, 0, 'midi-lead-a', 'preset-lead-a', 'surge-xt', datetime('now'), datetime('now'))`
    ).run('trk-lead-a', p.projectId, p.sceneA, '{ENG-LEAD-A}');

    expect(await run(arrangement_set_layer, { instance: 'Verse 1', track: 'kick', play: 'off' })).toMatchObject({ success: true });
    expect(await run(arrangement_set_layer, { instance: 'Verse 1', track: 'lead', play: 'off' })).toMatchObject({ success: true });
    expect(await run(arrangement_set_layer, { instance: 'Verse 1', track: 'lead', scene: 'hook', play: 'on' })).toMatchObject({ success: true });
    expect(await run(arrangement_set_layer, { instance: 'the hook', track: 'pad', play: 'on' })).toMatchObject({ success: true });

    const verse = await layers(p.sceneA);
    expect(verse.find((l) => l.trackId === p.tracks.a1)).toMatchObject({ play: 'off' });
    expect(verse.find((l) => l.trackId === 'trk-lead-a')).toMatchObject({ play: 'off', home: true });
    expect(verse.find((l) => l.trackId === p.tracks.b1)).toMatchObject({ play: 'on', home: false }); // the Hook's Lead, as a guest
    const hook = await layers(p.sceneB);
    expect(hook.find((l) => l.trackId === p.tracks.a2)).toMatchObject({ play: 'on', home: false }); // Pad from the Verse, as a guest
  });

  it('two same-named layers in the pool ask which one; a missing layer lists the layers; ids keep working', async () => {
    p.db.prepare(
      `INSERT INTO tracks (id, project_id, scene_id, display_name, engine_track_id, track_index, volume, pan, muted, midi_hash, preset_state, instrument_plugin_id, created_at, updated_at)
       VALUES (?, ?, ?, 'Kick', ?, 3, 0.75, 0, 0, 'midi-kick-2', 'preset-kick-2', 'surge-xt', datetime('now'), datetime('now'))`
    ).run('trk-kick-2', p.projectId, p.sceneA, '{ENG-KICK-2}');
    const asked = await run(arrangement_set_layer, { index: 0, track: 'kick', play: 'off' });
    expect(asked).toMatchObject({ success: false, error: 'Clarification required' });
    expect(asked.clarification?.options.map((o) => o.label)).toEqual(['Kick (Verse)', 'Kick (Verse)']);

    const missing = await run(arrangement_set_layer, { index: 0, track: 'cowbell', play: 'on' });
    expect(missing).toMatchObject({ success: false, error: 'track_not_found' });
    expect(missing.remediation?.fix).toContain('Pad (Verse)');

    expect(await run(arrangement_set_layer, { index: 0, trackId: p.tracks.a2, play: 'off' })).toMatchObject({ success: true });
    expect(await run(arrangement_set_layer, { index: 0, play: 'off' })).toMatchObject({ success: false, error: 'missing_track' });
  });
});

describe('what the editor\'s section, layer and row menus do', () => {
  const doc = () => fx.workspace.load(p.projectId, fx.workspace.getOrCreateProjectArrangement(p.projectId))!;
  const instance = (index: number) => orderedInstances(doc())[index]!;

  it('a section takes a name and gives it back', async () => {
    expect(timelineOf(await run(arrangement_set_instance, { index: 0, label: ' Opening ' }))[0]).toBe('#0 Opening (4 bars)');
    expect(timelineOf(await run(arrangement_set_instance, { instance: 'Opening', label: '' }))[0]).toBe('#0 Verse (4 bars)');
    expect(await run(arrangement_set_instance, { index: 0 })).toMatchObject({ success: false, message: 'Nothing to change: give label, unlink or saveAs.' });
  });

  it('a linked copy made unique is no longer changed with the other one', async () => {
    await run(arrangement_duplicate_instance, { index: 0, linked: true });
    expect(instance(0).variantId).toBe(instance(1).variantId);
    expect((await run(arrangement_set_instance, { index: 1, unlink: true })).success).toBe(true);
    expect(instance(0).variantId).not.toBe(instance(1).variantId);
    expect(timelineOf(await run(arrangement_resize_instance, { index: 1, lengthBars: 8 })).slice(0, 2)).toEqual(['#0 Verse (1) (4 bars)', '#1 Verse (2) (8 bars)']);
    expect(await run(arrangement_set_instance, { index: 1, unlink: true })).toMatchObject({ success: false, message: expect.stringContaining('no linked copy') });
  });

  it('a section kept in the library outlives its last place in the song', async () => {
    const { variantId } = instance(0);
    expect((await run(arrangement_set_instance, { index: 0, saveAs: 'Sparse' })).success).toBe(true);
    await run(arrangement_delete_instance, { index: 0 });
    expect(doc().variants[variantId]).toBeDefined();
    expect((await run(arrangement_insert_instance, { variantId, index: 0 })).success).toBe(true);
    expect(instance(0).variantId).toBe(variantId);
  });

  it('a layer takes a loop start, and reset puts it back as the scene has it', async () => {
    const layers = () => doc().variants[instance(0).variantId]!.layers;
    const id = String(fx.workspace.catalog(p.projectId).tracks[0]!.id);
    await run(arrangement_set_layer, { index: 0, trackId: id, phase: 'entry', gainDb: -6 });
    expect(layers()[id as never]).toMatchObject({ phase: 'run', gainDb: -6 });
    expect(await run(arrangement_set_layer, { index: 0, trackId: id, phase: 'late' })).toMatchObject({ success: false, error: 'invalid_phase' });
    await run(arrangement_set_layer, { index: 0, trackId: id, reset: true });
    expect(layers()[id as never]).toBeUndefined();
  });

  it('a row and a scene\'s group of rows move, and stay when they are there already', async () => {
    expect((await run(arrangement_move_row, { scene: 'Hook', toIndex: 0 })).success).toBe(true);
    expect(doc().layout?.sceneOrder).toHaveLength(2);
    expect(await run(arrangement_move_row, { scene: 'Hook', toIndex: 0 })).toMatchObject({ success: false, message: 'Hook stands there already.' });
    expect(await run(arrangement_move_row, { scene: 'Hook', toIndex: -1 })).toMatchObject({ success: false });
  });
});
