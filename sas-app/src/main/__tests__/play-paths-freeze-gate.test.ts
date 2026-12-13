/**
 * S-255 (Steve, D-104): while a freeze operation runs, EVERY agent Play path
 * refuses with the typed FREEZE_IN_PROGRESS — retryable (busy, not broken),
 * never a timeout — and touches nothing. Sibling of
 * play-paths-render-lock-gate.test.ts (same mocks), with the render lock FREE:
 * between two tracks of a freeze nothing holds it, which is exactly the gap
 * Steve pressed Play in.
 */

jest.mock('../services/transition-render-lock', () => ({
  isTransitionRenderInProgress: () => false,
  getActiveRenderKind: () => null,
  describeActiveRender: () => 'Transition render in progress',
  yieldBackgroundRender: async () => true,
}));

const mockTransportPlay = jest.fn();
jest.mock('../ipc-handlers/deck', () => ({
  runDeckPlay: async () => {
    const r = await mockTransportPlay();
    return r?.ok ? { success: true } : { success: false, error: r?.error };
  },
}));
const mockSetSceneMute = jest.fn();
const mockPerformanceDeckPlay = jest.fn();
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    transportPlay: (...a: unknown[]) => mockTransportPlay(...a),
    setSceneMute: (...a: unknown[]) => mockSetSceneMute(...a),
    performanceDeckPlay: (...a: unknown[]) => mockPerformanceDeckPlay(...a),
    getSceneList: async () => ({ ok: true, data: [] }),
  }),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

jest.mock('../tools/lib/prerequisites', () => {
  const actual = jest.requireActual<typeof import('../tools/lib/prerequisites')>('../tools/lib/prerequisites');
  return {
    ...actual,
    requireActiveScene: jest.fn(() => ({ ok: true, sceneId: 'scene-1' })),
    requireSceneHasTracks: jest.fn(async () => ({ ok: true })),
    requireProjectAsync: jest.fn(async () => ({ ok: true, project: { id: 'p1' } })),
  };
});

jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => ({ id: 'p1', name: 'Test' }) },
}));

import * as fs from 'fs';
import * as path from 'path';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import { dsl_play } from '../tools/transport-controls';
import { deck_play } from '../tools/deck-operations';
import { runPlayScene } from '../workflows/play-scene';
import {
  beginFreezeOperation,
  resetFreezeOperationsForTests,
  setFreezeOperationBroadcaster,
  type FreezeOperationHandle,
} from '../services/freeze-operation-state';

let op: FreezeOperationHandle | null;

beforeEach(() => {
  jest.clearAllMocks();
  resetFreezeOperationsForTests();
  setFreezeOperationBroadcaster(() => undefined);
  op = beginFreezeOperation({ label: 'Verse', total: 3 });
  op.startItem('Lead');
  op.startItem('Pad');
});
afterEach(() => {
  resetFreezeOperationsForTests();
});

function expectTypedRefusal(result: OperationResult): void {
  expect(result.success).toBe(false);
  expect(result.error).toBe('FREEZE_IN_PROGRESS');
  expect(result.message).toBe('Freezing 2/3… Play is blocked until the freeze completes or fails.');
  expect(result.remediation).toMatchObject({ category: 'freeze_in_progress', retryable: true });
  expect(result.remediation?.fix).toMatch(/Wait for the freeze to finish/);
  expect(mockTransportPlay).not.toHaveBeenCalled();
  expect(mockPerformanceDeckPlay).not.toHaveBeenCalled();
  expect(mockSetSceneMute).not.toHaveBeenCalled();
}

describe('S-255: agent Play paths refuse while a freeze runs (render lock free — between tracks)', () => {
  it('dsl_play (transport play)', async () => {
    expectTypedRefusal(await dsl_play.handler({}));
  });

  it('deck_play loop-a', async () => {
    expectTypedRefusal(await deck_play.handler({ deckId: 'loop-a' }));
  });

  it('play_scene', async () => {
    expectTypedRefusal(await runPlayScene({}));
  });

  it('D-674: Deck B (deck_play loop-b, play_scene deck=main) is refused as retired, before the freeze gate', async () => {
    for (const result of [await deck_play.handler({ deckId: 'loop-b' }), await runPlayScene({ deck: 'main' })]) {
      expect(result.success).toBe(false);
      expect(result.error).toBe('DECK_B_RETIRED');
    }
    expect(mockTransportPlay).not.toHaveBeenCalled();
    expect(mockPerformanceDeckPlay).not.toHaveBeenCalled();
  });

  it('released → dsl_play plays again', async () => {
    op?.end();
    mockTransportPlay.mockResolvedValue({ ok: true });
    const result = await dsl_play.handler({});
    expect(result.success).toBe(true);
    expect(mockTransportPlay).toHaveBeenCalledTimes(1);
  });
});

describe('S-255: the main-process Play chokepoints check the freeze FIRST (source shape)', () => {
  const SRC = path.join(__dirname, '..');
  it.each([
    ['ipc-handlers/deck.ts', 'export async function runDeckPlay', 'yieldBackgroundRender()'],
    ['services/playback-rule-engine.ts', 'prepareForArrangementPlayback(): ArrangementPlaybackCheck {', 'isTransitionRenderInProgress()'],
  ])('%s refuses before the render-lock check', (file: string, entry: string, lockCheck: string) => {
    const source = fs.readFileSync(path.join(SRC, file), 'utf8');
    const at = source.indexOf(entry);
    expect(at).toBeGreaterThan(-1);
    const freeze = source.indexOf('freezePlayRefusal()', at);
    const lock = source.indexOf(lockCheck, at);
    expect(freeze).toBeGreaterThan(at);
    expect(freeze).toBeLessThan(lock);
  });
});
