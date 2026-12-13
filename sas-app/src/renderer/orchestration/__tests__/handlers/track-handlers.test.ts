/**
 * Unit tests for track handlers.
 */

import {
  handleTrackCreated,
  handleTrackDeleted,
  handleTrackVolumeChanged,
  handleTrackPanChanged,
  handleTrackMuteChanged,
  handleTrackSoloChanged,
  handleTrackRenamed,
  handleTrackInstrumentChanged,
  handleTrackFxChanged,
  handleTrackFxChainLoaded,
  handleTrackMidiGenerated,
} from '../../handlers/track-handlers';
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

describe('handleTrackCreated', () => {
  it('expands synths accordion + focuses track for agent-created synth', () => {
    const ctx = makeMockCtx();
    handleTrackCreated(
      {
        type: 'track:created',
        timestamp: 0,
        provenance: 'agent',
        payload: {
          sceneId: 's1',
          trackId: 't1',
          displayName: 'Bass',
          kind: 'synth',
        },
      },
      ctx
    );
    expect(ctx.expandSection).toHaveBeenCalledWith('synths');
    expect(ctx.focusTrack).toHaveBeenCalledWith('t1', { pulse: true });
  });

  it('expands samples accordion for agent-created sample', () => {
    const ctx = makeMockCtx();
    handleTrackCreated(
      {
        type: 'track:created',
        timestamp: 0,
        provenance: 'agent',
        payload: {
          sceneId: 's1',
          trackId: 't1',
          displayName: 'Kick',
          kind: 'sample',
        },
      },
      ctx
    );
    expect(ctx.expandSection).toHaveBeenCalledWith('samples');
  });

  it('expands audio accordion for agent-created audio track', () => {
    const ctx = makeMockCtx();
    handleTrackCreated(
      {
        type: 'track:created',
        timestamp: 0,
        provenance: 'agent',
        payload: {
          sceneId: 's1',
          trackId: 't1',
          displayName: 'Vocal',
          kind: 'audio',
        },
      },
      ctx
    );
    expect(ctx.expandSection).toHaveBeenCalledWith('audio');
  });

  it('skips entirely on user provenance', () => {
    const ctx = makeMockCtx();
    handleTrackCreated(
      {
        type: 'track:created',
        timestamp: 0,
        provenance: 'user',
        payload: {
          sceneId: 's1',
          trackId: 't1',
          displayName: 'Bass',
          kind: 'synth',
        },
      },
      ctx
    );
    expect(ctx.expandSection).not.toHaveBeenCalled();
    expect(ctx.focusTrack).not.toHaveBeenCalled();
  });
});

describe('handleTrackDeleted', () => {
  it('toasts on agent', () => {
    const ctx = makeMockCtx();
    handleTrackDeleted(
      { type: 'track:deleted', timestamp: 0, provenance: 'agent', payload: { trackId: 't1' } },
      ctx
    );
    expect(ctx.toast).toHaveBeenCalled();
  });

  it('skips on user', () => {
    const ctx = makeMockCtx();
    handleTrackDeleted(
      { type: 'track:deleted', timestamp: 0, provenance: 'user', payload: { trackId: 't1' } },
      ctx
    );
    expect(ctx.toast).not.toHaveBeenCalled();
  });
});

describe('volume / pan / mute / solo / rename handlers', () => {
  it.each([
    ['volume', handleTrackVolumeChanged, { trackId: 't1', volume: 0.5 }, 'track:volume-changed'],
    ['pan', handleTrackPanChanged, { trackId: 't1', pan: 0 }, 'track:pan-changed'],
    ['mute', handleTrackMuteChanged, { trackId: 't1', muted: true }, 'track:mute-changed'],
    ['solo', handleTrackSoloChanged, { trackId: 't1', soloed: true }, 'track:solo-changed'],
    ['rename', handleTrackRenamed, { trackId: 't1', displayName: 'New' }, 'track:renamed'],
  ] as const)(
    '%s focuses track on agent provenance',
    (_name, handler, payload, type) => {
      const ctx = makeMockCtx();
      handler(
        // @ts-expect-error — discriminated-union narrowing tested via types in main module
        { type, timestamp: 0, provenance: 'agent', payload },
        ctx
      );
      expect(ctx.focusTrack).toHaveBeenCalledWith('t1');
    }
  );

  it.each([
    ['volume', handleTrackVolumeChanged, { trackId: 't1', volume: 0.5 }, 'track:volume-changed'],
    ['pan', handleTrackPanChanged, { trackId: 't1', pan: 0 }, 'track:pan-changed'],
  ] as const)(
    '%s does NOT focus on user provenance',
    (_name, handler, payload, type) => {
      const ctx = makeMockCtx();
      handler(
        // @ts-expect-error — discriminated-union narrowing tested via types
        { type, timestamp: 0, provenance: 'user', payload },
        ctx
      );
      expect(ctx.focusTrack).not.toHaveBeenCalled();
    }
  );
});

describe('handleTrackInstrumentChanged', () => {
  it('focuses track with pulse on agent', () => {
    const ctx = makeMockCtx();
    handleTrackInstrumentChanged(
      {
        type: 'track:instrument-changed',
        timestamp: 0,
        provenance: 'agent',
        payload: { trackId: 't1', instrumentName: 'Surge XT' },
      },
      ctx
    );
    expect(ctx.focusTrack).toHaveBeenCalledWith('t1', { pulse: true });
  });
});

describe('handleTrackFxChanged', () => {
  it('pulses FX toggle on agent', () => {
    const ctx = makeMockCtx();
    handleTrackFxChanged(
      {
        type: 'track:fx-changed',
        timestamp: 0,
        provenance: 'agent',
        payload: { trackId: 't1', category: 'reverb', enabled: true },
      },
      ctx
    );
    expect(ctx.pulseFx).toHaveBeenCalledWith('t1', 'reverb');
  });

  it('skips on user', () => {
    const ctx = makeMockCtx();
    handleTrackFxChanged(
      {
        type: 'track:fx-changed',
        timestamp: 0,
        provenance: 'user',
        payload: { trackId: 't1', category: 'reverb', enabled: true },
      },
      ctx
    );
    expect(ctx.pulseFx).not.toHaveBeenCalled();
  });
});

describe('handleTrackFxChainLoaded', () => {
  it('focuses track with pulse on agent', () => {
    const ctx = makeMockCtx();
    handleTrackFxChainLoaded(
      {
        type: 'track:fx-chain-loaded',
        timestamp: 0,
        provenance: 'agent',
        payload: { trackId: 't1', chainPath: '/p' },
      },
      ctx
    );
    expect(ctx.focusTrack).toHaveBeenCalledWith('t1', { pulse: true });
  });
});

describe('handleTrackMidiGenerated', () => {
  it('focuses track on agent', () => {
    const ctx = makeMockCtx();
    handleTrackMidiGenerated(
      {
        type: 'track:midi-generated',
        timestamp: 0,
        provenance: 'agent',
        payload: { trackId: 't1', noteCount: 12 },
      },
      ctx
    );
    expect(ctx.focusTrack).toHaveBeenCalledWith('t1');
  });
});
