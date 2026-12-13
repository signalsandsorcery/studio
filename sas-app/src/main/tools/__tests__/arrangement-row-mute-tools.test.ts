/**
 * S-167: the agent's row mute / solo — arrangement_set_track_mute / arrangement_set_track_solo
 * (the arranger's own M / S: contract 0.8.0 set_track_mute / set_track_solo, labelled, undoable),
 * rows by id or by name through the catalog-layer resolver, and arrangement_get reporting the rows'
 * own states and which rows you don't hear. Harness: arrangement-edit-tools-names.test.ts.
 */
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
import { arrangement_get, arrangement_set_track_mute, arrangement_set_track_solo } from '../arrangement-edit-tools';

const mockGate = requireProjectAsync as jest.MockedFunction<typeof requireProjectAsync>;

let p: SeededArrangerProject;
let fx: WorkspaceEditStore;
let arrangementId: string;

type Tool = { handler: (params: Record<string, unknown>) => Promise<OperationResult> };
const run = (tool: Tool, params: Record<string, unknown> = {}): Promise<OperationResult> => tool.handler(params);
const changes = (r: OperationResult): Record<string, unknown> => (r.changes ?? {}) as Record<string, unknown>;

beforeEach(async () => {
  jest.clearAllMocks();
  p = await seedArrangerProject('edit-rows');
  fx = workspaceEditStore(p.db, p.projectId);
  mockOpenStore = fx.open;
  mockGate.mockResolvedValue({ ok: true, project: { id: p.projectId } } as never);
  arrangementId = fx.workspace.getOrCreateProjectArrangement(p.projectId); // #0 Verse (4 bars), #1 Hook (2 bars)
});
afterEach(() => {
  p.destroy();
});

const doc = () => fx.workspace.load(p.projectId, arrangementId);

describe('S-167: row mute / solo tools', () => {
  it('mute by name: the op lands labelled, arrangement_get says so, undo takes it back', async () => {
    const muted = await run(arrangement_set_track_mute, { track: 'kick', muted: true });
    expect(muted).toMatchObject({ success: true, message: expect.stringContaining('Mute Kick') });
    expect(changes(muted)).toMatchObject({ trackId: p.tracks.a1, muted: true });
    expect(doc()?.trackStates).toEqual({ [p.tracks.a1]: { muted: true } });

    const got = changes(await run(arrangement_get));
    expect(got.rowStates).toEqual([{ trackId: p.tracks.a1, name: 'Kick', muted: true, soloed: false }]);
    expect(got.silentRows).toEqual([{ trackId: p.tracks.a1, name: 'Kick', reasons: ['row-muted'] }]);

    expect(await fx.undo()).toMatchObject({ success: true });
    expect(doc()?.trackStates ?? {}).toEqual({});
  });

  it('solo by id; alone=true unsolos the others in one undoable step; silentRows follow the solo', async () => {
    expect(await run(arrangement_set_track_solo, { trackId: p.tracks.a2, soloed: true })).toMatchObject({ success: true });
    const alone = await run(arrangement_set_track_solo, { track: 'lead', soloed: true, alone: true });
    expect(alone).toMatchObject({ success: true, message: expect.stringContaining('Solo Lead alone') });
    expect(doc()?.trackStates).toEqual({ [p.tracks.b1]: { soloed: true } });
    const silent = (changes(await run(arrangement_get)).silentRows as Array<{ trackId: string }>).map((r) => r.trackId);
    expect(silent).toContain(p.tracks.a1);
    expect(silent).not.toContain(p.tracks.b1);

    await fx.undo(); // one step: Pad's solo is back, Lead's gone
    expect(doc()?.trackStates).toEqual({ [p.tracks.a2]: { soloed: true } });
  });

  it('refusals: no row named, an unknown id, a missing row name, a non-boolean', async () => {
    expect(await run(arrangement_set_track_mute, { muted: true })).toMatchObject({ success: false, error: 'missing_track' });
    expect(await run(arrangement_set_track_mute, { trackId: 'nope', muted: true })).toMatchObject({ success: false, error: 'unknown_track' });
    const missing = await run(arrangement_set_track_mute, { track: 'cowbell', muted: true });
    expect(missing).toMatchObject({ success: false, error: 'track_not_found' });
    expect(await run(arrangement_set_track_solo, { track: 'kick', soloed: 'yes' })).toMatchObject({ success: false, error: 'invalid_soloed' });
  });

  it('a row already in the asked state: said so, nothing applied (no do-nothing undo step)', async () => {
    const same = await run(arrangement_set_track_mute, { track: 'kick', muted: false });
    expect(same).toMatchObject({ success: true, message: 'Kick is already unmuted.', changes: { trackId: p.tracks.a1, muted: false, unchanged: true } });
    expect(fx.workspace.undoState(p.projectId, arrangementId).canUndo).toBe(false);
    await run(arrangement_set_track_solo, { track: 'pad', soloed: true });
    expect(await run(arrangement_set_track_solo, { track: 'pad', soloed: true })).toMatchObject({ success: true, message: 'Pad is already soloed.' });
    // alone=true on an already-soloed row still clears the others
    await run(arrangement_set_track_solo, { track: 'lead', soloed: true });
    expect(await run(arrangement_set_track_solo, { track: 'pad', soloed: true, alone: true })).toMatchObject({ success: true });
    expect(doc()?.trackStates).toEqual({ [p.tracks.a2]: { soloed: true } });
  });

  it('two same-named rows ask which one; scene narrows it', async () => {
    p.db.prepare(
      `INSERT INTO tracks (id, project_id, scene_id, display_name, engine_track_id, track_index, volume, pan, muted, midi_hash, preset_state, instrument_plugin_id, created_at, updated_at)
       VALUES (?, ?, ?, 'Kick', ?, 3, 0.75, 0, 0, 'midi-kick-b', 'preset-kick-b', 'surge-xt', datetime('now'), datetime('now'))`
    ).run('trk-kick-b', p.projectId, p.sceneB, '{ENG-KICK-B}');
    expect(await run(arrangement_set_track_mute, { track: 'kick', muted: true })).toMatchObject({ success: false, error: 'Clarification required' });
    expect(await run(arrangement_set_track_mute, { track: 'kick', scene: 'hook', muted: true })).toMatchObject({ success: true, changes: expect.objectContaining({ trackId: 'trk-kick-b' }) });
  });
});
