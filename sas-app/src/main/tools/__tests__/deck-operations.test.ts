/**
 * Tests for deck-operations tools — Phase 2 surface + Phase 3 additions
 * (deck_set_bpm / deck_set_loop_bars; deck_set_volume was retired with Deck B, D-674).
 *
 * Mocks the engine + projectBindingService. Verifies:
 *   - happy paths for play/stop/stop-all/mute/BPM/state on loop-a
 *   - D-674: every loop-b call is refused with DECK_B_RETIRED before anything runs
 *   - deck_play goes through runDeckPlay (S-111: the Play buttons' path); stop dispatches to deckStop
 *   - prereqs: project_bound, transition_not_rendering
 *   - validation_failed remediation on bad deckId / out-of-range BPM
 *   - Phase 3: per-deck BPM deck_busy refusal path,
 *     loop-bars timing-path dispatch + shared loop-bars sync call
 */

const mockGetCurrentProject = jest.fn<any>();
const mockIsTransitionRenderInProgress = jest.fn<any>();

const mockDeckPlay = jest.fn<any>();
const mockDeckStop = jest.fn<any>();
const mockDeckStopAll = jest.fn<any>();
const mockDeckMute = jest.fn<any>();
const mockDeckUnmute = jest.fn<any>();
const mockDeckSetGlobalBPM = jest.fn<any>();
const mockDeckGetState = jest.fn<any>();
const mockPerformanceDeckPlay = jest.fn<any>();
const mockPerformanceDeckStopAndReset = jest.fn<any>();
const mockPerformanceDeckGetState = jest.fn<any>();
const mockPerformanceDeckSetGain = jest.fn<any>();
const mockDeckSetBPM = jest.fn<any>();
const mockDeckSetLoopBars = jest.fn<any>();
const mockClipLauncherIsEnabled = jest.fn<any>();
// S-192: the shared stop (the UI's own) also stops the transport, clears loop-b's queue, reads the
// deck list, mutes the scene and sends a MIDI panic.
const mockTransportStop = jest.fn<any>();
const mockPerformanceDeckClearQueue = jest.fn<any>();
const mockDeckList = jest.fn<any>();
const mockSetSceneMute = jest.fn<any>();
const mockMidiPanic = jest.fn<any>();

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../services/transition-render-lock', () => ({
  isTransitionRenderInProgress: () => mockIsTransitionRenderInProgress(),
}));

// deck-operations imports ALLOWED_SCENE_BARS from scene-service (single
// source of truth for valid bar lengths); mock the module so the heavy
// DB/engine graph behind the real service stays out of this unit test.
jest.mock('../../services/scene-service', () => ({
  ALLOWED_SCENE_BARS: [2, 4, 8, 16],
}));

const mockSyncDeckLoopBarsToScene = jest.fn<any>();
jest.mock('../../ipc-handlers/loop-bars-sync', () => ({
  syncDeckLoopBarsToScene: (...args: unknown[]) =>
    mockSyncDeckLoopBarsToScene(...args),
}));

