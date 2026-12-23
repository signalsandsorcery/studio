/**
 * @jest-environment node
 *
 * S-333 (the app half of S-241): a deck Play the engine refuses never fails loudly or sticks.
 *  - deck.play / performanceDeck.play refused because a scene render runs (RENDER_IN_PROGRESS) or a plugin holds
 *    the engine (ENGINE_BUSY_*) → a calm, typed refusal (TRANSITION_RENDER_IN_PROGRESS, which DeckContext shows as
 *    an info notice / ENGINE_BUSY_PLUGIN_LOADING), never a raw red "Playback Failed";
 *  - transport.play refused AFTER deck.play started the deck → that deck is stopped, marked stopped and the
 *    operation ends at once: no 15 s wait for audio that cannot start, no Play button stuck on "playing";
 *  - a scene render in flight (one holding no render lock: a scene export, an audition preview…) refuses the Play
 *    BEFORE prepareForPlayback, so the playing deck is never stopped or muted for a Play that cannot start — proven
 *    with the real engine bridge: its scene.renderOnly is counted while the reply is outstanding.
 * The real runDeckPlay and DeckOperationManager; the engine and the rule engine are fakes.
 */
import type { BridgeResult } from '../../audio-engine/bridge-interface';

jest.mock('electron', () => ({ ipcMain: { handle: jest.fn(), on: jest.fn() } }));

jest.mock('../services/transition-render-lock', () => ({
  isTransitionRenderInProgress: () => false,
  getActiveRenderKind: () => null,
  describeActiveRender: () => 'Transition render in progress',
  getTransitionRenderLock: () => ({ getActiveKind: () => null }),
  yieldBackgroundRender: async () => true,
}));

type Reply = BridgeResult<unknown>;
const ok = (data: unknown = { success: true }): Reply => ({ ok: true, data });
const RENDER_REFUSED: Reply = {
  ok: false,
  error: 'deck.play is refused while an offline render runs',
  errorCode: 'RENDER_IN_PROGRESS',
};
const PLUGIN_BUSY: Reply = {
  ok: false,
  error: 'Engine busy: a plugin is loading',
  errorCode: 'ENGINE_BUSY_PLUGIN_LOADING',
  retryable: true,
};

const mockEngine = {
  transportIsGraphReady: jest.fn(async (): Promise<Reply> => ok({ graphReady: true })),
  deckPlay: jest.fn(async (): Promise<Reply> => ok()),
  transportPlay: jest.fn(async (): Promise<Reply> => ok()),
  deckStop: jest.fn(async (): Promise<Reply> => ok()),
  transportGetState: jest.fn(async (): Promise<Reply> => ok({ isPlaying: false, position: 0 })),
  deckGetState: jest.fn(async (): Promise<Reply> => ok({ state: { isPlaying: false } })),
  getSceneList: jest.fn(async (): Promise<Reply> => ok([])),
  performanceDeckPlay: jest.fn(async (): Promise<Reply> => ok({ success: true })),
};
const mockGetEngineForTransport = jest.fn(async () => mockEngine);
/** S-333: the refused-transport rollback stops the deck the way Stop does (deck-stop-service). */
const mockStopDeck = jest.fn(async (): Promise<{ success: boolean; error?: string }> => ({ success: true }));
jest.mock('../services/deck-stop-service', () => ({
  stopDeck: (...a: unknown[]) => mockStopDeck(...(a as [])),
  stopAllDecks: jest.fn(async () => ({ success: true })),
}));
jest.mock('../ipc-handlers/engine-access', () => ({
  getEngineForTransport: () => mockGetEngineForTransport(),
}));
jest.mock('../../audio-engine/engine-client', () => {
  const actual = jest.requireActual<typeof import('../../audio-engine/engine-client')>('../../audio-engine/engine-client');
  return { ...actual, getSharedEngine: jest.fn(async () => mockEngine), onSharedEngineEvent: jest.fn(() => () => undefined) };
});
jest.mock('../ipc-handlers/loop-bars-sync', () => ({
  applyTransportLoopWindow: jest.fn(async () => undefined),
  syncDeckLoopBarsToScene: jest.fn(async () => undefined),
}));
jest.mock('../services/engine-load-guard', () => ({
  checkPlaybackReady: () => ({ ready: true }),
  waitForPlaybackReady: async () => ({ ready: true }),
}));
jest.mock('../setup-handlers', () => ({
  getTrackLoadingState: () => ({ isLoading: false, promise: null }),
  getActiveSceneLoadingState: () => ({ sceneId: null, promise: null }),
}));

const mockRules = {
  prepareForPlayback: jest.fn(async () => ({ success: true, stoppedDecks: [] as string[] })),
  setActiveContent: jest.fn(async () => undefined),
  getActiveContent: jest.fn(() => null),
  syncPlayingState: jest.fn(),
  arrangementTakeoverCount: jest.fn(() => 0),
};
jest.mock('../services/playback-rule-engine', () => ({ getPlaybackRuleEngine: () => mockRules }));

