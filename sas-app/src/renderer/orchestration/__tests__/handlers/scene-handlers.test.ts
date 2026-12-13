/**
 * Unit tests for scene handlers — verify each maps a domain event to the
 * correct context calls AND respects provenance gating.
 */

import {
  handleSceneCreated,
  handleSceneActivated,
  handleSceneDeleted,
  handleSceneQueued,
  handleSceneMuteChanged,
  handleSceneBarsChanged,
  handleSceneMusicalContextChanged,
  handleTrackSceneChanged,
} from '../../handlers/scene-handlers';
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

describe('handleSceneCreated', () => {
  it('navigates left deck + expands scenes accordion + toasts when provenance=agent', () => {
    const ctx = makeMockCtx();
    handleSceneCreated(
      {
        type: 'scene:created',
        timestamp: 0,
        provenance: 'agent',
        payload: { sceneId: 's1', name: 'Verse' },
      },
      ctx
    );
    expect(ctx.selectSceneOnLeftDeck).toHaveBeenCalledWith('s1');
    expect(ctx.expandSection).toHaveBeenCalledWith('scenes');
    expect(ctx.focusScene).toHaveBeenCalledWith('s1');
    expect(ctx.toast).toHaveBeenCalledWith({
      type: 'success',
      title: 'Scene created',
      message: 'Verse',
    });
  });

  it('does NOT auto-navigate when provenance=user', () => {
    const ctx = makeMockCtx();
    handleSceneCreated(
      {
        type: 'scene:created',
        timestamp: 0,
        provenance: 'user',
        payload: { sceneId: 's1', name: 'Verse' },
      },
      ctx
    );
    expect(ctx.selectSceneOnLeftDeck).not.toHaveBeenCalled();
    expect(ctx.expandSection).not.toHaveBeenCalled();
    expect(ctx.toast).not.toHaveBeenCalled();
  });

  it('also runs for cli provenance', () => {
    const ctx = makeMockCtx();
    handleSceneCreated(
      {
        type: 'scene:created',
        timestamp: 0,
        provenance: 'cli',
        payload: { sceneId: 's2', name: 'Drop' },
      },
      ctx
    );
    expect(ctx.selectSceneOnLeftDeck).toHaveBeenCalledWith('s2');
  });
});

describe('handleSceneActivated', () => {
  it('navigates left deck on agent activate', () => {
    const ctx = makeMockCtx();
    handleSceneActivated(
      { type: 'scene:activated', timestamp: 0, provenance: 'agent', payload: { sceneId: 's1' } },
      ctx
    );
    expect(ctx.selectSceneOnLeftDeck).toHaveBeenCalledWith('s1');
    expect(ctx.expandSection).toHaveBeenCalledWith('scenes');
  });

  it('skips on user provenance', () => {
    const ctx = makeMockCtx();
    handleSceneActivated(
      { type: 'scene:activated', timestamp: 0, provenance: 'user', payload: { sceneId: 's1' } },
      ctx
    );
    expect(ctx.selectSceneOnLeftDeck).not.toHaveBeenCalled();
  });
});

describe('handleSceneDeleted', () => {
  it('clears selection if deleted scene was selected, regardless of provenance', () => {
    const ctx = makeMockCtx();
    ctx.getLeftDeckSceneId.mockReturnValue('s1');
    handleSceneDeleted(
      { type: 'scene:deleted', timestamp: 0, provenance: 'user', payload: { sceneId: 's1' } },
      ctx
    );
    // Even with user provenance, stale focus should be cleared.
    expect(ctx.selectSceneOnLeftDeck).toHaveBeenCalledWith('');
  });

  it('does not clear selection when a different scene was deleted', () => {
    const ctx = makeMockCtx();
    ctx.getLeftDeckSceneId.mockReturnValue('s2');
    handleSceneDeleted(
      { type: 'scene:deleted', timestamp: 0, provenance: 'agent', payload: { sceneId: 's1' } },
      ctx
    );
    expect(ctx.selectSceneOnLeftDeck).not.toHaveBeenCalled();
  });

  it('toasts on agent provenance', () => {
    const ctx = makeMockCtx();
    handleSceneDeleted(
      { type: 'scene:deleted', timestamp: 0, provenance: 'agent', payload: { sceneId: 's3' } },
      ctx
    );
    expect(ctx.toast).toHaveBeenCalledWith({ type: 'info', title: 'Scene deleted' });
  });
});

