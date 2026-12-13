/**
 * S-181 (D-076): arrangement_restore_track — "Restore <name>": every lane of one row back to its
 * default (the contract's restoreTrackOps: one batch, one undo step); mute / solo untouched; a row
 * already at its default changes nothing (no do-nothing undo step). Harness: the S-167 row tools test.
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
import { arrangement_get, arrangement_restore_track, arrangement_set_layer, arrangement_set_track_mute } from '../arrangement-edit-tools';

const mockGate = requireProjectAsync as jest.MockedFunction<typeof requireProjectAsync>;

let p: SeededArrangerProject;
let fx: WorkspaceEditStore;
let arrangementId: string;

type Tool = { handler: (params: Record<string, unknown>) => Promise<OperationResult> };
const run = (tool: Tool, params: Record<string, unknown> = {}): Promise<OperationResult> => tool.handler(params);
const changes = (r: OperationResult): Record<string, unknown> => (r.changes ?? {}) as Record<string, unknown>;

beforeEach(async () => {
  jest.clearAllMocks();
  p = await seedArrangerProject('restore-row');
  fx = workspaceEditStore(p.db, p.projectId);
  mockOpenStore = fx.open;
  mockGate.mockResolvedValue({ ok: true, project: { id: p.projectId } } as never);
  arrangementId = fx.workspace.getOrCreateProjectArrangement(p.projectId); // #0 Verse (4 bars), #1 Hook (2 bars)
});
afterEach(() => {
  p.destroy();
});

const layerOf = async (sceneId: string, trackId: string): Promise<Record<string, unknown> | undefined> => {
  const got = changes(await run(arrangement_get));
  const variants = got.variants as Array<{ sceneId: string; layers: Array<Record<string, unknown> & { trackId: string }> }>;
  return variants.find((v) => v.sceneId === sceneId)?.layers.find((l) => l.trackId === trackId);
};

describe('S-181: arrangement_restore_track', () => {
  it('edits on a row (play off, gain) → one "Restore Kick" step back to the default; undo brings them back', async () => {
    expect(await run(arrangement_set_layer, { index: 0, track: 'kick', play: 'off' })).toMatchObject({ success: true });
    expect(await run(arrangement_set_layer, { index: 0, track: 'kick', gainDb: -6 })).toMatchObject({ success: true });
    expect(await run(arrangement_set_track_mute, { track: 'kick', muted: true })).toMatchObject({ success: true });
    expect(await layerOf(p.sceneA, p.tracks.a1)).toMatchObject({ play: 'off' });

    const restored = await run(arrangement_restore_track, { track: 'kick' });
    expect(restored).toMatchObject({ success: true, message: expect.stringContaining('Restore Kick'), changes: expect.objectContaining({ trackId: p.tracks.a1 }) });
    expect(await layerOf(p.sceneA, p.tracks.a1)).toMatchObject({ play: 'on' });
    // Mute / solo stay (restore is about the lanes).
    expect(fx.workspace.load(p.projectId, arrangementId)?.trackStates).toEqual({ [p.tracks.a1]: { muted: true } });

    expect(await fx.undo()).toMatchObject({ success: true }); // ONE step
    expect(await layerOf(p.sceneA, p.tracks.a1)).toMatchObject({ play: 'off' });
  });

  it('a row already at its default: said so, nothing applied', async () => {
    const before = fx.workspace.undoState(p.projectId, arrangementId);
    const same = await run(arrangement_restore_track, { trackId: p.tracks.b1 });
    expect(same).toMatchObject({ success: true, message: 'Lead is already at its default.', changes: { trackId: p.tracks.b1, unchanged: true } });
    expect(fx.workspace.undoState(p.projectId, arrangementId)).toEqual(before);
  });

  it('refusals: no row named, an unknown row', async () => {
    expect(await run(arrangement_restore_track, {})).toMatchObject({ success: false, error: 'missing_track' });
    expect(await run(arrangement_restore_track, { track: 'cowbell' })).toMatchObject({ success: false, error: 'track_not_found' });
  });
});
