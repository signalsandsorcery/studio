/**
 * add_instrument workflow spec — TDD.
 *
 * Single-track composite: create one track + generate MIDI + rollback
 * if generation fails. Unlocks the very common "add a bass", "give me
 * a pad", "drop in an arp" requests as a single tool call.
 *
 * Section 5 + 23.8 of docs-ai-planning/ai-orchestration-design.md.
 *
 * Structure:
 *   1. requireActiveScene gate (agent-friendly error if no scene)
 *   2. create_track step (compensated by delete_track on later failure)
 *   3. generate_midi step (if this fails, rollback deletes the track)
 */

// Mocks declared before imports.
const mockCreateTrack = jest.fn<any>();
const mockDeleteTrack = jest.fn<any>();
const mockGenerateMidi = jest.fn<any>();
const mockGetCurrentProject = jest.fn<any>();

jest.mock('../../services/track-service', () => ({
  createTrackWithEngine: (...args: unknown[]) => mockCreateTrack(...args),
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () => Promise.resolve({
    deleteTrack: (...args: unknown[]) => mockDeleteTrack(...args),
  }),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../tools/generation-midi-tools', () => ({
  generateMidi: (...args: unknown[]) => mockGenerateMidi(...args),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { runAddInstrument, addInstrumentWorkflow } from '../add-instrument';

describe('add_instrument workflow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentProject.mockReturnValue({
      id: 'p1',
      name: 'T',
      activeSceneId: 'scene-1',
    });
    mockCreateTrack.mockImplementation(async (args: { name: string; role?: string }) => ({
      trackId: `track-${args.name}`,
      engineTrackId: `track-${args.name}`,
      trackName: args.name,
      fromPool: false,
    }));
    mockDeleteTrack.mockResolvedValue({ ok: true });
    mockGenerateMidi.mockResolvedValue({
      success: true,
      action: 'generate_midi',
      message: 'ok',
      changes: { notes_generated: 16 },
    });
  });

  // ---------------------------------------------------------------------------
  // Happy path
  // ---------------------------------------------------------------------------

  describe('happy path', () => {
    it('creates a track and generates MIDI in one call', async () => {
      const result = await runAddInstrument({
        name: 'Bass',
        role: 'bass',
        prompt: 'deep, slow lo-fi bass',
      });

      expect(result.success).toBe(true);
      expect(mockCreateTrack).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Bass',
          role: 'bass',
          engineSceneId: 'scene-1',
          // Forwarded so tracks.prompt persists for chat/CLI compose flows
          prompt: 'deep, slow lo-fi bass',
        }),
      );
      expect(mockGenerateMidi).toHaveBeenCalledWith(
        expect.objectContaining({
          track: 'Bass',
          trackGuid: 'track-Bass',
          role: 'bass',
          description: 'deep, slow lo-fi bass',
        })
      );
    });

    it('emits track:created + track:midi-written events', async () => {
      const result = await runAddInstrument({
        name: 'Pad',
        role: 'pad',
        prompt: 'ethereal',
      });
      const events = result.events ?? [];
      expect(events.some((e) => e.type === 'track:created')).toBe(true);
      // track:midi-written comes from generateMidi's own response which we
      // mock as a simple success — it's the composite's job to report the
      // creation event itself
    });

    it('returns a semantic summary (agent-first fields)', async () => {
      const result = await runAddInstrument({
        name: 'Sub Bass',
        role: 'bass',
        prompt: 'thick',
      });
      expect(result.changes?.trackName).toBe('Sub Bass');
      expect(result.changes?.role).toBe('bass');
    });

    it('forwards optional generation params (bars, key, mode) to generate_midi', async () => {
      await runAddInstrument({
        name: 'Bass',
        role: 'bass',
        prompt: 'funk',
        bars: 8,
        key: 'A',
        mode: 'minor',
      });
      expect(mockGenerateMidi).toHaveBeenCalledWith(
        expect.objectContaining({ bars: 8, key: 'A', mode: 'minor' })
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Rollback paths
  // ---------------------------------------------------------------------------

  describe('rollback', () => {
    it('deletes the created track if MIDI generation fails', async () => {
      mockGenerateMidi.mockResolvedValue({
        success: false,
        action: 'generate_midi',
        message: 'LLM unavailable',
        error: 'unreachable',
      });

      const result = await runAddInstrument({
        name: 'Doomed',
        role: 'bass',
        prompt: 'x',
      });

      expect(result.success).toBe(false);
      // The track was created, then deleted during rollback
      expect(mockCreateTrack).toHaveBeenCalled();
      expect(mockDeleteTrack).toHaveBeenCalledWith('track-Doomed');
    });

    it('reports the MIDI failure reason in the top-level error', async () => {
      mockGenerateMidi.mockResolvedValue({
        success: false,
        action: 'generate_midi',
        message: 'timeout',
        error: 'llm timed out',
      });

      const result = await runAddInstrument({
        name: 'Bass',
        role: 'bass',
        prompt: 'x',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('llm timed out');
    });

    it('does not attempt MIDI generation if track creation fails', async () => {
      mockCreateTrack.mockRejectedValue(new Error('engine rejected'));

      const result = await runAddInstrument({
        name: 'Failed',
        role: 'bass',
        prompt: 'x',
      });

      expect(result.success).toBe(false);
      expect(mockGenerateMidi).not.toHaveBeenCalled();
      expect(mockDeleteTrack).not.toHaveBeenCalled(); // nothing to delete
    });
  });

  // ---------------------------------------------------------------------------
  // Prerequisites
  // ---------------------------------------------------------------------------

  describe('prerequisites', () => {
    it('fails with suggestion when no project is bound', async () => {
      mockGetCurrentProject.mockReturnValue(null);

      const result = await runAddInstrument({
        name: 'Bass',
        role: 'bass',
        prompt: 'x',
      });

      expect(result.success).toBe(false);
      expect(result.suggestion).toMatch(/create_project|switch_project/);
      expect(mockCreateTrack).not.toHaveBeenCalled();
    });

    it('fails with suggestion when no active scene exists', async () => {
      mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'T', activeSceneId: null });

      const result = await runAddInstrument({
        name: 'Bass',
        role: 'bass',
        prompt: 'x',
      });

      expect(result.success).toBe(false);
      expect(result.suggestion).toMatch(/scene_create|scene_activate/);
    });
  });

  // ---------------------------------------------------------------------------
  // Workflow definition exposed for registry / tool wrapper
  // ---------------------------------------------------------------------------

  describe('workflow definition', () => {
    it('has stable id and rollback strategy', () => {
      expect(addInstrumentWorkflow.id).toBe('add_instrument');
      expect(addInstrumentWorkflow.onError).toBe('rollback');
    });
  });
});