import { EngineClient } from '../../audio-engine/engine-client';
import { isSceneRenderInFlight, noteSceneRenderStarted, resetSceneRenderActivityForTests } from '../../audio-engine/scene-render-activity';
import { calmStartRefusal, PLUGIN_BUSY_REFUSED_MESSAGE, RENDER_REFUSED_MESSAGE, runDeckPlay } from '../ipc-handlers/deck';
import { getDeckOperationManager, resetDeckOperationManager } from '../services/deck-operation-manager';
import { ENGINE_BUSY_HANDOFF, HANDOFF_BUSY_REFUSED_MESSAGE } from '../../audio-engine/engine-busy';

beforeEach(() => {
  jest.clearAllMocks();
  resetDeckOperationManager();
  resetSceneRenderActivityForTests();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
  resetDeckOperationManager();
  resetSceneRenderActivityForTests();
});

describe('calmStartRefusal', () => {
  it('a render running → the calm render code; a plugin loading → ENGINE_BUSY_PLUGIN_LOADING; anything else → null', () => {
    expect(calmStartRefusal(RENDER_REFUSED)).toEqual({ success: false, error: RENDER_REFUSED_MESSAGE, code: 'TRANSITION_RENDER_IN_PROGRESS' });
    expect(calmStartRefusal(PLUGIN_BUSY)).toEqual({ success: false, error: PLUGIN_BUSY_REFUSED_MESSAGE, code: 'ENGINE_BUSY_PLUGIN_LOADING' });
    expect(calmStartRefusal({ ok: false, error: 'boom' })).toBeNull();
    expect(calmStartRefusal({ ok: false, error: 'Request timeout', errorCode: 'RPC_TIMEOUT' })).toBeNull();
  });

  it('S-675: the engine core\'s playback handoff (ENGINE_BUSY, details.why "handoff") is not "a plugin is loading"', () => {
    const handoff: Reply = { ok: false, error: 'deck.play refused: a playback handoff is under way; retry', errorCode: 'ENGINE_BUSY', details: { retryable: true, details: { why: 'handoff' } } };
    expect(calmStartRefusal(handoff)).toEqual({ success: false, error: HANDOFF_BUSY_REFUSED_MESSAGE, code: ENGINE_BUSY_HANDOFF });
    // Any other busy refusal (the legacy engine's, D-418) keeps the plugin words.
    expect(calmStartRefusal({ ok: false, error: 'busy', errorCode: 'ENGINE_BUSY', retryable: true })).toEqual({ success: false, error: PLUGIN_BUSY_REFUSED_MESSAGE, code: 'ENGINE_BUSY_PLUGIN_LOADING' });
  });
});

describe('loop-a: deck.play refused', () => {
  it('a render running: the calm render code, the transport never started, the operation ended', async () => {
    mockEngine.deckPlay.mockResolvedValueOnce(RENDER_REFUSED);
    const reply = await runDeckPlay({ deckId: 'loop-a' });
    expect(reply).toEqual({ success: false, error: RENDER_REFUSED_MESSAGE, code: 'TRANSITION_RENDER_IN_PROGRESS' });
    expect(mockEngine.transportPlay).not.toHaveBeenCalled();
    expect(getDeckOperationManager().getState('loop-a')).toBe('idle');
  });

  it('a plugin loading: ENGINE_BUSY_PLUGIN_LOADING (no raw red error)', async () => {
    mockEngine.deckPlay.mockResolvedValueOnce(PLUGIN_BUSY);
    const reply = await runDeckPlay({ deckId: 'loop-a' });
    expect(reply).toEqual({ success: false, error: PLUGIN_BUSY_REFUSED_MESSAGE, code: 'ENGINE_BUSY_PLUGIN_LOADING' });
    expect(getDeckOperationManager().getState('loop-a')).toBe('idle');
  });

  it('any other failure keeps its raw error, as before (regression guard)', async () => {
    mockEngine.deckPlay.mockResolvedValueOnce({ ok: false, error: 'deck not found' });
    expect(await runDeckPlay({ deckId: 'loop-a' })).toEqual({ success: false, error: 'deck not found' });
  });
});

