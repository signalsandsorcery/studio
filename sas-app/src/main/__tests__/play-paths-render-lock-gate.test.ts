/**
 * Stop-the-world regression: EVERY playback-starting path must refuse with
 * TRANSITION_RENDER_IN_PROGRESS while the global render lock is held.
 *
 * The 2026-08-13 review sweep found three ungated paths (its P0/P1 heads):
 *   dsl_play                 — the primary agent "play it" tool
 *   play_scene               — cue-deck workflow (also flips every scene's mute)
 *   render_to_performance    — renders AND starts loop-b (retired with Deck B,
 *                              D-674; play_scene deck='main' now refuses DECK_B_RETIRED)
 * All three could start audio (and mutate mute state) inside a lock-held
 * freeze/transition/arranger-push render window. These tests pin the gate.
 */

const mockIsTransitionRenderInProgress = jest.fn<boolean, []>();
jest.mock('../services/transition-render-lock', () => ({
  isTransitionRenderInProgress: () => mockIsTransitionRenderInProgress(),
  getActiveRenderKind: () => 'transition',
  describeActiveRender: () => 'Transition render in progress',
}));

const mockTransportPlay = jest.fn();
/** S-111: dsl_play / play_scene play through runDeckPlay; it stands in and starts the transport. */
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

// dsl_play's earlier gates — satisfied so the render gate is what's tested.
jest.mock('../tools/lib/prerequisites', () => {
  const actual = jest.requireActual<typeof import('../tools/lib/prerequisites')>(
    '../tools/lib/prerequisites',
  );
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

import { dsl_play } from '../tools/transport-controls';
import { runPlayScene } from '../workflows/play-scene';

beforeEach(() => {
  jest.clearAllMocks();
  mockIsTransitionRenderInProgress.mockReturnValue(true); // lock HELD
});

describe('playback paths refuse while the render lock is held', () => {
  it('dsl_play refuses with TRANSITION_RENDER_IN_PROGRESS and never touches the transport', async () => {
    const result = await dsl_play.handler({});
    expect(result.success).toBe(false);
    expect(result.error).toBe('TRANSITION_RENDER_IN_PROGRESS');
    expect(mockTransportPlay).not.toHaveBeenCalled();
  });

  it('play_scene refuses before flipping any scene mutes or starting the transport', async () => {
    const result = await runPlayScene({});
    expect(result.success).toBe(false);
    expect(result.error).toBe('TRANSITION_RENDER_IN_PROGRESS');
    expect(mockSetSceneMute).not.toHaveBeenCalled();
    expect(mockTransportPlay).not.toHaveBeenCalled();
  });

  it("play_scene deck='main' (Deck B, D-674) refuses DECK_B_RETIRED without reaching the performance deck", async () => {
    const result = await runPlayScene({ deck: 'main' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('DECK_B_RETIRED');
    expect(mockPerformanceDeckPlay).not.toHaveBeenCalled();
    expect(mockTransportPlay).not.toHaveBeenCalled();
  });

  it('dsl_play proceeds normally when the lock is free', async () => {
    mockIsTransitionRenderInProgress.mockReturnValue(false);
    mockTransportPlay.mockResolvedValue({ ok: true });
    const result = await dsl_play.handler({});
    expect(result.success).toBe(true);
    expect(mockTransportPlay).toHaveBeenCalledTimes(1);
  });
});
