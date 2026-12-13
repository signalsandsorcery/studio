/**
 * S-192 #2: arrangement_get's silentRows lists every row you don't hear, with why. S-210 (D-090):
 * mute / solo are per view — only the arranger's own M / S ('row-muted' / 'other-row-soloed') silence
 * a row here; Compose's mutes and solos don't, so a Compose-muted row is not listed.
 * Harness: arrangement-row-mute-tools.test.ts.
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

type Tool = { handler: (params: Record<string, unknown>) => Promise<OperationResult> };
const run = (tool: Tool, params: Record<string, unknown> = {}): Promise<OperationResult> => tool.handler(params);
const changes = (r: OperationResult): Record<string, unknown> => (r.changes ?? {}) as Record<string, unknown>;

beforeEach(async () => {
  jest.clearAllMocks();
  p = await seedArrangerProject('edit-rows');
  fx = workspaceEditStore(p.db, p.projectId);
  mockOpenStore = fx.open;
  mockGate.mockResolvedValue({ ok: true, project: { id: p.projectId } } as never);
  fx.workspace.getOrCreateProjectArrangement(p.projectId); // #0 Verse (4 bars), #1 Hook (2 bars)
});
afterEach(() => {
  p.destroy();
});


const silentRows = async (): Promise<Array<{ trackId: string; name: string; reasons: string[] }>> =>
  changes(await run(arrangement_get)).silentRows as Array<{ trackId: string; name: string; reasons: string[] }>;
const composer = (trackId: string, col: 'muted' | 'soloed', on: boolean): void => {
  p.db.prepare(`UPDATE tracks SET ${col} = ? WHERE id = ? AND project_id = ?`).run(on ? 1 : 0, trackId, p.projectId);
};

describe('S-192 / S-210: silentRows — the arranger\'s own M / S only', () => {
  it('a row muted only in Compose plays here: not listed', async () => {
    composer(p.tracks.a2, 'muted', true);
    expect(await silentRows()).toEqual([]);
  });

  it('a Compose solo silences nothing here', async () => {
    composer(p.tracks.a1, 'soloed', true);
    expect(await silentRows()).toEqual([]);
  });

  it('muted in the arranger (and in Compose): listed once, row-muted', async () => {
    composer(p.tracks.a1, 'muted', true);
    await run(arrangement_set_track_mute, { track: 'kick', muted: true });
    expect(await silentRows()).toEqual([{ trackId: p.tracks.a1, name: 'Kick', reasons: ['row-muted'] }]);
  });

  it('soloed in the arranger but muted in Compose: it plays; the others are soloed out', async () => {
    composer(p.tracks.a1, 'muted', true);
    await run(arrangement_set_track_solo, { track: 'kick', soloed: true });
    const rows = await silentRows();
    expect(rows.find((r) => r.trackId === p.tracks.a1)).toBeUndefined();
    expect(rows.find((r) => r.trackId === p.tracks.a2)?.reasons).toEqual(['other-row-soloed']);
    expect(rows.find((r) => r.trackId === p.tracks.b1)?.reasons).toEqual(['other-row-soloed']);
  });

  it('nothing muted anywhere: no silent rows', async () => {
    expect(await silentRows()).toEqual([]);
  });
});
