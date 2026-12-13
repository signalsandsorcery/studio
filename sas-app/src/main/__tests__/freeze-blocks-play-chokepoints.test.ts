/**
 * S-255 (Steve, D-104): the two main-process chokepoints every Play reaches —
 * `runDeckPlay` (the Play buttons, deck:play, the deck tools) and the
 * arrangement's `prepareForArrangementPlayback` (its Play, space,
 * arrangement_play) — refuse with FREEZE_IN_PROGRESS while a freeze runs,
 * before anything else: no deck operation starts, no background render is
 * asked to yield, nothing is stopped.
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

const mockGetOpManager = jest.fn();
jest.mock('../services/deck-operation-manager', () => ({
  getDeckOperationManager: () => mockGetOpManager(),
}));
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => {
    throw new Error('the engine must not be reached');
  }),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

import { runDeckPlay } from '../ipc-handlers/deck';
import { getPlaybackRuleEngine, resetPlaybackRuleEngine } from '../services/playback-rule-engine';
import {
  beginFreezeOperation,
  resetFreezeOperationsForTests,
  setFreezeOperationBroadcaster,
} from '../services/freeze-operation-state';

beforeEach(() => {
  jest.clearAllMocks();
  resetFreezeOperationsForTests();
  resetPlaybackRuleEngine();
  setFreezeOperationBroadcaster(() => undefined);
});
afterEach(() => {
  resetFreezeOperationsForTests();
  resetPlaybackRuleEngine();
});

describe('runDeckPlay during a freeze', () => {
  // D-674: loop-b is refused DECK_B_RETIRED before the freeze check (deck-play-render-refusal-s333.test.ts)
  it.each(['loop-a'])('%s: refused up front with the typed code and the progress', async (deckId: string) => {
    const op = beginFreezeOperation({ label: 'Verse', total: 3 });
    op.startItem('Lead');

    const reply = await runDeckPlay({ deckId, contentId: 'scene-1', contentType: 'scene' });

    expect(reply).toEqual({
      success: false,
      code: 'FREEZE_IN_PROGRESS',
      error: 'Freezing 1/3… Play is blocked until the freeze completes or fails.',
    });
    expect(mockYield).not.toHaveBeenCalled();
    expect(mockGetOpManager).not.toHaveBeenCalled();
  });
});

describe('the arrangement play check during a freeze', () => {
  it('refuses with FREEZE_IN_PROGRESS; allowed again once the freeze ends', () => {
    const rules = getPlaybackRuleEngine();
    const op = beginFreezeOperation({ label: 'Verse', total: 3 });
    op.startItem('Lead');
    op.startItem('Pad');
    expect(rules.prepareForArrangementPlayback()).toEqual({
      success: false,
      errorCode: 'FREEZE_IN_PROGRESS',
      error: 'Freezing 2/3… Play is blocked until the freeze completes or fails.',
    });
    op.end();
    expect(rules.prepareForArrangementPlayback()).toEqual({ success: true });
  });
});
