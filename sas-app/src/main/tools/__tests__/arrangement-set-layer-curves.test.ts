/**
 * @jest-environment node
 *
 * S-104 (D-050 wave edit view): arrangement_set_layer shapes a fade
 * (fadeInCurve / fadeOutCurve, contract 0.6.0) and draws a gain envelope
 * (gainEnvelope: {beat, db} points) — and arrangement_get shows both back,
 * so an agent can see what it set. On the fixture DB + runtime (only the
 * project gate is faked).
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
import { arrangement_get, arrangement_set_layer } from '../arrangement-edit-tools';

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
  fadeInCurve?: string;
  fadeOutCurve?: string;
  gainEnvelope?: Array<{ beat: number; db: number }>;
}
async function layers(sceneId: string): Promise<Layer[]> {
  const got = changes(await run(arrangement_get));
  const variants = got.variants as Array<{ sceneId: string; layers: Layer[] }>;
  return variants.find((v) => v.sceneId === sceneId)?.layers ?? [];
}
const fadeOf = (list: Layer[], trackId: string): Layer | undefined => list.find((l) => l.trackId === trackId);

beforeEach(async () => {
  jest.clearAllMocks();
  p = await seedArrangerProject('set-layer-curves');
  fx = workspaceEditStore(p.db, p.projectId);
  mockOpenStore = fx.open;
  mockGate.mockResolvedValue({ ok: true, project: { id: p.projectId } } as never);
  fx.workspace.getOrCreateProjectArrangement(p.projectId); // #0 Verse (4 bars, 4/4), #1 Hook (2 bars, 6/8)
});
afterEach(() => {
  p.destroy();
});

describe('arrangement_set_layer — fade shapes and gain envelopes (S-104)', () => {
  it('a shaped fade-out: set, shown by arrangement_get, undone in one step', async () => {
    const r = await run(arrangement_set_layer, { index: 0, trackId: p.tracks.a1, fadeOutBeats: 8, fadeOutCurve: 'sCurve' });
    expect(r).toMatchObject({ success: true });
    expect(fadeOf(await layers(p.sceneA), p.tracks.a1)).toMatchObject({ fadeOutBeats: 8, fadeOutCurve: 'sCurve' });

    expect((await fx.undo()).success).toBe(true);
    const back = fadeOf(await layers(p.sceneA), p.tracks.a1);
    expect(back?.fadeOutBeats).toBeUndefined();
    expect(back?.fadeOutCurve).toBeUndefined();
  });

  it('a shape alone re-shapes an existing fade; \'default\' goes back to equal power (not shown)', async () => {
    await run(arrangement_set_layer, { index: 0, trackId: p.tracks.a1, fadeInBeats: 4 });
    await run(arrangement_set_layer, { index: 0, trackId: p.tracks.a1, fadeInCurve: 'linear' });
    expect(fadeOf(await layers(p.sceneA), p.tracks.a1)).toMatchObject({ fadeInBeats: 4, fadeInCurve: 'linear' });
    await run(arrangement_set_layer, { index: 0, trackId: p.tracks.a1, fadeInCurve: 'default' });
    const layer = fadeOf(await layers(p.sceneA), p.tracks.a1);
    expect(layer?.fadeInBeats).toBe(4);
    expect(layer?.fadeInCurve).toBeUndefined();
  });

  it('an unknown shape is refused, naming the four', async () => {
    const r = await run(arrangement_set_layer, { index: 0, trackId: p.tracks.a1, fadeOutBeats: 4, fadeOutCurve: 'wobbly' });
    expect(r.success).toBe(false);
    expect(r.message).toContain('equalPower, linear, exponential, sCurve');
  });

  it('a gain envelope: a list, or a JSON string (the CLI\'s -p) — shown back sorted; dB clamped to ±24; [] clears', async () => {
    const r = await run(arrangement_set_layer, { index: 0, trackId: p.tracks.a2, gainEnvelope: [{ beat: 8, db: -30 }, { beat: 0, db: 0 }] });
    expect(r).toMatchObject({ success: true });
    expect(fadeOf(await layers(p.sceneA), p.tracks.a2)?.gainEnvelope).toEqual([{ beat: 0, db: 0 }, { beat: 8, db: -24 }]);

    await run(arrangement_set_layer, { index: 0, trackId: p.tracks.a2, gainEnvelope: '[{"beat":0,"db":-6},{"beat":16,"db":3}]' });
    expect(fadeOf(await layers(p.sceneA), p.tracks.a2)?.gainEnvelope).toEqual([{ beat: 0, db: -6 }, { beat: 16, db: 3 }]);

    await run(arrangement_set_layer, { index: 0, trackId: p.tracks.a2, gainEnvelope: [] });
    expect(fadeOf(await layers(p.sceneA), p.tracks.a2)?.gainEnvelope).toBeUndefined();
  });

  it('a malformed envelope is refused before anything changes (invalid_gain_envelope, with the shape to use)', async () => {
    for (const bad of ['not json', [{ beat: 0 }], { beat: 0, db: 0 }]) {
      const r = await run(arrangement_set_layer, { index: 0, trackId: p.tracks.a2, gainEnvelope: bad });
      expect(r).toMatchObject({ success: false, error: 'invalid_gain_envelope' });
    }
    const dup = await run(arrangement_set_layer, { index: 0, trackId: p.tracks.a2, gainEnvelope: [{ beat: 4, db: 0 }, { beat: 4, db: -3 }] });
    expect(dup.success).toBe(false);
    expect(dup.message).toContain('share a beat');
    const tooMany = Array.from({ length: 257 }, (_, i) => ({ beat: i, db: 0 }));
    expect((await run(arrangement_set_layer, { index: 0, trackId: p.tracks.a2, gainEnvelope: tooMany })).message).toContain('at most 256');
    expect(fadeOf(await layers(p.sceneA), p.tracks.a2)?.gainEnvelope).toBeUndefined();
  });
});