// S-111: deck_play goes through the Play buttons' path (runDeckPlay), never engine.deckPlay.
const mockRunDeckPlay = jest.fn();
jest.mock('../../ipc-handlers/deck', () => ({
  runDeckPlay: (...args: unknown[]) => mockRunDeckPlay(...args),
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    deckPlay: (...args: unknown[]) => mockDeckPlay(...args),
    deckStop: (...args: unknown[]) => mockDeckStop(...args),
    deckStopAll: (...args: unknown[]) => mockDeckStopAll(...args),
    deckMute: (...args: unknown[]) => mockDeckMute(...args),
    deckUnmute: (...args: unknown[]) => mockDeckUnmute(...args),
    deckSetGlobalBPM: (...args: unknown[]) => mockDeckSetGlobalBPM(...args),
    deckGetState: (...args: unknown[]) => mockDeckGetState(...args),
    performanceDeckPlay: (...args: unknown[]) => mockPerformanceDeckPlay(...args),
    performanceDeckStopAndReset: (...args: unknown[]) =>
      mockPerformanceDeckStopAndReset(...args),
    performanceDeckGetState: (...args: unknown[]) =>
      mockPerformanceDeckGetState(...args),
    performanceDeckSetGain: (...args: unknown[]) =>
      mockPerformanceDeckSetGain(...args),
    deckSetBPM: (...args: unknown[]) => mockDeckSetBPM(...args),
    deckSetLoopBars: (...args: unknown[]) => mockDeckSetLoopBars(...args),
    clipLauncherIsEnabled: (...args: unknown[]) =>
      mockClipLauncherIsEnabled(...args),
    transportStop: (...args: unknown[]) => mockTransportStop(...args),
    performanceDeckClearQueue: (...args: unknown[]) => mockPerformanceDeckClearQueue(...args),
    deckList: (...args: unknown[]) => mockDeckList(...args),
    setSceneMute: (...args: unknown[]) => mockSetSceneMute(...args),
    midiPanic: (...args: unknown[]) => mockMidiPanic(...args),
  }),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { TEMPO_MAX_BPM, TEMPO_MIN_BPM } from '../../../shared/constants/tempo-range';
import {
  deck_play,
  deck_stop,
  deck_stop_all,
  deck_set_mute,
  deck_set_global_bpm,
  deck_get_state,
  sas_deck_snapshot,
  deck_set_bpm,
  deck_set_loop_bars,
  deckTools,
} from '../deck-operations';

const PROJECT = { id: 'p1', name: 'Test', activeSceneId: 's1' };

describe('Deck Tools', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentProject.mockReturnValue(PROJECT);
    mockIsTransitionRenderInProgress.mockReturnValue(false);
    [
      mockDeckPlay,
      mockDeckStop,
      mockDeckStopAll,
      mockDeckMute,
      mockDeckUnmute,
      mockDeckSetGlobalBPM,
      mockDeckGetState,
      mockPerformanceDeckPlay,
      mockPerformanceDeckStopAndReset,
      mockPerformanceDeckGetState,
      mockPerformanceDeckSetGain,
      mockDeckSetBPM,
      mockDeckSetLoopBars,
      mockTransportStop,
      mockPerformanceDeckClearQueue,
      mockSetSceneMute,
      mockMidiPanic,
    ].forEach((m) => m.mockReturnValue({ ok: true }));
    mockPerformanceDeckStopAndReset.mockReturnValue({ ok: true, data: { success: true } });
    mockDeckList.mockReturnValue({ ok: true, data: { decks: [] } });
    // Default: clip-launcher mode OFF (the DeckClock path the UI drives).
    mockClipLauncherIsEnabled.mockReturnValue({ ok: true, data: { enabled: false } });
    mockSyncDeckLoopBarsToScene.mockResolvedValue(undefined);
  });

  it('deckTools registers all 9 surfaces (D-674: deck_set_volume retired)', () => {
    expect(deckTools).toHaveLength(9);
    expect(deckTools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'deck_play',
        'deck_stop',
        'deck_stop_all',
        'deck_set_mute',
        'deck_set_global_bpm',
        'deck_get_state',
        'sas_deck_snapshot',
        'deck_set_bpm',
        'deck_set_loop_bars',
      ]),
    );
  });

  it('Phase 3 tools are project-scoped, deferred, and declare emits', () => {
    expect(deckTools.map((t) => t.name)).not.toContain('deck_set_volume');
    for (const tool of [deck_set_bpm, deck_set_loop_bars]) {
      expect(tool.scope).toBe('project');
      expect(tool.deferLoading).toBe(true);
      expect(tool.emits?.length).toBeGreaterThan(0);
    }
    expect(deck_set_bpm.emits).toEqual(['bpm:changed']);
    expect(deck_set_loop_bars.emits).toEqual(['deck:loop-bars-changed']);
  });

  describe('deck_play', () => {
    beforeEach(() => {
      mockRunDeckPlay.mockReset();
      mockRunDeckPlay.mockImplementation(async () => ({ success: true }));
    });

    it('S-111: plays through the Play buttons\' path (runDeckPlay: prepareForPlayback, gates), never engine.deckPlay', async () => {
      const result = await deck_play.handler({ deckId: 'loop-a' });
      expect(result.success).toBe(true);
      expect(mockRunDeckPlay).toHaveBeenCalledWith({ deckId: 'loop-a' });
      expect(mockDeckPlay).not.toHaveBeenCalled();
      expect(mockPerformanceDeckPlay).not.toHaveBeenCalled();
    });

    it('D-674: loop-b is refused with DECK_B_RETIRED and nothing runs (no play path, no engine)', async () => {
      const result = await deck_play.handler({ deckId: 'loop-b' });
      expect(result).toMatchObject({ success: false, error: 'DECK_B_RETIRED' });
      expect(result.message).toBe('Deck B (the performance deck) is retired (D-674); use loop-a / the scene transport.');
      expect(result.remediation).toMatchObject({ category: 'unsupported_value', retryable: false });
      expect(mockRunDeckPlay).not.toHaveBeenCalled();
      expect(mockPerformanceDeckPlay).not.toHaveBeenCalled();
      expect(mockDeckPlay).not.toHaveBeenCalled();
    });

    it('D-674: the schema allows loop-a only', () => {
      const props = deck_play.inputSchema.properties as Record<string, { enum?: string[] }>;
      expect(props.deckId.enum).toEqual(['loop-a']);
    });

    it('D-674: loop-b is refused before the project gate (no project bound still answers DECK_B_RETIRED)', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const result = await deck_play.handler({ deckId: 'loop-b' });
      expect(result.error).toBe('DECK_B_RETIRED');
    });

    it('S-111: a refusal from the play path is the tool\'s answer (its code)', async () => {
      mockRunDeckPlay.mockImplementation(async () => ({ success: false, error: 'busy', code: 'DECK_BUSY' }));
      const result = await deck_play.handler({ deckId: 'loop-a' });
      expect(result).toMatchObject({ success: false, error: 'DECK_BUSY' });
      expect(result.message).toContain('busy');
    });

    it('S-264c: the arrangement took the output while the deck started — the refusal says why and what to do', async () => {
      mockRunDeckPlay.mockImplementation(async () => ({
        success: false,
        error: 'The arrangement started playing, so this deck did not start.',
        code: 'ARRANGEMENT_TOOK_OUTPUT',
      }));
      const result = await deck_play.handler({ deckId: 'loop-a' });
      expect(result).toMatchObject({ success: false, error: 'ARRANGEMENT_TOOK_OUTPUT' });
      expect(result.remediation).toMatchObject({ cli: 'sas run arrangement_stop', retryable: false });
    });

    it('rejects invalid deckId with validation_failed remediation', async () => {
      const result = await deck_play.handler({ deckId: 'loop-c' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
    });

    it('blocks when a transition render is in progress', async () => {
      mockIsTransitionRenderInProgress.mockReturnValue(true);
      const result = await deck_play.handler({ deckId: 'loop-a' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('transition_render_in_progress');
      expect(mockRunDeckPlay).not.toHaveBeenCalled();
    });

    it('refuses when no project is bound', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const result = await deck_play.handler({ deckId: 'loop-a' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('no_project_bound');
    });
  });

  describe('deck_stop', () => {
    it('D-674: loop-b is refused with DECK_B_RETIRED and nothing is stopped', async () => {
      const result = await deck_stop.handler({ deckId: 'loop-b' });
      expect(result).toMatchObject({ success: false, error: 'DECK_B_RETIRED' });
      expect(mockPerformanceDeckStopAndReset).not.toHaveBeenCalled();
      expect(mockDeckStop).not.toHaveBeenCalled();
    });

    it('routes loop-a to engine.deckStop', async () => {
      const result = await deck_stop.handler({ deckId: 'loop-a' });
      expect(result.success).toBe(true);
      expect(mockDeckStop).toHaveBeenCalledWith('loop-a');
      expect(mockPerformanceDeckStopAndReset).not.toHaveBeenCalled();
    });
  });

  describe('deck_stop_all', () => {
    it('D-674: stops loop-a only (its Stop) and reports loop-a only', async () => {
      const result = await deck_stop_all.handler({});
      expect(result.success).toBe(true);
      expect(mockDeckStop).toHaveBeenCalledWith('loop-a');
      expect(mockPerformanceDeckStopAndReset).not.toHaveBeenCalled();
      expect(result.changes).toEqual({
        stoppedDecks: ['loop-a'],
      });
    });

    it('returns success=false when the loop-a stop fails', async () => {
      mockDeckStop.mockReturnValue({ ok: false, error: 'boom' });
      const result = await deck_stop_all.handler({});
      expect(result.success).toBe(false);
    });
  });

  describe('deck_set_mute', () => {
    it('mutes a deck', async () => {
      const result = await deck_set_mute.handler({ deckId: 'loop-a', muted: true });
      expect(result.success).toBe(true);
      expect(mockDeckMute).toHaveBeenCalledWith('loop-a');
    });

    it('unmutes a deck via deckUnmute', async () => {
      const result = await deck_set_mute.handler({ deckId: 'loop-a', muted: false });
      expect(result.success).toBe(true);
      expect(mockDeckUnmute).toHaveBeenCalledWith('loop-a');
    });

    it('rejects non-boolean muted', async () => {
      const result = await deck_set_mute.handler({ deckId: 'loop-a', muted: 'yes' });
      expect(result.success).toBe(false);
    });

    it('D-674: loop-b is refused with DECK_B_RETIRED and the engine is untouched', async () => {
      const result = await deck_set_mute.handler({ deckId: 'loop-b', muted: true });
      expect(result).toMatchObject({ success: false, error: 'DECK_B_RETIRED' });
      expect(mockDeckMute).not.toHaveBeenCalled();
    });
  });

  describe('deck_set_global_bpm', () => {
    it('sets BPM in range', async () => {
      const result = await deck_set_global_bpm.handler({ bpm: 128 });
      expect(result.success).toBe(true);
      expect(mockDeckSetGlobalBPM).toHaveBeenCalledWith(128);
      expect(result.events).toEqual([
        expect.objectContaining({ type: 'bpm:changed', payload: { bpm: 128 } }),
      ]);
    });

    it('rejects BPM out of range with validation_failed remediation', async () => {
      const result = await deck_set_global_bpm.handler({ bpm: 9999 });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
      expect(mockDeckSetGlobalBPM).not.toHaveBeenCalled();
    });

    it('rejects non-numeric BPM', async () => {
      const result = await deck_set_global_bpm.handler({ bpm: 'fast' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
    });
  });

  describe('deck_get_state', () => {
    it('reads loop-a via deckGetState', async () => {
      mockDeckGetState.mockReturnValue({
        ok: true,
        data: { hasClip: true, playing: false },
      });
      const result = await deck_get_state.handler({ deckId: 'loop-a' });
      expect(result.success).toBe(true);
      // S-921: the playing / queued scenes ride along (stopped: none).
      expect(result.changes).toEqual({
        deckId: 'loop-a',
        state: { hasClip: true, playing: false },
        playingSceneId: null, queuedSceneId: null, playingSceneBars: null, queuedSceneBars: null,
      });
    });

    it('D-674: loop-b is refused with DECK_B_RETIRED (no performanceDeckGetState read)', async () => {
      const result = await deck_get_state.handler({ deckId: 'loop-b' });
      expect(result).toMatchObject({ success: false, error: 'DECK_B_RETIRED' });
      expect(mockPerformanceDeckGetState).not.toHaveBeenCalled();
      expect(mockDeckGetState).not.toHaveBeenCalled();
    });
  });

  describe('sas_deck_snapshot', () => {
    it('D-674: reports loop-a only (no performanceDeckGetState read)', async () => {
      mockDeckGetState.mockReturnValue({ ok: true, data: { playing: false, hasClip: true } });

      const result = await sas_deck_snapshot.handler({});

      expect(result.success).toBe(true);
      expect(mockDeckGetState).toHaveBeenCalledWith('loop-a');
      expect(mockPerformanceDeckGetState).not.toHaveBeenCalled();
      expect(result.changes).toEqual({
        loopA: { state: { playing: false, hasClip: true }, playingSceneId: null, queuedSceneId: null, playingSceneBars: null, queuedSceneBars: null },
      });
    });

    it('a failed loop-a read surfaces as null state + error without failing the call', async () => {
      mockDeckGetState.mockReturnValue({ ok: false, error: 'loop-a not initialized' });

      const result = await sas_deck_snapshot.handler({});

      expect(result.success).toBe(true);
      const changes = result.changes as { loopA: { state: unknown; error?: string } };
      expect(changes.loopA.state).toBeNull();
      expect(changes.loopA.error).toBe('loop-a not initialized');
      expect(Object.keys(changes)).toEqual(['loopA']);
    });

    it('returns prereq chain when no project bound', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const result = await sas_deck_snapshot.handler({});
      expect(result.success).toBe(false);
      expect(result.remediation?.prerequisiteChain).toBeDefined();
    });
  });

  describe('deck_set_bpm', () => {
    it('sets per-deck BPM and emits bpm:changed', async () => {
      const result = await deck_set_bpm.handler({ deck: 'loop-a', bpm: 128 });
      expect(result.success).toBe(true);
      expect(mockDeckSetBPM).toHaveBeenCalledWith('loop-a', 128);
      expect(result.changes).toEqual({ deckId: 'loop-a', bpm: 128 });
      expect(result.events).toEqual([
        expect.objectContaining({ type: 'bpm:changed', payload: { bpm: 128 } }),
      ]);
    });

    it('rejects invalid deck with validation_failed', async () => {
      const result = await deck_set_bpm.handler({ deck: 'loop-c', bpm: 128 });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
      expect(mockDeckSetBPM).not.toHaveBeenCalled();
    });

    // One tempo range for the whole project (shared/constants/tempo-range.ts); the deck no longer has its own 40-220.
    it.each([[TEMPO_MIN_BPM], [39], [221], [TEMPO_MAX_BPM]])('accepts BPM %p, inside the project range', async (bpm) => {
      const result = await deck_set_bpm.handler({ deck: 'loop-a', bpm });
      expect(result.success).toBe(true);
      expect(mockDeckSetBPM).toHaveBeenCalledWith('loop-a', bpm);
    });

    it.each([[TEMPO_MIN_BPM - 1], [TEMPO_MAX_BPM + 1], ['fast']])(
      'rejects out-of-range BPM %p with validation_failed',
      async (bpm) => {
        const result = await deck_set_bpm.handler({ deck: 'loop-a', bpm });
        expect(result.success).toBe(false);
        expect(result.remediation?.category).toBe('validation_failed');
        expect(mockDeckSetBPM).not.toHaveBeenCalled();
      },
    );

    it('maps engine refusal (BPM lock) to deck_busy with nextSteps → deck_set_global_bpm', async () => {
      mockDeckSetBPM.mockReturnValue({ ok: false, error: 'BPM locked while scenes exist' });
      const result = await deck_set_bpm.handler({ deck: 'loop-a', bpm: 120 });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('deck_busy');
      expect(result.remediation?.reason).toContain('BPM locked while scenes exist');
      expect(result.nextSteps?.[0]?.mcp).toEqual({
        tool: 'deck_set_global_bpm',
        args: { bpm: 120 },
      });
    });

    it('surfaces a thrown engine error as a plain failure', async () => {
      mockDeckSetBPM.mockImplementation(() => {
        throw new Error('engine gone');
      });
      const result = await deck_set_bpm.handler({ deck: 'loop-a', bpm: 120 });
      expect(result.success).toBe(false);
      expect(result.error).toBe('engine gone');
    });

    it('D-674: loop-b is refused with DECK_B_RETIRED and the engine is untouched', async () => {
      const result = await deck_set_bpm.handler({ deck: 'loop-b', bpm: 120 });
      expect(result).toMatchObject({ success: false, error: 'DECK_B_RETIRED' });
      expect(mockDeckSetBPM).not.toHaveBeenCalled();
    });

    it('refuses when no project is bound', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const result = await deck_set_bpm.handler({ deck: 'loop-a', bpm: 120 });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('no_project_bound');
    });
  });

  describe('deck_set_loop_bars', () => {
    it('DeckClock path: sets deck loop bars then runs the shared loop-bars sync', async () => {
      const result = await deck_set_loop_bars.handler({ deck: 'loop-a', bars: 8 });
      expect(result.success).toBe(true);
      expect(mockDeckSetLoopBars).toHaveBeenCalledWith('loop-a', 8);
      expect(mockSyncDeckLoopBarsToScene).toHaveBeenCalledWith(
        expect.anything(),
        'loop-a',
        8,
        { resizeTransport: true },
      );
      expect(result.changes).toEqual({ deckId: 'loop-a', bars: 8, mode: 'deck-clock' });
      expect(result.events).toEqual([
        expect.objectContaining({
          type: 'deck:loop-bars-changed',
          payload: { deckId: 'loop-a', bars: 8 },
        }),
      ]);
    });

    it('S-591A: the clip-launcher flag no longer picks a path: the deck clock path runs (the core serves no clipLauncher.setLoopBars)', async () => {
      mockClipLauncherIsEnabled.mockReturnValue({ ok: true, data: { enabled: true } });
      const result = await deck_set_loop_bars.handler({ deck: 'loop-a', bars: 16 });
      expect(result.success).toBe(true);
      expect(mockDeckSetLoopBars).toHaveBeenCalledWith('loop-a', 16);
      expect(mockSyncDeckLoopBarsToScene).toHaveBeenCalledWith(expect.anything(), 'loop-a', 16, { resizeTransport: true });
      expect(mockClipLauncherIsEnabled).not.toHaveBeenCalled();
      expect(result.changes).toEqual({ deckId: 'loop-a', bars: 16, mode: 'deck-clock' });
    });

    it('D-674: loop-b is refused with DECK_B_RETIRED and the engine is untouched', async () => {
      const result = await deck_set_loop_bars.handler({ deck: 'loop-b', bars: 4 });
      expect(result).toMatchObject({ success: false, error: 'DECK_B_RETIRED' });
      expect(mockDeckSetLoopBars).not.toHaveBeenCalled();
      expect(mockClipLauncherIsEnabled).not.toHaveBeenCalled();
    });

    it('rejects bars outside {2,4,8,16} with unsupported_value listing the domain', async () => {
      const result = await deck_set_loop_bars.handler({ deck: 'loop-a', bars: 3 });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('unsupported_value');
      expect(result.remediation?.reason).toContain('2, 4, 8, 16');
      expect(mockDeckSetLoopBars).not.toHaveBeenCalled();
    });

    it('rejects invalid deck with validation_failed', async () => {
      const result = await deck_set_loop_bars.handler({ deck: 'main', bars: 4 });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
    });

    it('surfaces engine failure from the DeckClock path without running the sync', async () => {
      mockDeckSetLoopBars.mockReturnValue({ ok: false, error: 'deck not found' });
      const result = await deck_set_loop_bars.handler({ deck: 'loop-a', bars: 8 });
      expect(result.success).toBe(false);
      expect(result.error).toBe('deck not found');
      expect(mockSyncDeckLoopBarsToScene).not.toHaveBeenCalled();
    });

    it('refuses when no project is bound', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const result = await deck_set_loop_bars.handler({ deck: 'loop-a', bars: 8 });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('no_project_bound');
    });
  });
});
