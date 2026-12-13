/**
 * S-577: an agent's scene ACTIVATION holds the left deck (followActivatedSceneOnLeftDeck arms the follow hook's S-254
 * guard, so the deck is not pulled back to the project's still-old active scene); a scene CREATION only focuses it
 * (selectSceneOnLeftDeck, unchanged: the deck keeps following the project).
 */
import { handleSceneActivated, handleSceneCreated } from '../../handlers/scene-handlers';
import type { OrchestratorHandlerContext } from '../../types';

function ctxWithFollow(): jest.Mocked<OrchestratorHandlerContext> & { followActivatedSceneOnLeftDeck: jest.Mock } {
  return {
    selectSceneOnLeftDeck: jest.fn(),
    followActivatedSceneOnLeftDeck: jest.fn(),
    getLeftDeckSceneId: jest.fn().mockReturnValue(null),
    expandSection: jest.fn(),
    focusTrack: jest.fn(),
    focusScene: jest.fn(),
    pulseFx: jest.fn(),
    toast: jest.fn(),
  };
}

describe('S-577 deck follow by event kind', () => {
  it('an agent activation goes through followActivatedSceneOnLeftDeck, not the plain select', () => {
    const ctx = ctxWithFollow();
    handleSceneActivated({ type: 'scene:activated', timestamp: 0, provenance: 'agent', payload: { sceneId: 's2' } }, ctx);
    expect(ctx.followActivatedSceneOnLeftDeck).toHaveBeenCalledWith('s2');
    expect(ctx.selectSceneOnLeftDeck).not.toHaveBeenCalled();
  });

  it("a user's own activation does nothing (unchanged)", () => {
    const ctx = ctxWithFollow();
    handleSceneActivated({ type: 'scene:activated', timestamp: 0, provenance: 'user', payload: { sceneId: 's2' } }, ctx);
    expect(ctx.followActivatedSceneOnLeftDeck).not.toHaveBeenCalled();
  });

  it('an agent scene creation only selects (no guard: the deck keeps following the project)', () => {
    const ctx = ctxWithFollow();
    handleSceneCreated({ type: 'scene:created', timestamp: 0, provenance: 'agent', payload: { sceneId: 's3', name: 'New' } }, ctx);
    expect(ctx.selectSceneOnLeftDeck).toHaveBeenCalledWith('s3');
    expect(ctx.followActivatedSceneOnLeftDeck).not.toHaveBeenCalled();
  });
});
