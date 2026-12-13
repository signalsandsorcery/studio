/**
 * D-674 (Deck B retired): the orchestrator's deck handlers follow loop-a only (its context has no right deck). A loop-b
 * event (the main process refuses Deck B, so none should arrive) moves no selection.
 */

import { handleDeckPlay, handleDeckSceneLoaded } from '../../handlers/transport-handlers';
import type { OrchestratorHandlerContext } from '../../types';

function makeMockCtx(): jest.Mocked<OrchestratorHandlerContext> {
  return {
    selectSceneOnLeftDeck: jest.fn(),
    getLeftDeckSceneId: jest.fn().mockReturnValue(null),
    expandSection: jest.fn(),
    focusTrack: jest.fn(),
    focusScene: jest.fn(),
    pulseFx: jest.fn(),
    toast: jest.fn(),
  };
}

describe('D-674: deck handlers follow loop-a only', () => {
  it('deck:scene-loaded on loop-a selects the scene on the left deck', () => {
    const ctx = makeMockCtx();
    handleDeckSceneLoaded({ type: 'deck:scene-loaded', timestamp: 0, provenance: 'agent', payload: { deckId: 'loop-a', sceneId: 's1' } }, ctx);
    expect(ctx.selectSceneOnLeftDeck).toHaveBeenCalledWith('s1');
  });

  it('deck:scene-loaded on loop-b moves nothing', () => {
    const ctx = makeMockCtx();
    handleDeckSceneLoaded({ type: 'deck:scene-loaded', timestamp: 0, provenance: 'agent', payload: { deckId: 'loop-b', sceneId: 's1' } }, ctx);
    expect(ctx.selectSceneOnLeftDeck).not.toHaveBeenCalled();
  });

  it('deck:play on loop-a selects the scene; on loop-b moves nothing', () => {
    const ctx = makeMockCtx();
    handleDeckPlay({ type: 'deck:play', timestamp: 0, provenance: 'agent', payload: { deckId: 'loop-a', sceneId: 's2' } }, ctx);
    handleDeckPlay({ type: 'deck:play', timestamp: 0, provenance: 'agent', payload: { deckId: 'loop-b', sceneId: 's3' } }, ctx);
    expect(ctx.selectSceneOnLeftDeck).toHaveBeenCalledTimes(1);
    expect(ctx.selectSceneOnLeftDeck).toHaveBeenCalledWith('s2');
  });
});
