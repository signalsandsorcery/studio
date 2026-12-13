/**
 * S-350: a freeze holds the global render lock while it renders each track (track-freeze-service's withLock).
 * The five agent Play paths checked that lock BEFORE S-255's freeze gate, so for most of a freeze an agent got
 * TRANSITION_RENDER_IN_PROGRESS (not retryable, its fix about transition jobs) and only between tracks the typed
 * FREEZE_IN_PROGRESS. Now the freeze gate runs first, as the Play buttons' runDeckPlay does: a freeze always answers
 * FREEZE_IN_PROGRESS, retryable. A render that is NOT a freeze still gets the transition refusal, unchanged.
 * Sibling of play-paths-freeze-gate.test.ts (same mocks) with the render lock HELD.
 */

let mockLockHeld = true;
let mockLockKind: string | null = 'track-freeze';
jest.mock('../services/transition-render-lock', () => ({
  isTransitionRenderInProgress: () => mockLockHeld,
  getActiveRenderKind: () => mockLockKind,
  describeActiveRender: (kind: string | null) =>
    kind === 'track-freeze' ? 'Track freeze render in progress' : 'Transition render in progress',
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
  mockLockHeld = true;
  mockLockKind = 'track-freeze';
  op = beginFreezeOperation({ label: 'Verse', total: 3 });
  op.startItem('Lead');
  op.startItem('Pad');
});
afterEach(() => {
  resetFreezeOperationsForTests();
});

function expectNothingStarted(): void {
  expect(mockTransportPlay).not.toHaveBeenCalled();
  expect(mockPerformanceDeckPlay).not.toHaveBeenCalled();
  expect(mockSetSceneMute).not.toHaveBeenCalled();
}

function expectFreezeRefusal(result: OperationResult): void {
  expect(result.success).toBe(false);
  expect(result.error).toBe('FREEZE_IN_PROGRESS');
  expect(result.message).toBe('Freezing 2/3… Play is blocked until the freeze completes or fails.');
  expect(result.remediation).toMatchObject({ category: 'freeze_in_progress', retryable: true });
  expectNothingStarted();
}

function expectTransitionRefusal(result: OperationResult): void {
  expect(result.success).toBe(false);
  expect(result.error).toBe('TRANSITION_RENDER_IN_PROGRESS');
  expect(result.message).toBe('Transition render in progress');
  expect(result.remediation?.category).toBe('transition_render_in_progress');
  expect(result.remediation?.retryable).toBeUndefined();
  expectNothingStarted();
}

async function allPlayPaths(): Promise<OperationResult[]> {
  return [
    await dsl_play.handler({}),
    await deck_play.handler({ deckId: 'loop-a' }),
    await runPlayScene({}),
  ];
}

describe('S-350: the render lock HELD by a running freeze', () => {
  it('every agent Play path answers FREEZE_IN_PROGRESS (retryable), never the transition refusal', async () => {
    for (const result of await allPlayPaths()) expectFreezeRefusal(result);
  });
});

describe('S-350: a render that is NOT a freeze', () => {
  it('every agent Play path still answers the transition refusal, unchanged', async () => {
    op?.end();
    mockLockKind = null;
    for (const result of await allPlayPaths()) expectTransitionRefusal(result);
  });
});

describe('D-674: the Deck B play paths are refused as retired, whatever holds the lock', () => {
  it('deck_play loop-b and play_scene deck=main answer DECK_B_RETIRED and start nothing', async () => {
    for (const result of [await deck_play.handler({ deckId: 'loop-b' }), await runPlayScene({ deck: 'main' })]) {
      expect(result.success).toBe(false);
      expect(result.error).toBe('DECK_B_RETIRED');
    }
    expectNothingStarted();
  });
});

describe('S-350: the agent Play paths check the freeze BEFORE the render lock (source shape)', () => {
  const SRC = path.join(__dirname, '..');
  it.each([
    ['tools/transport-controls.ts', "freezePlayGate('transport_play')", "requireTransitionNotRendering('dsl_play')"],
    ['tools/deck-operations.ts', 'freezePlayGate(action)', 'requireTransitionNotRendering(action)'],
    ['workflows/play-scene.ts', "freezePlayGate('play_scene')", "requireTransitionNotRendering('play_scene')"],
  ])('%s', (file: string, freezeCall: string, lockCall: string) => {
    const source = fs.readFileSync(path.join(SRC, file), 'utf8');
    const freeze = source.indexOf(freezeCall);
    const lock = source.indexOf(lockCall);
    expect(freeze).toBeGreaterThan(-1);
    expect(lock).toBeGreaterThan(-1);
    expect(freeze).toBeLessThan(lock);
  });
});
