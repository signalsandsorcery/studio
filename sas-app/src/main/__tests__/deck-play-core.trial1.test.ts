/**
 * @jest-environment node
 *
 * Trial 1 r3 (red team follow-ups 2 and 3): on a core project the Play button and the deck_play tool share ONE path
 * (runDeckPlay), so both get the shared refusals (the freeze, the render lock's background yield, an in-flight scene
 * render) BEFORE the core's deck wire runs, and a confirmed start emits the same user-provenance deck:play the legacy
 * path emits. The legacy body (the C++ engine, the rule engine) is never reached. The core deck module is a fake.
 */
jest.mock('electron', () => ({ ipcMain: { handle: jest.fn(), on: jest.fn() } }));
const mockYield = jest.fn(async () => true);
jest.mock('../services/transition-render-lock', () => ({
  isTransitionRenderInProgress: () => false,
  getActiveRenderKind: () => null,
  describeActiveRender: () => 'Transition render in progress',
  getTransitionRenderLock: () => ({ getActiveKind: () => null }),
  yieldBackgroundRender: () => mockYield(),
}));
const mockCorePlay = jest.fn(async (): Promise<{ success: boolean; error?: string; code?: string; sceneId?: string }> => ({ success: true, sceneId: 'scene-1' }));
jest.mock('../services/core-deck-play', () => ({ coreDeckPlay: (...a: unknown[]) => mockCorePlay(...(a as [])) }));
const mockLegacyEngine = jest.fn(async () => {
  throw new Error('the legacy engine path ran on a core project');
});
jest.mock('../ipc-handlers/engine-access', () => ({ getEngineForTransport: () => mockLegacyEngine() }));
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => {
    throw new Error('the legacy engine path ran on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { runDeckPlay } from '../ipc-handlers/deck';
import { setCurrentCoreProject } from '../services/core-project-state';
import { DomainEventBus } from '../services/domain-event-bus';
import { noteSceneRenderStarted, resetSceneRenderActivityForTests } from '../../audio-engine/scene-render-activity';
import { coreState } from '../services/__tests__/fixtures/core-s4-fake-core';

const events: Array<{ type: string; payload: unknown; provenance?: string }> = [];
let off: () => void = () => undefined;

beforeEach(() => {
  jest.clearAllMocks();
  events.length = 0;
  off = DomainEventBus.getInstance().subscribeAll((e) => {
    events.push({ type: e.type, payload: e.payload, provenance: e.provenance });
  });
  setCurrentCoreProject(coreState());
});
afterEach(() => {
  off();
  setCurrentCoreProject(null);
});

describe('runDeckPlay on a core project', () => {
  it('yields background renders, runs the core deck wire, and emits a user deck:play with the scene', async () => {
    expect(await runDeckPlay({ deckId: 'loop-a', contentId: 'scene-1', contentType: 'scene' })).toEqual({ success: true });
    expect(mockYield).toHaveBeenCalled();
    expect(mockCorePlay).toHaveBeenCalledWith({ deckId: 'loop-a', contentId: 'scene-1' });
    expect(mockLegacyEngine).not.toHaveBeenCalled();
    await new Promise((r) => setImmediate(r));
    expect(events.filter((e) => e.type === 'deck:play')).toEqual([expect.objectContaining({ payload: { deckId: 'loop-a', sceneId: 'scene-1' }, provenance: 'user' })]);
  });

  it('a scene render in flight refuses BEFORE the core wire (as on the legacy engine)', async () => {
    const done = noteSceneRenderStarted();
    try {
      expect(await runDeckPlay({ deckId: 'loop-a' })).toMatchObject({ success: false, code: 'TRANSITION_RENDER_IN_PROGRESS' });
      expect(mockCorePlay).not.toHaveBeenCalled();
    } finally {
      done();
      resetSceneRenderActivityForTests();
    }
  });

  it('a core refusal is passed on with its code, and no deck:play is emitted', async () => {
    mockCorePlay.mockResolvedValueOnce({ success: false, error: 'Not now', code: 'UNSUPPORTED_IN_CORE_PROJECT' });
    expect(await runDeckPlay({ deckId: 'loop-a' })).toEqual({ success: false, error: 'Not now', code: 'UNSUPPORTED_IN_CORE_PROJECT' });
    await new Promise((r) => setImmediate(r));
    expect(events.filter((e) => e.type === 'deck:play')).toEqual([]);
  });

  it('D-674: a loop-b Play is refused DECK_B_RETIRED before the core wire', async () => {
    expect(await runDeckPlay({ deckId: 'loop-b' })).toMatchObject({ success: false, code: 'DECK_B_RETIRED' });
    expect(mockCorePlay).not.toHaveBeenCalled();
    await new Promise((r) => setImmediate(r));
    expect(events.filter((e) => e.type === 'deck:play')).toEqual([]);
  });
});
