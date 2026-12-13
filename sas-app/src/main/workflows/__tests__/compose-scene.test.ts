/**
 * compose_scene workflow spec — TDD style.
 *
 * Section 5 of docs-ai-planning/ai-orchestration-design.md. The composite
 * tool that turns "make me a chill lo-fi beat" into a full populated scene
 * in a single tool call. This is the highest-leverage composite.
 *
 * Behavior:
 *   - Verifies a project is bound (requireProject).
 *   - Creates a scene.
 *   - Creates N tracks (names + roles inferred or supplied).
 *   - Generates MIDI for each track (failure-isolated subagent loop per track).
 *   - Returns partial success if some track MIDI generation failed.
 *   - Full rollback (deletes tracks + scene) if the scene itself or all tracks fail.
 *   - Emits events as each step completes.
 *
 * We mock the engine + DB layer at the boundaries; the workflow's logic
 * itself is the unit under test.
 */

// Mocks must be declared before imports that use them.
const mockCreateScene = jest.fn<any>();
const mockDeleteScene = jest.fn<any>();
const mockCreateTrack = jest.fn<any>();
const mockDeleteTrack = jest.fn<any>();
const mockGenerateMidi = jest.fn<any>();
const mockGetCurrentProject = jest.fn<any>();
const mockSaveContractPrompt = jest.fn<any>();
const mockSaveGenre = jest.fn<any>();
const mockSaveChordProgression = jest.fn<any>();
const mockGetProjectScenes = jest.fn<any>();
const mockGetSceneMusicalContext = jest.fn<any>();
const mockGenerateContractFromPrompt = jest.fn<any>();
const mockEmitComposeProgress = jest.fn<any>();
const mockRegistryGet = jest.fn<any>();

const mockSetSceneBars = jest.fn<(...args: unknown[]) => unknown>();

jest.mock('../../services/scene-service', () => ({
  createSceneWithEngine: (...args: unknown[]) => mockCreateScene(...args),
  deleteSceneWithEngine: (...args: unknown[]) => mockDeleteScene(...args),
  setSceneBars: (...args: unknown[]) => mockSetSceneBars(...args),
  ALLOWED_SCENE_BARS: [2, 4, 8, 16] as const,
}));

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

jest.mock('../../../music-engine/services/contract-prompt-service', () => ({
  generateContractFromPrompt: (...args: unknown[]) => mockGenerateContractFromPrompt(...args),
}));

jest.mock('../../services/plugin-registry', () => ({
  PluginRegistry: {
    getInstance: () => ({
      get: (...args: unknown[]) => mockRegistryGet(...args),
    }),
  },
}));

jest.mock('../../services/plugin-host-impl', () => ({
  PluginHostImpl: class {},
}));

