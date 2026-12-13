/**
 * @jest-environment node
 *
 * arrangement_fade_section (S-101): the editor's "Fade in / out section" for
 * agents — every layer starting at the section's first bar (in) or ending at
 * its last (out) fades, one undoable batch; a layer carrying on across the
 * boundary is left alone and named; fades clamp to their run; linked copies
 * are reported; 0 removes. On the fixture DB + runtime (only the project gate
 * is faked).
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
import {
  arrangement_duplicate_instance,
  arrangement_fade_section,
  arrangement_get,
  arrangement_set_layer,
} from '../arrangement-edit-tools';

const mockGate = requireProjectAsync as jest.MockedFunction<typeof requireProjectAsync>;

let p: SeededArrangerProject;
let fx: WorkspaceEditStore;

type Tool = { handler: (params: Record<string, unknown>) => Promise<OperationResult> };
const run = (tool: Tool, params: Record<string, unknown> = {}): Promise<OperationResult> => tool.handler(params);
const changes = (r: OperationResult): Record<string, unknown> => (r.changes ?? {}) as Record<string, unknown>;

interface Layer {
  trackId: string;
  fadeInBeats?: number;
  fadeOutBeats?: number;
}
async function layers(sceneId: string): Promise<Layer[]> {
  const got = changes(await run(arrangement_get));
  const variants = got.variants as Array<{ sceneId: string; layers: Layer[] }>;
  return variants.find((v) => v.sceneId === sceneId)?.layers ?? [];
}
const fadeOf = (list: Layer[], trackId: string): Layer | undefined => list.find((l) => l.trackId === trackId);

beforeEach(async () => {
  jest.clearAllMocks();
  p = await seedArrangerProject('fade-section');
  fx = workspaceEditStore(p.db, p.projectId);
  mockOpenStore = fx.open;
  mockGate.mockResolvedValue({ ok: true, project: { id: p.projectId } } as never);
  fx.workspace.getOrCreateProjectArrangement(p.projectId); // #0 Verse (4 bars, 4/4), #1 Hook (2 bars, 6/8)
});
afterEach(() => {
  p.destroy();
});

describe('arrangement_fade_section (S-101)', () => {
  it('fades out every layer ending at the section\'s last bar, in its meter\'s bars, as one undoable step', async () => {
    const r = await run(arrangement_fade_section, { instance: 'the verse', edge: 'out', bars: 2 });
    expect(r).toMatchObject({ success: true });
    expect(changes(r).label).toBe('Fade out section Verse: 2 bars');
    expect((changes(r).faded as string[]).sort()).toEqual(expect.arrayContaining([p.tracks.a1, p.tracks.a2]));
    const verse = await layers(p.sceneA);
    for (const id of changes(r).faded as string[]) expect(fadeOf(verse, id)?.fadeOutBeats).toBe(8); // 2 bars of 4/4
    expect(fadeOf(await layers(p.sceneB), p.tracks.b1)?.fadeOutBeats).toBeUndefined(); // the Hook is untouched

    const undone = await fx.undo();
    expect(undone.success).toBe(true);
    for (const id of changes(r).faded as string[]) expect(fadeOf(await layers(p.sceneA), id)?.fadeOutBeats).toBeUndefined();
  });

  it('a layer that carries on into the next section has no edge there: left alone, and the notes say so', async () => {
    // The kick also plays through the Hook (a guest): it runs straight across the boundary.
    expect(await run(arrangement_set_layer, { instance: 'the hook', trackId: p.tracks.a1, play: 'on' })).toMatchObject({ success: true });
    const r = await run(arrangement_fade_section, { index: 0, edge: 'out', beats: 4 });
    expect(r.success).toBe(true);
    expect(changes(r).faded).not.toContain(p.tracks.a1);
    expect(changes(r).notes).toContain('1 layer carries on into the next section: no fade there');
    expect(r.message).toContain('carries on into the next section');
    expect(fadeOf(await layers(p.sceneA), p.tracks.a1)?.fadeOutBeats).toBeUndefined();
  });

  it('clamps to the run (a 2-bar 6/8 hook holds 6 quarter notes); the same again changes nothing; 0 removes', async () => {
    const r = await run(arrangement_fade_section, { instance: 'Hook', edge: 'in', bars: 4 });
    expect(r.success).toBe(true);
    expect(changes(r).notes).toContain('shortened to fit the run');
    expect(fadeOf(await layers(p.sceneB), p.tracks.b1)?.fadeInBeats).toBe(6);

    const again = await run(arrangement_fade_section, { instance: 'Hook', edge: 'in', bars: 4 });
    expect(again).toMatchObject({ success: false, error: 'no_change' });
    expect(again.message).toContain('already faded like that');

    const removed = await run(arrangement_fade_section, { instance: 'Hook', edge: 'in', beats: 0 });
    expect(removed).toMatchObject({ success: true });
    expect(changes(removed).label).toBe('Remove fade in section Hook');
    expect(fadeOf(await layers(p.sceneB), p.tracks.b1)?.fadeInBeats).toBeUndefined();
  });

  it('linked copies share the fade (alsoAffects); labels follow the editor ("Verse (1)")', async () => {
    expect(await run(arrangement_duplicate_instance, { index: 0, linked: true })).toMatchObject({ success: true });
    const r = await run(arrangement_fade_section, { instance: 'Verse (1)', edge: 'in', beats: 2 });
    expect(r.success).toBe(true);
    expect(changes(r).label).toBe('Fade in section Verse (1): 2 beats');
    expect((changes(r).alsoAffects as string[]).length).toBe(1);
    expect(changes(r).notes).toContain('also changes 1 linked copy');
  });

  it('refuses a bad edge or a missing length, and asks which section when the name is ambiguous', async () => {
    expect(await run(arrangement_fade_section, { index: 0, edge: 'sideways', bars: 1 })).toMatchObject({ success: false, error: 'invalid_edge' });
    expect(await run(arrangement_fade_section, { index: 0, edge: 'in' })).toMatchObject({ success: false, error: 'missing_length' });
    await run(arrangement_duplicate_instance, { index: 0 });
    const asked = await run(arrangement_fade_section, { instance: 'verse', edge: 'in', bars: 1 });
    expect(asked).toMatchObject({ success: false, error: 'Clarification required' });
  });
});