describe('loop-a: deck.play ok, transport.play refused', () => {
  it.each([
    ['a render running', RENDER_REFUSED, 'TRANSITION_RENDER_IN_PROGRESS'],
    ['a plugin loading', PLUGIN_BUSY, 'ENGINE_BUSY_PLUGIN_LOADING'],
  ])('%s: the deck is stopped and marked stopped at once — no 15 s wait, the button never sticks', async (_label: string, refusal: Reply, code: string) => {
    mockEngine.transportPlay.mockResolvedValueOnce(refusal);
    const t0 = Date.now();
    const reply = await runDeckPlay({ deckId: 'loop-a' });
    expect(Date.now() - t0).toBeLessThan(14_000); // less than the wait, on however busy a computer
    expect(reply).toMatchObject({ success: false, code });
    expect(mockEngine.deckPlay).toHaveBeenCalledWith('loop-a');
    expect(mockStopDeck).toHaveBeenCalledWith('loop-a', 'system'); // the Stop button's path, this deck only
    expect(mockStopDeck).toHaveBeenCalledTimes(1);
    expect(mockRules.syncPlayingState).toHaveBeenCalledWith('loop-a', false);
    expect(mockRules.syncPlayingState).not.toHaveBeenCalledWith('loop-a', true);
    expect(mockEngine.transportGetState).not.toHaveBeenCalled(); // the playback-confirm poll never ran
    expect(getDeckOperationManager().getState('loop-a')).toBe('idle');
    expect(getDeckOperationManager().isAnyPlayStarting()).toBe(false);
  }, 20_000);

  it('a stop that fails still ends the operation (the reply stays calm)', async () => {
    mockEngine.transportPlay.mockResolvedValueOnce(RENDER_REFUSED);
    mockStopDeck.mockResolvedValueOnce({ success: false, error: 'socket closed' });
    const reply = await runDeckPlay({ deckId: 'loop-a' });
    expect(reply).toMatchObject({ success: false, code: 'TRANSITION_RENDER_IN_PROGRESS' });
    expect(mockRules.syncPlayingState).toHaveBeenCalledWith('loop-a', false);
    expect(getDeckOperationManager().getState('loop-a')).toBe('idle');
  });
});

describe('D-674: Deck B (loop-b) is retired', () => {
  it('a loop-b Play is refused with DECK_B_RETIRED before any gate, engine call or rule-engine step', async () => {
    expect(await runDeckPlay({ deckId: 'loop-b' })).toMatchObject({ success: false, code: 'DECK_B_RETIRED' });
    expect(mockRules.prepareForPlayback).not.toHaveBeenCalled();
    expect(mockGetEngineForTransport).not.toHaveBeenCalled();
    expect(mockEngine.performanceDeckPlay).not.toHaveBeenCalled();
    expect(getDeckOperationManager().getState('loop-b')).toBe('idle');
  });
});

describe('a scene render in flight refuses the Play before anything is stopped', () => {
  /** The real bridge: its scene.renderOnly stays outstanding until `finish()`. */
  function renderingBridge(): { engine: EngineClient; finish: () => void } {
    const engine = new EngineClient();
    let finish: () => void = () => undefined;
    (engine as unknown as { sendRequest: (m: string) => Promise<unknown> }).sendRequest = (method: string): Promise<unknown> =>
      method === 'scene.renderOnly'
        ? new Promise((resolve) => {
            finish = (): void => resolve({ result: { success: true, filePath: '/x.wav' } });
          })
        : Promise.resolve({ result: {} });
    return { engine, finish: () => finish() };
  }

  it.each(['loop-a'])('%s: refused calm while an (unlocked) scene export renders; plays once it finished', async (deckId: string) => {
    const { engine, finish } = renderingBridge();
    const render = engine.sceneRenderOnly('scene-7'); // e.g. audio:exportScene — no render lock held
    await Promise.resolve();
    expect(isSceneRenderInFlight()).toBe(true);

    const refused = await runDeckPlay({ deckId });
    expect(refused).toEqual({ success: false, error: RENDER_REFUSED_MESSAGE, code: 'TRANSITION_RENDER_IN_PROGRESS' });
    expect(mockRules.prepareForPlayback).not.toHaveBeenCalled(); // the playing deck is untouched
    expect(mockGetEngineForTransport).not.toHaveBeenCalled();
    expect(mockEngine.deckPlay).not.toHaveBeenCalled();
    expect(mockEngine.performanceDeckPlay).not.toHaveBeenCalled();
    expect(getDeckOperationManager().getState(deckId as 'loop-a' | 'loop-b')).toBe('idle');

    finish();
    await render;
    expect(isSceneRenderInFlight()).toBe(false);
    mockEngine.deckPlay.mockResolvedValueOnce({ ok: false, error: 'stop here' }); // past the gate: enough
    await runDeckPlay({ deckId });
    expect(mockRules.prepareForPlayback).toHaveBeenCalledTimes(1);
    expect(mockEngine.deckPlay).toHaveBeenCalledTimes(1);
  });

  it('a counted render that ended (also by an error) never blocks a later Play', async () => {
    const done = noteSceneRenderStarted();
    done();
    done(); // a second call is a no-op
    expect(isSceneRenderInFlight()).toBe(false);
    mockEngine.deckPlay.mockResolvedValueOnce({ ok: false, error: 'stop here' });
    await runDeckPlay({ deckId: 'loop-a' });
    expect(mockRules.prepareForPlayback).toHaveBeenCalledTimes(1);
  });
});