describe('handleSceneQueued', () => {
  it('toasts on agent', () => {
    const ctx = makeMockCtx();
    handleSceneQueued(
      { type: 'scene:queued', timestamp: 0, provenance: 'agent', payload: { sceneId: 's1' } },
      ctx
    );
    expect(ctx.toast).toHaveBeenCalled();
  });

  it('skips on user', () => {
    const ctx = makeMockCtx();
    handleSceneQueued(
      { type: 'scene:queued', timestamp: 0, provenance: 'user', payload: { sceneId: 's1' } },
      ctx
    );
    expect(ctx.toast).not.toHaveBeenCalled();
  });
});

describe('handleSceneMuteChanged', () => {
  it('toasts on agent mute', () => {
    const ctx = makeMockCtx();
    handleSceneMuteChanged(
      {
        type: 'scene:mute-changed',
        timestamp: 0,
        provenance: 'agent',
        payload: { sceneId: 's1', muted: true },
      },
      ctx
    );
    expect(ctx.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Scene muted' }));
  });

  it('skips on user', () => {
    const ctx = makeMockCtx();
    handleSceneMuteChanged(
      {
        type: 'scene:mute-changed',
        timestamp: 0,
        provenance: 'user',
        payload: { sceneId: 's1', muted: true },
      },
      ctx
    );
    expect(ctx.toast).not.toHaveBeenCalled();
  });
});

describe('handleSceneBarsChanged', () => {
  it('toasts bar count on agent', () => {
    const ctx = makeMockCtx();
    handleSceneBarsChanged(
      {
        type: 'scene:bars-changed',
        timestamp: 0,
        provenance: 'agent',
        payload: { sceneId: 's1', bars: 8 },
      },
      ctx
    );
    expect(ctx.toast).toHaveBeenCalledWith(expect.objectContaining({ message: '8 bars' }));
  });
});

describe('handleSceneMusicalContextChanged', () => {
  it('expands chords section on agent', () => {
    const ctx = makeMockCtx();
    handleSceneMusicalContextChanged(
      {
        type: 'scene:musical-context-changed',
        timestamp: 0,
        provenance: 'agent',
        payload: { sceneId: 's1', key: 'C' },
      },
      ctx
    );
    expect(ctx.expandSection).toHaveBeenCalledWith('chords');
  });
});

describe('handleTrackSceneChanged', () => {
  it('navigates to destination scene + focuses moved track on agent', () => {
    const ctx = makeMockCtx();
    handleTrackSceneChanged(
      {
        type: 'track:scene-changed',
        timestamp: 0,
        provenance: 'agent',
        payload: { trackId: 't1', toSceneId: 's2' },
      },
      ctx
    );
    expect(ctx.selectSceneOnLeftDeck).toHaveBeenCalledWith('s2');
    expect(ctx.focusTrack).toHaveBeenCalledWith('t1', { pulse: true });
  });

  it('skips on user provenance', () => {
    const ctx = makeMockCtx();
    handleTrackSceneChanged(
      {
        type: 'track:scene-changed',
        timestamp: 0,
        provenance: 'user',
        payload: { trackId: 't1', toSceneId: 's2' },
      },
      ctx
    );
    expect(ctx.selectSceneOnLeftDeck).not.toHaveBeenCalled();
    expect(ctx.focusTrack).not.toHaveBeenCalled();
  });
});
