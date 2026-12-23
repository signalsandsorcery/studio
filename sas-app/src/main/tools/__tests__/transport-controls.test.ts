/**
 * Tests for Transport Controls
 *
 * Verifies dsl_play, dsl_stop, dsl_set_tempo, dsl_get_tempo_info.
 * Mocks getSharedEngine.
 */

// Mock the audio engine module
const mockEngine = {
  transportPlay: jest.fn<any>(),
  transportStop: jest.fn<any>(),
  transportGetBPM: jest.fn<any>(),
  transportSetBPM: jest.fn<any>(),
  getSceneInfo: jest.fn<any>(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn<any>().mockResolvedValue(mockEngine),
}));

// S-111: dsl_play plays through the composer Play button's path (runDeckPlay). The mock stands in
// for it and starts the transport, so these tests still see the engine's answer.
const mockRunDeckPlay = jest.fn<any>();
jest.mock('../../ipc-handlers/deck', () => ({
  runDeckPlay: async (req: unknown) => {
    mockRunDeckPlay(req);
    const r = await mockEngine.transportPlay();
    return r?.ok ? { success: true } : { success: false, error: r?.error };
  },
}));

// Mock project-binding-service so the prerequisite check in dsl_play can
// resolve without the DB layer. Individual tests can override the return.
const mockProjectBindingService = {
  getCurrentProject: jest.fn<any>(),
};
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: (...args: unknown[]) => mockProjectBindingService.getCurrentProject(...args),
  },
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { dsl_play, dsl_stop, dsl_set_tempo, dsl_get_tempo_info, transportTools } from '../transport-controls';

describe('Transport Controls', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Default: a project IS bound with an active scene that has tracks
    mockProjectBindingService.getCurrentProject.mockReturnValue({
      id: 'project-1',
      name: 'Test Project',
      activeSceneId: 'scene-1',
    });
    mockEngine.getSceneInfo.mockResolvedValue({
      ok: true,
      data: { trackIds: ['t-1'] },
    });
  });

  // --- transportTools array ---

  it('transportTools has 4 entries', () => {
    expect(transportTools).toHaveLength(4);
    const names = transportTools.map((t) => t.name);
    expect(names).toContain('dsl_play');
    expect(names).toContain('dsl_stop');
    expect(names).toContain('dsl_set_tempo');
    expect(names).toContain('dsl_get_tempo_info');
  });

  // --- dsl_play ---

  describe('dsl_play', () => {
    it('calls engine.transportPlay() and returns success', async () => {
      mockEngine.transportPlay.mockResolvedValue({ ok: true });

      const result = await dsl_play.handler({});

      expect(mockEngine.transportPlay).toHaveBeenCalled();
      expect(result.success).toBe(true);
      expect(result.action).toBe('transport_play');
      // S-111: loop-a with the active scene — what the composer's Play button sends.
      expect(mockRunDeckPlay).toHaveBeenCalledWith({ deckId: 'loop-a', contentId: 'scene-1', contentType: 'scene' });
    });

    it('engine error returns { success: false }', async () => {
      mockEngine.transportPlay.mockResolvedValue({ ok: false, error: 'engine busy' });

      const result = await dsl_play.handler({});

      expect(result.success).toBe(false);
      expect(result.error).toBe('engine busy');
    });

    it('engine throws returns { success: false } with message', async () => {
      mockEngine.transportPlay.mockRejectedValue(new Error('connection lost'));

      const result = await dsl_play.handler({});

      expect(result.success).toBe(false);
      expect(result.error).toBe('connection lost');
    });
  });

  // --- dsl_stop ---

  describe('dsl_stop', () => {
    it('calls engine.transportStop() and returns success', async () => {
      mockEngine.transportStop.mockResolvedValue({ ok: true });

      const result = await dsl_stop.handler({});

      expect(mockEngine.transportStop).toHaveBeenCalled();
      expect(result.success).toBe(true);
      expect(result.action).toBe('transport_stop');
    });

    it('engine error returns { success: false }', async () => {
      mockEngine.transportStop.mockResolvedValue({ ok: false, error: 'failed' });

      const result = await dsl_stop.handler({});

      expect(result.success).toBe(false);
    });
  });

  // --- dsl_set_tempo ---

  describe('dsl_set_tempo', () => {
    it('validates BPM range: rejects < 20', async () => {
      const result = await dsl_set_tempo.handler({ bpm: 10 });

      expect(result.success).toBe(false);
      expect(result.error).toBe('BPM out of range');
      expect(mockEngine.transportSetBPM).not.toHaveBeenCalled();
    });

    it('validates BPM range: rejects > 960', async () => {
      const result = await dsl_set_tempo.handler({ bpm: 1000 });

      expect(result.success).toBe(false);
      expect(result.error).toBe('BPM out of range');
    });

    it('without a tempo, or without a project, nothing is set and the answer says so', async () => {
      expect(await dsl_set_tempo.handler({})).toMatchObject({ success: false, message: expect.stringContaining('none was given') });
      mockProjectBindingService.getCurrentProject.mockReturnValue(null as never);
      expect(await dsl_set_tempo.handler({ bpm: 90 })).toMatchObject({ success: false, message: expect.stringMatching(/project/i) });
      expect(mockEngine.transportSetBPM).not.toHaveBeenCalled();
    });

    it('calls transportGetBPM then transportSetBPM, returns old and new tempo', async () => {
      mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
      mockEngine.transportSetBPM.mockResolvedValue({ ok: true });

      const result = await dsl_set_tempo.handler({ bpm: 140 });

      expect(mockEngine.transportGetBPM).toHaveBeenCalled();
      expect(mockEngine.transportSetBPM).toHaveBeenCalledWith(140);
      expect(result.success).toBe(true);
      expect(result.changes).toEqual({ old_tempo: 120, new_tempo: 140 });
    });

    it('engine set error returns { success: false }', async () => {
      mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
      mockEngine.transportSetBPM.mockResolvedValue({ ok: false, error: 'engine error' });

      const result = await dsl_set_tempo.handler({ bpm: 80 });

      expect(result.success).toBe(false);
    });

    it('falls back to 120 when transportGetBPM fails', async () => {
      mockEngine.transportGetBPM.mockResolvedValue({ ok: false });
      mockEngine.transportSetBPM.mockResolvedValue({ ok: true });

      const result = await dsl_set_tempo.handler({ bpm: 90 });

      expect(result.success).toBe(true);
      expect(result.changes).toEqual({ old_tempo: 120, new_tempo: 90 });
    });
  });

  // --- dsl_get_tempo_info ---

  describe('dsl_get_tempo_info', () => {
    it('returns current BPM from engine', async () => {
      mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 135 });

      const result = await dsl_get_tempo_info.handler({});

      expect(result.success).toBe(true);
      expect(result.changes).toEqual({ bpm: 135 });
      expect(result.message).toContain('135');
    });

    it('engine error returns { success: false }', async () => {
      mockEngine.transportGetBPM.mockResolvedValue({ ok: false, error: 'timeout' });

      const result = await dsl_get_tempo_info.handler({});

      expect(result.success).toBe(false);
    });

    it('engine throws returns { success: false }', async () => {
      mockEngine.transportGetBPM.mockRejectedValue(new Error('disconnected'));

      const result = await dsl_get_tempo_info.handler({});

      expect(result.success).toBe(false);
      expect(result.error).toBe('disconnected');
    });
  });
});