jest.mock('../../tools/generation-midi-tools', () => ({
  generateMidi: (...args: unknown[]) => mockGenerateMidi(...args),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { runComposeScene, composeSceneWorkflow } from '../compose-scene';

describe('compose_scene workflow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Default: a project IS bound
    mockGetCurrentProject.mockReturnValue({
      id: 'project-1',
      name: 'Test',
      activeSceneId: null,
    });
    mockCreateScene.mockResolvedValue({
      dbScene: { id: 'db-scene-1', name: 'Verse' },
      engineSceneId: 'scene-engine-1',
    });
    mockDeleteScene.mockResolvedValue({ success: true, newActiveSceneId: null });
    mockCreateTrack.mockImplementation(async (args: { name: string; role?: string; engineSceneId: string }) => ({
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
    // Default: contract LLM unavailable → workflow falls back to saving
    // just the description as contract_prompt. Tests that care about the
    // happy path override this.
    mockGenerateContractFromPrompt.mockResolvedValue({ success: false, error: 'mocked' });
    mockSaveContractPrompt.mockResolvedValue(true);
    mockSaveGenre.mockResolvedValue(true);
    mockSaveChordProgression.mockResolvedValue(undefined);
    mockGetProjectScenes.mockResolvedValue([]);
    mockGetSceneMusicalContext.mockResolvedValue({ key: null, mode: null, genre: null, chords: null, barsPerChord: null });
    mockSetSceneBars.mockReturnValue({ success: true, bars: 4 });
    // Default: synth-generator plugin not registered, so emits are a no-op.
    mockRegistryGet.mockReturnValue(null);
    mockEmitComposeProgress.mockReset();
  });

  // ---------------------------------------------------------------------------
  // Happy path
  // ---------------------------------------------------------------------------

  describe('happy path', () => {
    it('creates a scene, N tracks, and generates MIDI for each', async () => {
      const result = await runComposeScene({
        description: 'chill lo-fi hip hop beat',
        sceneName: 'Verse',
        tracks: [
          { name: 'Bass', role: 'bass', prompt: 'deep, slow' },
          { name: 'Drums', role: 'drums', prompt: 'laid-back' },
          { name: 'Keys', role: 'chords', prompt: 'jazzy' },
        ],
      });

      expect(result.success).toBe(true);
      expect(mockCreateScene).toHaveBeenCalledWith('Verse');
      expect(mockCreateTrack).toHaveBeenCalledTimes(3);
      expect(mockGenerateMidi).toHaveBeenCalledTimes(3);
    });

    it('emits scene:created and track:created events', async () => {
      const result = await runComposeScene({
        description: 'test',
        sceneName: 'Verse',
        tracks: [{ name: 'Bass', role: 'bass', prompt: 'x' }],
      });

      const events = result.events ?? [];
      expect(events.some((e) => e.type === 'scene:created')).toBe(true);
      expect(events.some((e) => e.type === 'track:created')).toBe(true);
    });

    it('returns a semantic summary in changes (agent-first)', async () => {
      const result = await runComposeScene({
        description: 'test',
        sceneName: 'Verse',
        tracks: [
          { name: 'Bass', role: 'bass', prompt: 'x' },
          { name: 'Drums', role: 'drums', prompt: 'y' },
        ],
      });

      expect(result.changes?.sceneName).toBe('Verse');
      expect(result.changes?.trackNames).toEqual(['Bass', 'Drums']);
    });

    it('forwards each track spec.prompt to createTrackWithEngine so it persists to tracks.prompt', async () => {
      await runComposeScene({
        description: 'chill lo-fi hip hop beat',
        sceneName: 'Verse',
        tracks: [
          { name: 'Bass', role: 'bass', prompt: 'deep, slow walking bassline' },
          { name: 'Drums', role: 'drums', prompt: 'laid-back boom-bap' },
          { name: 'Keys', role: 'chords', prompt: 'jazzy Rhodes voicings' },
        ],
      });

      expect(mockCreateTrack).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ name: 'Bass', prompt: 'deep, slow walking bassline' }),
      );
      expect(mockCreateTrack).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ name: 'Drums', prompt: 'laid-back boom-bap' }),
      );
      expect(mockCreateTrack).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({ name: 'Keys', prompt: 'jazzy Rhodes voicings' }),
      );
    });

    // Regression guard for the unification work
    // (~/.claude/plans/mossy-humming-micali.md). Tracks created by the
    // compose-scene workflow MUST persist `plugin_id` and `content_type`
    // alongside the row, mirroring the GUI's bulk-add path. Without this,
    // adoptSceneTracks() in plugin-host-impl.ts falls back to fragile
    // name-matching on the next scene-switch, and the synth panel can
    // show zero tracks for a freshly-composed scene (the user-reported
    // bug that prompted this fix).
    it('persists plugin_id + content_type on every track so adoptSceneTracks finds them', async () => {
      await runComposeScene({
        description: 'chill lo-fi hip hop beat',
        sceneName: 'Verse',
        tracks: [
          { name: 'Bass', role: 'bass', prompt: 'deep, slow' },
          { name: 'Drums', role: 'drums', prompt: 'laid-back' },
        ],
      });

      expect(mockCreateTrack).toHaveBeenCalledTimes(2);
      for (let i = 1; i <= 2; i++) {
        expect(mockCreateTrack).toHaveBeenNthCalledWith(
          i,
          expect.objectContaining({
            pluginId: '@signalsandsorcery/synth-generator',
            contentType: 'midi',
          }),
        );
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Prerequisite failure
  // ---------------------------------------------------------------------------

  describe('prerequisites', () => {
    it('fails with a suggestion when no project is bound', async () => {
      mockGetCurrentProject.mockReturnValue(null);

      const result = await runComposeScene({
        description: 'test',
        sceneName: 'Verse',
        tracks: [{ name: 'Bass', role: 'bass', prompt: 'x' }],
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('No project bound');
      expect(result.suggestion).toMatch(/create_project|switch_project/);
      expect(mockCreateScene).not.toHaveBeenCalled();
    });

    it('returns a structured `no_project_bound` remediation envelope (not just a string)', async () => {
      mockGetCurrentProject.mockReturnValue(null);

      const result = await runComposeScene({
        description: 'test',
        sceneName: 'Verse',
        tracks: [{ name: 'Bass', role: 'bass', prompt: 'x' }],
      });

      expect(result.remediation).toBeDefined();
      expect(result.remediation?.category).toBe('no_project_bound');
      // The fix string is non-empty and the suggestion mirrors it.
      expect(result.remediation?.fix.length).toBeGreaterThan(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Bar length plumbing — scene loop length distinct from per-track MIDI length
  // ---------------------------------------------------------------------------

  describe('barLength plumbing', () => {
    it('omitting barLength keeps the DB default — setSceneBars is NOT called', async () => {
      await runComposeScene({
        description: 'test',
        sceneName: 'Verse',
        tracks: [{ name: 'Bass', role: 'bass', prompt: 'x' }],
      });

      // Default is 4; we skip the write to keep the no-op off the hot path.
      expect(mockSetSceneBars).not.toHaveBeenCalled();
    });

    it('passing barLength=4 explicitly is treated as the default — still no write', async () => {
      await runComposeScene({
        description: 'test',
        sceneName: 'Verse',
        tracks: [{ name: 'Bass', role: 'bass', prompt: 'x' }],
        barLength: 4,
      });

      expect(mockSetSceneBars).not.toHaveBeenCalled();
    });

    it('passing barLength=2 calls setSceneBars(dbSceneId, 2) BEFORE the contract LLM', async () => {
      await runComposeScene({
        description: 'A 2-bar disco beat',
        sceneName: 'Disco',
        tracks: [{ name: 'Bass', role: 'bass', prompt: 'funky' }],
        barLength: 2,
      });

      expect(mockSetSceneBars).toHaveBeenCalledWith('db-scene-1', 2);
    });

    it('reconciles scene length to effectiveBars when the description names a bar count (R3)', async () => {
      // Description says "16 bars" but barLength defaults to 4. The parsed count
      // (surfaced as result.effectiveBars) must win for the SCENE length too —
      // mirrors the prompt box. No extra LLM call; reuses effectiveBars.
      mockGenerateContractFromPrompt.mockResolvedValueOnce({
        success: true,
        effectiveBars: 16,
        genre: 'techno',
        chords: Array.from({ length: 64 }, () => 'C:maj'),
        parameters: { key: { tonic: 'C', mode: 'major' } },
      });

      await runComposeScene({
        description: '16 bars of techno',
        sceneName: 'Verse',
        tracks: [{ name: 'Bass', role: 'bass', prompt: 'x' }],
        // barLength omitted → defaults to 4; the description's 16 must win.
      });

      expect(mockSetSceneBars).toHaveBeenCalledWith('db-scene-1', 16);
    });

    it('passing barLength=2 forwards 2 (NOT 4) to generateContractFromPrompt as the bars hint', async () => {
      await runComposeScene({
        description: 'A 2-bar disco beat',
        sceneName: 'Disco',
        tracks: [{ name: 'Bass', role: 'bass', prompt: 'funky' }],
        barLength: 2,
      });

      // The contract LLM gets the same bar count as the scene so the
      // chord progression aligns. Pre-fix this was hardcoded to 4.
      const call = mockGenerateContractFromPrompt.mock.calls[0];
      expect(typeof call[0]).toBe('string');
      expect(call[1]).toBe(2);
      // siblingScenes (3rd arg) may be undefined when no scenes are loaded
    });

    it('an invalid barLength is silently ignored at the workflow layer (the tool wrapper rejects)', async () => {
      // A direct workflow call bypassing the tool wrapper might ship a
      // malformed barLength. The workflow falls back to the default
      // rather than crashing — the tool layer is the validation gate.
      await runComposeScene({
        description: 'test',
        sceneName: 'Verse',
        tracks: [{ name: 'Bass', role: 'bass', prompt: 'x' }],
        barLength: 7,  // not in [2,4,8,16]
      });

      // 7 → fall back to 4 → no setSceneBars call.
      expect(mockSetSceneBars).not.toHaveBeenCalled();
      const call = mockGenerateContractFromPrompt.mock.calls[0];
      expect(typeof call[0]).toBe('string');
      expect(call[1]).toBe(4);
    });

    it('returns the effective barLength + sceneId in changes', async () => {
      const result = await runComposeScene({
        description: 'A 2-bar disco beat',
        sceneName: 'Disco',
        tracks: [{ name: 'Bass', role: 'bass', prompt: 'funky' }],
        barLength: 2,
      });

      expect(result.success).toBe(true);
      expect(result.changes?.barLength).toBe(2);
      expect(result.changes?.sceneId).toBe('scene-engine-1');
      expect(result.changes?.dbSceneId).toBe('db-scene-1');
    });

    it('non-fatal: setSceneBars failure does NOT roll back the scene', async () => {
      mockSetSceneBars.mockReturnValueOnce({ success: false, error: 'db locked' });

      const result = await runComposeScene({
        description: 'test',
        sceneName: 'Verse',
        tracks: [{ name: 'Bass', role: 'bass', prompt: 'x' }],
        barLength: 8,
      });

      expect(result.success).toBe(true);
      // Bar length write failed but scene + tracks proceeded.
      expect(mockCreateTrack).toHaveBeenCalledTimes(1);
    });
  });

  // ---------------------------------------------------------------------------
  // Rollback: scene creation fails
  // ---------------------------------------------------------------------------

  describe('rollback — scene creation fails', () => {
    it('fails cleanly with no tracks created', async () => {
      mockCreateScene.mockRejectedValue(new Error('engine offline'));

      const result = await runComposeScene({
        description: 'test',
        sceneName: 'Verse',
        tracks: [{ name: 'Bass', role: 'bass', prompt: 'x' }],
      });

      expect(result.success).toBe(false);
      expect(mockCreateTrack).not.toHaveBeenCalled();
      expect(result.error).toContain('engine offline');
    });
  });

  // ---------------------------------------------------------------------------
  // Rollback: track creation fails — delete scene
  // ---------------------------------------------------------------------------

  describe('rollback — track creation fails', () => {
    it('deletes the scene and any previously-created tracks if a track creation fails', async () => {
      mockCreateTrack
        .mockImplementationOnce(async (args: { name: string }) => ({
          trackId: `track-${args.name}`,
          engineTrackId: `track-${args.name}`,
          trackName: args.name,
          fromPool: false,
        }))
        .mockRejectedValueOnce(new Error('engine rejected second track'));

      const result = await runComposeScene({
        description: 'test',
        sceneName: 'Verse',
        tracks: [
          { name: 'Bass', role: 'bass', prompt: 'a' },
          { name: 'Drums', role: 'drums', prompt: 'b' },
        ],
      });

      expect(result.success).toBe(false);
      // Compensation: the first track was deleted
      expect(mockDeleteTrack).toHaveBeenCalledWith('track-Bass');
      // And the scene was deleted
      expect(mockDeleteScene).toHaveBeenCalledWith('scene-engine-1');
    });
  });

  // ---------------------------------------------------------------------------
  // Failure isolation: MIDI generation partial failure
  // ---------------------------------------------------------------------------

  describe('failure isolation — MIDI generation partial failure', () => {
    it('returns partial success when some tracks generate MIDI and others fail', async () => {
      // Bass succeeds, Drums fails, Keys succeeds
      mockGenerateMidi
        .mockResolvedValueOnce({ success: true, action: 'generate_midi', message: 'ok', changes: { notes_generated: 16 } })
        .mockResolvedValueOnce({ success: false, action: 'generate_midi', message: 'LLM timed out', error: 'timeout' })
        .mockResolvedValueOnce({ success: true, action: 'generate_midi', message: 'ok', changes: { notes_generated: 12 } });

      const result = await runComposeScene({
        description: 'test',
        sceneName: 'Verse',
        tracks: [
          { name: 'Bass', role: 'bass', prompt: 'a' },
          { name: 'Drums', role: 'drums', prompt: 'b' },
          { name: 'Keys', role: 'chords', prompt: 'c' },
        ],
      });

      // All three tracks were CREATED, but one failed MIDI gen.
      expect(mockCreateTrack).toHaveBeenCalledTimes(3);
      // NOT a full rollback — tracks remain with their (maybe partial) MIDI
      expect(mockDeleteTrack).not.toHaveBeenCalled();
      // Partial success envelope
      const changes = result.changes as {
        midiSucceeded: string[];
        midiFailed: Array<{ track: string; error: string }>;
      };
      expect(changes.midiSucceeded).toEqual(['Bass', 'Keys']);
      expect(changes.midiFailed).toHaveLength(1);
      expect(changes.midiFailed[0].track).toBe('Drums');
    });

    it('falls back to full rollback when ALL MIDI generations fail', async () => {
      mockGenerateMidi.mockResolvedValue({
        success: false,
        action: 'generate_midi',
        message: 'LLM unavailable',
        error: 'unreachable',
      });

      const result = await runComposeScene({
        description: 'test',
        sceneName: 'Verse',
        tracks: [
          { name: 'Bass', role: 'bass', prompt: 'a' },
          { name: 'Drums', role: 'drums', prompt: 'b' },
        ],
      });

      expect(result.success).toBe(false);
      // All tracks were attempted, all failed MIDI → rollback deletes everything
      expect(mockDeleteTrack).toHaveBeenCalledWith('track-Bass');
      expect(mockDeleteTrack).toHaveBeenCalledWith('track-Drums');
      expect(mockDeleteScene).toHaveBeenCalled();
    });

    it('aggregates reasons from all MIDI failures into the result error (no raw stack traces)', async () => {
      mockGenerateMidi
        .mockResolvedValueOnce({ success: false, action: 'generate_midi', message: 'timeout', error: 'timeout on bass' })
        .mockResolvedValueOnce({ success: false, action: 'generate_midi', message: 'malformed', error: 'bad notes on drums' });

      const result = await runComposeScene({
        description: 'test',
        sceneName: 'Verse',
        tracks: [
          { name: 'Bass', role: 'bass', prompt: 'a' },
          { name: 'Drums', role: 'drums', prompt: 'b' },
        ],
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('timeout on bass');
      expect(result.error).toContain('bad notes on drums');
    });
  });

  // ---------------------------------------------------------------------------
  // Workflow object is registered
  // ---------------------------------------------------------------------------

  describe('workflow definition', () => {
    it('has a stable id and a rollback error strategy', () => {
      expect(composeSceneWorkflow.id).toBe('compose_scene');
      expect(composeSceneWorkflow.onError).toBe('rollback');
    });
  });

  // ---------------------------------------------------------------------------
  // Contract auto-population (Phase 1 of the panel-tracks-invisible fix)
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // composeProgress emission (Phase 2 — drives the synth panel spinner)
  // ---------------------------------------------------------------------------

  describe('composeProgress emission', () => {
    it('emits planning → generating(creating) → generating(completed)x N → complete when host is registered', async () => {
      mockRegistryGet.mockReturnValue({
        host: { emitComposeProgress: mockEmitComposeProgress },
      });

      await runComposeScene({
        description: 'beat',
        sceneName: 'B',
        tracks: [
          { name: 'Kick', role: 'kicks', prompt: 'k' },
          { name: 'Snare', role: 'snares', prompt: 's' },
        ],
      });

      // First arg is always the dbSceneId; second is the event.
      const phases = mockEmitComposeProgress.mock.calls.map((call: unknown[]) => (call[1] as { phase: string }).phase);
      expect(phases[0]).toBe('planning');
      expect(phases.filter((p: string) => p === 'generating')).toHaveLength(3); // initial + 2 per-track updates
      expect(phases[phases.length - 1]).toBe('complete');

      // First 'generating' has both placeholders status='creating'
      const firstGenerating = mockEmitComposeProgress.mock.calls.find((call: unknown[]) => (call[1] as { phase: string }).phase === 'generating');
      const firstPlaceholders = (firstGenerating![1] as { placeholders: Array<{ status: string }> }).placeholders;
      expect(firstPlaceholders).toHaveLength(2);
      expect(firstPlaceholders.every((p) => p.status === 'creating')).toBe(true);

      // Final 'generating' before 'complete' has both placeholders status='completed'
      const allGenerating = mockEmitComposeProgress.mock.calls.filter((call: unknown[]) => (call[1] as { phase: string }).phase === 'generating');
      const lastGenerating = allGenerating[allGenerating.length - 1];
      const lastPlaceholders = (lastGenerating[1] as { placeholders: Array<{ status: string }> }).placeholders;
      expect(lastPlaceholders.every((p) => p.status === 'completed')).toBe(true);
    });

    it('is a no-op when the synth-generator host is not registered', async () => {
      // Default mockRegistryGet returns null (set in beforeEach)
      const result = await runComposeScene({
        description: 'beat',
        sceneName: 'B',
        tracks: [{ name: 'Kick', role: 'kicks', prompt: 'k' }],
      });

      // Workflow still succeeds; emit was never called.
      expect(result.success).toBe(true);
      expect(mockEmitComposeProgress).not.toHaveBeenCalled();
    });

    it('emits error when all tracks fail MIDI generation (so the spinner clears)', async () => {
      mockRegistryGet.mockReturnValue({
        host: { emitComposeProgress: mockEmitComposeProgress },
      });
      mockGenerateMidi.mockResolvedValue({
        success: false,
        action: 'generate_midi',
        message: 'failed',
        error: 'LLM offline',
      });

      const result = await runComposeScene({
        description: 'beat',
        sceneName: 'B',
        tracks: [{ name: 'Kick', role: 'kicks', prompt: 'k' }],
      });

      expect(result.success).toBe(false);
      const phases = mockEmitComposeProgress.mock.calls.map((call: unknown[]) => (call[1] as { phase: string }).phase);
      expect(phases).toContain('error');
    });
  });
});
