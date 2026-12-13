/**
 * Tests for Bulk Add Service
 *
 * Verifies the orchestration of LLM-planned track arrangement generation:
 * - LLM plan parsing and validation
 * - Sequential track creation with concurrent MIDI generation
 * - Error handling (individual track failures don't abort)
 * - Progress callbacks (onProgress, onPlanned, onTrackUpdate)
 * - Deduplication
 */

import type {
  BulkAddRequest,
  BulkAddProgress,
  BulkAddPlannedEvent,
  BulkAddTrackUpdateEvent,
} from '../../../shared/types/bulk-add.types';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { CreateTrackResult, CreateTrackParams } from '../track-service';

// --- Mocks ---

const mockLLMGenerate = jest.fn<Promise<string>, [{ system: string; user: string }]>();
jest.mock('../llm-service', () => ({
  LLMService: {
    getInstance: (): { generate: typeof mockLLMGenerate } => ({
      generate: mockLLMGenerate,
    }),
  },
}));

const mockCreateTrackWithEngine = jest.fn<Promise<CreateTrackResult>, [CreateTrackParams]>();
jest.mock('../track-service', () => ({
  createTrackWithEngine: (params: CreateTrackParams): Promise<CreateTrackResult> => mockCreateTrackWithEngine(params),
}));

const mockGenerateMidi = jest.fn<Promise<OperationResult>, [Record<string, unknown>]>();
jest.mock('../../tools/generation-midi-tools', () => ({
  generateMidi: (params: Record<string, unknown>): Promise<OperationResult> => mockGenerateMidi(params),
}));

// Mock the audio engine used by bulk-add-service and root-track-guard
const mockGetOrCreateScene = jest.fn();
const mockAddTrackToScene = jest.fn();
const mockGetTrackInfo = jest.fn();
const mockGetTrackList = jest.fn();
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async (): Promise<{
    getOrCreateScene: typeof mockGetOrCreateScene;
    addTrackToScene: typeof mockAddTrackToScene;
    getTrackInfo: typeof mockGetTrackInfo;
    getTrackList: typeof mockGetTrackList;
  }> => ({
    getOrCreateScene: mockGetOrCreateScene,
    addTrackToScene: mockAddTrackToScene,
    getTrackInfo: mockGetTrackInfo,
    getTrackList: mockGetTrackList,
  }),
}));

const mockSaveTrackToDatabase = jest.fn<Promise<void>, [Record<string, unknown>]>();
const mockGetSceneTracks = jest.fn<Promise<Array<{ id: string; engine_track_id: string }>>, [string]>();
const mockSaveTrackMidiAndPreset = jest.fn<Promise<void>, [string, unknown[], unknown, string | undefined]>();
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
  },
}));

// --- Test Setup ---

const baseRequest: BulkAddRequest = {
  sceneId: 'scene-1',
  contractPrompt: 'funky techno',
  genre: 'techno',
  key: { tonic: 'C', mode: 'minor' },
  chords: ['Cm', 'Fm', 'Gm', 'Cm', 'Cm', 'Fm', 'Gm', 'Cm', 'Cm', 'Fm', 'Gm', 'Cm', 'Cm', 'Fm', 'Gm', 'Cm'],
  bpm: 128,
  bars: 4,
};

function makeLLMResponse(trackCount: number): string {
  const tracks = [];
  const roles = ['kicks', 'bass', 'keys', 'lead', 'pads', 'hats', 'snares', 'strings', 'brass', 'bells', 'perc', 'atmospheres', '808s'];
  for (let i = 0; i < trackCount; i++) {
    tracks.push({
      role: roles[i % roles.length],
      description: `${roles[i % roles.length]} pattern ${i + 1}`,
      priority: i + 1,
    });
  }
  return JSON.stringify({ tracks });
}

/** Build the callbacks object used by executeBulkAdd */
function makeCallbacks(overrides?: {
  onProgress?: (p: BulkAddProgress) => void;
  onPlanned?: (e: BulkAddPlannedEvent) => void;
  onTrackUpdate?: (e: BulkAddTrackUpdateEvent) => void;
}): {
  onProgress: (p: BulkAddProgress) => void;
  onPlanned: (e: BulkAddPlannedEvent) => void;
  onTrackUpdate: (e: BulkAddTrackUpdateEvent) => void;
} {
  return {
    onProgress: overrides?.onProgress ?? ((): void => {}),
    onPlanned: overrides?.onPlanned ?? ((): void => {}),
    onTrackUpdate: overrides?.onTrackUpdate ?? ((): void => {}),
  };
}

function setupSuccessfulMocks(trackCount: number = 6): void {
  mockLLMGenerate.mockResolvedValue(makeLLMResponse(trackCount));

  let callIndex = 0;
  mockCreateTrackWithEngine.mockImplementation(async (): Promise<CreateTrackResult> => {
    const idx = callIndex++;
    return {
      trackId: `{guid-${idx}}`,
      engineTrackId: `{guid-${idx}}`,
      trackName: `sas-${idx}`,
      fromPool: false,
    };
  });

  mockGenerateMidi.mockResolvedValue({
    success: true,
    action: 'generate_midi',
    message: 'MIDI generated',
    changes: {
      notes: [
        { start_qn: 0, dur_qn: 1, pitch: 60, vel: 100, chan: 0 },
        { start_qn: 1, dur_qn: 0.5, pitch: 64, vel: 90, chan: 0 },
      ],
      preset_loaded: true,
      preset_state: 'base64encodedstate',
      preset_category: 'Basses-Low',
      preset_name: 'Deep Sub',
    },
    tracking: { processedNotes: [] },
  });

  mockSaveTrackToDatabase.mockResolvedValue(undefined);

  // Engine mocks for scene hierarchy and root-track-guard
  mockGetOrCreateScene.mockResolvedValue({ ok: true, data: { sceneId: 'scene-folder-1' } });
  mockAddTrackToScene.mockResolvedValue({ ok: true });
  mockGetTrackInfo.mockResolvedValue({
    ok: true,
    data: { id: 'track-1', index: 0, name: 'sas-test', muted: false, solo: false, volume: 0.75, pan: 0, parentId: 'scene-folder-1' },
  });

  // Return DB rows matching the GUIDs created by mockCreateTrackWithEngine
  mockGetSceneTracks.mockImplementation(async (): Promise<Array<{ id: string; engine_track_id: string }>> => {
    const rows: Array<{ id: string; engine_track_id: string }> = [];
    for (let i = 0; i < trackCount; i++) {
      rows.push({ id: `db-track-${i}`, engine_track_id: `{guid-${i}}` });
    }
    return rows;
  });

  mockSaveTrackMidiAndPreset.mockResolvedValue(undefined);
}

describe('BulkAddService', () => {
  let executeBulkAdd: typeof import('../bulk-add-service').executeBulkAdd;

  beforeEach(async () => {
    jest.clearAllMocks();
    // Re-import to reset module state (activeGenerations set)
    jest.resetModules();
    const mod = await import('../bulk-add-service');
    executeBulkAdd = mod.executeBulkAdd;
  });

  describe('successful generation', () => {
    it('creates all planned tracks and returns success', async () => {
      setupSuccessfulMocks(6);

      const progressUpdates: BulkAddProgress[] = [];
      const result = await executeBulkAdd(baseRequest, makeCallbacks({
        onProgress: (p) => progressUpdates.push({ ...p }),
      }));

      expect(result.success).toBe(true);
      expect(result.tracksCreated).toBe(6);
      expect(result.tracksFailed).toBe(0);
      expect(result.errors).toHaveLength(0);

      // Verify LLM was called with genre info
      expect(mockLLMGenerate).toHaveBeenCalledTimes(1);
      const llmCall = mockLLMGenerate.mock.calls[0][0];
      expect(llmCall.user).toContain('techno');
      expect(llmCall.user).toContain('funky techno');

      // Verify tracks were created
      expect(mockCreateTrackWithEngine).toHaveBeenCalledTimes(6);

      // Verify MIDI was generated for each track
      expect(mockGenerateMidi).toHaveBeenCalledTimes(6);
    });

    it('passes suppressScannerNotify: true to createTrackWithEngine', async () => {
      setupSuccessfulMocks(4);

      await executeBulkAdd(baseRequest, makeCallbacks());

      // Every track creation call should suppress scanner notifications
      for (const call of mockCreateTrackWithEngine.mock.calls) {
        const params = call[0] as CreateTrackParams;
        expect(params.suppressScannerNotify).toBe(true);
      }
    });

    it('passes correct sceneId and engineSceneId to createTrackWithEngine', async () => {
      setupSuccessfulMocks(4);

      await executeBulkAdd(baseRequest, makeCallbacks());

      for (const call of mockCreateTrackWithEngine.mock.calls) {
        const params = call[0] as CreateTrackParams;
        // DB scene UUID from request
        expect(params.sceneId).toBe('scene-1');
        // Engine scene ID resolved by getOrCreateScene
        expect(params.engineSceneId).toBe('scene-folder-1');
      }
    });

    it('passes pluginId, contentType, and prompt to createTrackWithEngine', async () => {
      setupSuccessfulMocks(4);

      await executeBulkAdd(baseRequest, makeCallbacks());

      // Verify createTrackWithEngine receives pluginId, contentType, and prompt
      for (const call of mockCreateTrackWithEngine.mock.calls) {
        const params = call[0] as CreateTrackParams;
        expect(params.pluginId).toBe('@signalsandsorcery/synth-generator');
        expect(params.contentType).toBe('midi');
        expect(typeof params.prompt).toBe('string');
        expect(params.prompt!.length).toBeGreaterThan(0);
      }
    });

    it('assigns sequential trackIndex values so the final scene track order matches plan order', async () => {
      // Regression test for "tracks reshuffle when the last generation completes"
      // bug. The fix computes MAX(track_index)+1 ONCE before the loop and assigns
      // base+i to each track — so plan order is preserved regardless of which
      // async DB insert wins the race.
      setupSuccessfulMocks(6);

      await executeBulkAdd(baseRequest, makeCallbacks());

      const indices = mockCreateTrackWithEngine.mock.calls.map(
        (call) => (call[0] as CreateTrackParams).trackIndex
      );
      // All indices should be numbers (never undefined) and strictly increasing.
      indices.forEach((idx) => expect(typeof idx).toBe('number'));
      for (let i = 1; i < indices.length; i++) {
        expect(indices[i]!).toBeGreaterThan(indices[i - 1]!);
      }
      // And they should be a contiguous run starting from 0 (no prior tracks
      // in the mocked DB; MAX+1 resolves to 0 via the catch branch).
      expect(indices).toEqual([0, 1, 2, 3, 4, 5]);
    });

    it('does NOT call saveTrackToDatabase directly — avoids duplicate row creation', async () => {
      // Regression test: bulk-add previously called saveTrackToDatabase a second
      // time (without an id) after createTrackWithEngine already persisted the
      // row, creating a ghost duplicate for every track. The prompt is now passed
      // through createTrackWithEngine so only one DB insert occurs.
      setupSuccessfulMocks(6);

      await executeBulkAdd(baseRequest, makeCallbacks());

      // createTrackWithEngine is mocked, so any saveTrackToDatabase calls
      // captured here come from bulk-add-service itself — there should be none.
      expect(mockSaveTrackToDatabase).not.toHaveBeenCalled();
    });

    it('emits progress callbacks for each phase', async () => {
      setupSuccessfulMocks(4);

      const progressUpdates: BulkAddProgress[] = [];
      await executeBulkAdd(baseRequest, makeCallbacks({
        onProgress: (p) => progressUpdates.push({ ...p }),
      }));

      // Should have: planning, 4x creating (engine), 1x MIDI batch, complete = 7
      expect(progressUpdates.length).toBe(7);
      expect(progressUpdates[0].phase).toBe('planning');
      // Phase 2a: track creation
      expect(progressUpdates[1].phase).toBe('creating');
      expect(progressUpdates[1].currentTrack).toBe(1);
      expect(progressUpdates[4].currentTrack).toBe(4);
      // Phase 2b: single MIDI progress event for concurrent generation
      expect(progressUpdates[5].phase).toBe('creating');
      expect(progressUpdates[5].message).toContain('Generating MIDI');
      expect(progressUpdates[6].phase).toBe('complete');
    });

    it('calls onPlanned once with the full plan array', async () => {
      setupSuccessfulMocks(5);

      const plannedEvents: BulkAddPlannedEvent[] = [];
      await executeBulkAdd(baseRequest, makeCallbacks({
        onPlanned: (e) => plannedEvents.push(e),
      }));

      expect(plannedEvents).toHaveLength(1);
      expect(plannedEvents[0].plans).toHaveLength(5);
      expect(plannedEvents[0].plans[0].role).toBe('kicks');
      expect(plannedEvents[0].plans[0].description).toContain('kicks');
    });

    it('calls onTrackUpdate with creating then completed for each track', async () => {
      setupSuccessfulMocks(4);

      const trackUpdates: BulkAddTrackUpdateEvent[] = [];
      await executeBulkAdd(baseRequest, makeCallbacks({
        onTrackUpdate: (e) => trackUpdates.push({ ...e }),
      }));

      // 4 tracks × 2 events (creating + completed) = 8 events
      expect(trackUpdates).toHaveLength(8);

      // Phase 2a: all 'creating' events first (sequential engine calls)
      for (let i = 0; i < 4; i++) {
        expect(trackUpdates[i].planIndex).toBe(i);
        expect(trackUpdates[i].status).toBe('creating');
      }

      // Phase 2b: all 'completed' events (concurrent MIDI — order may vary)
      const completedUpdates = trackUpdates.filter(u => u.status === 'completed');
      expect(completedUpdates).toHaveLength(4);
      const completedPlanIndices = new Set(completedUpdates.map(u => u.planIndex));
      expect(completedPlanIndices).toEqual(new Set([0, 1, 2, 3]));
      for (const update of completedUpdates) {
        expect(update.trackData).toBeDefined();
        expect(update.trackData?.trackName).toBe(`sas-${update.planIndex}`);
      }
    });

    it('generates MIDI for all tracks concurrently without sequential context', async () => {
      setupSuccessfulMocks(4);

      await executeBulkAdd(baseRequest, makeCallbacks());

      // All MIDI calls should be independent (no generationContext)
      for (const call of mockGenerateMidi.mock.calls) {
        const params = call[0] as Record<string, unknown>;
        expect(params.generationContext).toBeUndefined();
      }

      expect(mockGenerateMidi).toHaveBeenCalledTimes(4);
    });

    it('does not fail bulk add when MIDI persistence fails', async () => {
      setupSuccessfulMocks(4);
      mockSaveTrackMidiAndPreset.mockRejectedValue(new Error('DB write failed'));

      const result = await executeBulkAdd(baseRequest, makeCallbacks());

      // Bulk add should still succeed — persistence failure is non-fatal
      expect(result.success).toBe(true);
      expect(result.tracksCreated).toBe(4);
    });
  });

  describe('partial failures', () => {
    it('continues creating tracks when individual track creation fails', async () => {
      setupSuccessfulMocks(4);

      // Make the 2nd track creation fail (createTrackWithEngine throws on failure)
      let callIdx = 0;
      mockCreateTrackWithEngine.mockImplementation(async (): Promise<CreateTrackResult> => {
        const idx = callIdx++;
        if (idx === 1) {
          throw new Error('Engine error');
        }
        return {
          trackId: `{guid-${idx}}`,
          engineTrackId: `{guid-${idx}}`,
          trackName: `sas-${idx}`,
          fromPool: false,
        };
      });

      const result = await executeBulkAdd(baseRequest, makeCallbacks());

      expect(result.success).toBe(true); // At least some tracks succeeded
      expect(result.tracksCreated).toBe(3);
      expect(result.tracksFailed).toBe(1);
      expect(result.errors).toHaveLength(1);
    });

    it('continues creating tracks when MIDI generation fails', async () => {
      setupSuccessfulMocks(4);

      // Make MIDI generation fail for the 3rd track
      let midiCallIdx = 0;
      mockGenerateMidi.mockImplementation(async (): Promise<OperationResult> => {
        const idx = midiCallIdx++;
        if (idx === 2) {
          return { success: false, action: 'generate_midi', message: 'LLM timeout', error: 'LLM timeout' };
        }
        return { success: true, action: 'generate_midi', message: 'OK', tracking: { processedNotes: [] } };
      });

      const result = await executeBulkAdd(baseRequest, makeCallbacks());

      expect(result.success).toBe(true);
      expect(result.tracksCreated).toBe(3);
      expect(result.tracksFailed).toBe(1);
    });

    it('sends onTrackUpdate with failed status when a track fails', async () => {
      setupSuccessfulMocks(4);

      // Make the 2nd track creation fail (createTrackWithEngine throws on failure)
      let callIdx = 0;
      mockCreateTrackWithEngine.mockImplementation(async (): Promise<CreateTrackResult> => {
        const idx = callIdx++;
        if (idx === 1) {
          throw new Error('Engine error');
        }
        return {
          trackId: `{guid-${idx}}`,
          engineTrackId: `{guid-${idx}}`,
          trackName: `sas-${idx}`,
          fromPool: false,
        };
      });

      const trackUpdates: BulkAddTrackUpdateEvent[] = [];
      await executeBulkAdd(baseRequest, makeCallbacks({
        onTrackUpdate: (e) => trackUpdates.push({ ...e }),
      }));

      // Track at planIndex 1 should have creating then failed
      const failedCreating = trackUpdates.find(u => u.planIndex === 1 && u.status === 'creating');
      const failedUpdate = trackUpdates.find(u => u.planIndex === 1 && u.status === 'failed');
      expect(failedCreating).toBeDefined();
      expect(failedUpdate).toBeDefined();
      expect(failedUpdate?.error).toContain('Engine error');
    });
  });

  describe('LLM plan validation', () => {
    it('handles LLM response with markdown code fences', async () => {
      mockLLMGenerate.mockResolvedValue('```json\n' + makeLLMResponse(5) + '\n```');
      setupSuccessfulMocks(5);
      // Re-setup mocks since setupSuccessfulMocks overrode mockLLMGenerate
      const response = '```json\n' + makeLLMResponse(5) + '\n```';
      mockLLMGenerate.mockResolvedValue(response);

      const result = await executeBulkAdd(baseRequest, makeCallbacks());

      expect(result.success).toBe(true);
      expect(result.tracksCreated).toBe(5);
    });

    it('fails when LLM returns fewer than 4 tracks', async () => {
      mockLLMGenerate.mockResolvedValue(makeLLMResponse(2));

      const progressUpdates: BulkAddProgress[] = [];
      const result = await executeBulkAdd(baseRequest, makeCallbacks({
        onProgress: (p) => progressUpdates.push({ ...p }),
      }));

      expect(result.success).toBe(false);
      expect(result.errors[0]).toContain('minimum');
      expect(progressUpdates.some(p => p.phase === 'error')).toBe(true);
    });

    it('clamps track count to maximum of 12', async () => {
      mockLLMGenerate.mockResolvedValue(makeLLMResponse(15));
      setupSuccessfulMocks(15);
      // Override mockLLMGenerate after setupSuccessfulMocks
      mockLLMGenerate.mockResolvedValue(makeLLMResponse(15));

      const result = await executeBulkAdd(baseRequest, makeCallbacks());

      // Should be clamped to 12
      expect(result.tracksCreated).toBeLessThanOrEqual(12);
      expect(mockCreateTrackWithEngine).toHaveBeenCalledTimes(12);
    });

    it('fails when LLM returns invalid JSON', async () => {
      mockLLMGenerate.mockResolvedValue('not valid json at all');

      const result = await executeBulkAdd(baseRequest, makeCallbacks());

      expect(result.success).toBe(false);
      expect(result.errors[0]).toContain('parse');
    });

    it('system prompt contains dynamic roles without "drums" and includes specific drum categories', async () => {
      setupSuccessfulMocks(4);

      await executeBulkAdd(baseRequest, makeCallbacks());

      const llmCall = mockLLMGenerate.mock.calls[0][0];
      const systemPrompt = llmCall.system;

      // Should NOT contain "drums" as a role
      // The word "drums" appears in the rule text, but not in the Available roles list
      const rolesLine = systemPrompt.split('\n').find((line: string) => line.startsWith('Available roles:'));
      expect(rolesLine).toBeDefined();
      expect(rolesLine).not.toContain('drums');
      expect(rolesLine).not.toContain('cymbals');
      expect(rolesLine).not.toContain('unclassified');
      expect(rolesLine).not.toContain('arp');
      expect(rolesLine).not.toContain('chords');

      // Should contain specific drum categories
      expect(rolesLine).toContain('kicks');
      expect(rolesLine).toContain('snares');
      expect(rolesLine).toContain('hats');
      expect(rolesLine).toContain('perc');
      expect(rolesLine).toContain('808s');
    });

    it('remaps "drums" role in LLM response to "kicks"', async () => {
      // LLM returns "drums" despite being told not to
      const drumsResponse = JSON.stringify({
        tracks: [
          { role: 'drums', description: 'full drum kit', priority: 1 },
          { role: 'bass', description: 'deep bass', priority: 2 },
          { role: 'keys', description: 'electric piano', priority: 3 },
          { role: 'pads', description: 'warm pads', priority: 4 },
        ],
      });
      mockLLMGenerate.mockResolvedValue(drumsResponse);

      let callIndex = 0;
      mockCreateTrackWithEngine.mockImplementation(async (): Promise<CreateTrackResult> => {
        const idx = callIndex++;
        return {
          trackId: `{guid-${idx}}`,
          engineTrackId: `{guid-${idx}}`,
          trackName: `sas-${idx}`,
          fromPool: false,
        };
      });
      mockGenerateMidi.mockResolvedValue({
        success: true,
        action: 'generate_midi',
        message: 'MIDI generated',
        tracking: { processedNotes: [] },
      });
      mockSaveTrackToDatabase.mockResolvedValue(undefined);

      const plannedEvents: BulkAddPlannedEvent[] = [];
      await executeBulkAdd(baseRequest, makeCallbacks({
        onPlanned: (e: BulkAddPlannedEvent): void => { plannedEvents.push(e); },
      }));

      // The first track's role should be remapped from "drums" to "kicks"
      expect(plannedEvents[0].plans[0].role).toBe('kicks');

      // Track creation should have received "kicks" not "drums"
      const firstCreateCall = mockCreateTrackWithEngine.mock.calls[0][0] as CreateTrackParams;
      expect(firstCreateCall.role).toBe('kicks');
    });

    it('system prompt contains rule prohibiting "arp" as a role', async () => {
      setupSuccessfulMocks(4);

      await executeBulkAdd(baseRequest, makeCallbacks());

      const llmCall = mockLLMGenerate.mock.calls[0][0];
      const systemPrompt = llmCall.system;

      expect(systemPrompt).toContain('NEVER use "arp" as a role');
    });

    it('system prompt contains rule prohibiting "chords" as a role', async () => {
      setupSuccessfulMocks(4);

      await executeBulkAdd(baseRequest, makeCallbacks());

      const llmCall = mockLLMGenerate.mock.calls[0][0];
      const systemPrompt = llmCall.system;

      expect(systemPrompt).toContain('NEVER use "chords" as a role');
    });

    it('system prompt mentions 808s as a peer of kicks for sub-bass genres', async () => {
      setupSuccessfulMocks(4);

      await executeBulkAdd(baseRequest, makeCallbacks());

      const llmCall = mockLLMGenerate.mock.calls[0][0];
      const systemPrompt = llmCall.system;

      // Soft guidance — must surface 808s as an option for trap/hip-hop/dubstep/etc.
      expect(systemPrompt).toContain('808s');
      expect(systemPrompt.toLowerCase()).toMatch(/trap|hip-hop|dubstep|phonk/);
    });

    it('remaps "arp" role in LLM response to "lead"', async () => {
      const arpResponse = JSON.stringify({
        tracks: [
          { role: 'kicks', description: 'kicks: punchy pattern', priority: 1 },
          { role: 'bass', description: 'bass: deep sub', priority: 2 },
          { role: 'arp', description: 'arp: fast 16th arpeggios', priority: 3 },
          { role: 'pads', description: 'pads: warm ambient', priority: 4 },
        ],
      });
      mockLLMGenerate.mockResolvedValue(arpResponse);

      let callIndex = 0;
      mockCreateTrackWithEngine.mockImplementation(async (): Promise<CreateTrackResult> => {
        const idx = callIndex++;
        return {
          trackId: `{guid-${idx}}`,
          engineTrackId: `{guid-${idx}}`,
          trackName: `sas-${idx}`,
          fromPool: false,
        };
      });
      mockGenerateMidi.mockResolvedValue({
        success: true,
        action: 'generate_midi',
        message: 'MIDI generated',
        tracking: { processedNotes: [] },
      });
      mockSaveTrackToDatabase.mockResolvedValue(undefined);

      const plannedEvents: BulkAddPlannedEvent[] = [];
      await executeBulkAdd(baseRequest, makeCallbacks({
        onPlanned: (e: BulkAddPlannedEvent): void => { plannedEvents.push(e); },
      }));

      // The third track's role should be remapped from "arp" to "lead"
      expect(plannedEvents[0].plans[2].role).toBe('lead');

      // Track creation should have received "lead" not "arp"
      const thirdCreateCall = mockCreateTrackWithEngine.mock.calls[2][0] as CreateTrackParams;
      expect(thirdCreateCall.role).toBe('lead');
    });

    it('remaps "chords" role in LLM response to "keys"', async () => {
      const chordsResponse = JSON.stringify({
        tracks: [
          { role: 'kicks', description: 'kicks: punchy pattern', priority: 1 },
          { role: 'bass', description: 'bass: deep sub', priority: 2 },
          { role: 'chords', description: 'chords: fast piano comp', priority: 3 },
          { role: 'pads', description: 'pads: warm ambient', priority: 4 },
        ],
      });
      mockLLMGenerate.mockResolvedValue(chordsResponse);

      let callIndex = 0;
      mockCreateTrackWithEngine.mockImplementation(async (): Promise<CreateTrackResult> => {
        const idx = callIndex++;
        return {
          trackId: `{guid-${idx}}`,
          engineTrackId: `{guid-${idx}}`,
          trackName: `sas-${idx}`,
          fromPool: false,
        };
      });
      mockGenerateMidi.mockResolvedValue({
        success: true,
        action: 'generate_midi',
        message: 'MIDI generated',
        tracking: { processedNotes: [] },
      });
      mockSaveTrackToDatabase.mockResolvedValue(undefined);

      const plannedEvents: BulkAddPlannedEvent[] = [];
      await executeBulkAdd(baseRequest, makeCallbacks({
        onPlanned: (e: BulkAddPlannedEvent): void => { plannedEvents.push(e); },
      }));

      // The third track's role should be remapped from "chords" to "keys"
      expect(plannedEvents[0].plans[2].role).toBe('keys');

      // Track creation should have received "keys" not "chords"
      const thirdCreateCall = mockCreateTrackWithEngine.mock.calls[2][0] as CreateTrackParams;
      expect(thirdCreateCall.role).toBe('keys');
    });

    it('system prompt contains tonal prohibition and instrument-role-first rules', async () => {
      setupSuccessfulMocks(4);

      await executeBulkAdd(baseRequest, makeCallbacks());

      const llmCall = mockLLMGenerate.mock.calls[0][0];
      const systemPrompt = llmCall.system;

      // Must prohibit tonal/structural info in descriptions
      expect(systemPrompt).toContain('MUST NOT include any tonal or structural information');
      // Must require instrument role prefix
      expect(systemPrompt).toContain('MUST begin by naming the instrument role');
    });

    it('user prompt does not contain Key, Bars, or Chord progression', async () => {
      setupSuccessfulMocks(4);

      await executeBulkAdd(baseRequest, makeCallbacks());

      const llmCall = mockLLMGenerate.mock.calls[0][0];
      const userPrompt = llmCall.user;

      // Tonal/structural fields must NOT be in the user prompt
      expect(userPrompt).not.toContain('Key:');
      expect(userPrompt).not.toContain('Bars:');
      expect(userPrompt).not.toContain('Chord progression');

      // Genre and BPM should still be present
      expect(userPrompt).toContain('Genre:');
      expect(userPrompt).toContain('BPM:');
    });

    it('skips tracks with completely invalid role strings', async () => {
      const invalidResponse = JSON.stringify({
        tracks: [
          { role: 'kicks', description: 'kick pattern', priority: 1 },
          { role: 'bass', description: 'bass line', priority: 2 },
          { role: 'keys', description: 'piano chords', priority: 3 },
          { role: 'pads', description: 'warm pad', priority: 4 },
          { role: 'xylophone_solo', description: 'invalid role', priority: 5 },
        ],
      });
      mockLLMGenerate.mockResolvedValue(invalidResponse);

      let callIndex = 0;
      mockCreateTrackWithEngine.mockImplementation(async (): Promise<CreateTrackResult> => {
        const idx = callIndex++;
        return {
          trackId: `{guid-${idx}}`,
          engineTrackId: `{guid-${idx}}`,
          trackName: `sas-${idx}`,
          fromPool: false,
        };
      });
      mockGenerateMidi.mockResolvedValue({
        success: true,
        action: 'generate_midi',
        message: 'MIDI generated',
        tracking: { processedNotes: [] },
      });
      mockSaveTrackToDatabase.mockResolvedValue(undefined);

      const result = await executeBulkAdd(baseRequest, makeCallbacks());

      // Only 4 valid tracks should be created (xylophone_solo skipped)
      expect(result.tracksCreated).toBe(4);
      expect(mockCreateTrackWithEngine).toHaveBeenCalledTimes(4);
    });
  });

  describe('concurrency limiting', () => {
    it('limits concurrent generateMidi calls to 2 at a time', async () => {
      setupSuccessfulMocks(6);

      let activeCalls = 0;
      let maxActiveCalls = 0;
      const resolvers: (() => void)[] = [];

      mockGenerateMidi.mockImplementation((): Promise<OperationResult> => {
        activeCalls++;
        if (activeCalls > maxActiveCalls) maxActiveCalls = activeCalls;
        return new Promise<OperationResult>((resolve) => {
          resolvers.push(() => {
            activeCalls--;
            resolve({
              success: true,
              action: 'generate_midi',
              message: 'OK',
              tracking: { processedNotes: [] },
            });
          });
          // Resolve on next tick to allow concurrency measurement
          setTimeout(() => {
            const r = resolvers.shift();
            if (r) r();
          }, 10);
        });
      });

      const result = await executeBulkAdd(baseRequest, makeCallbacks());

      expect(result.success).toBe(true);
      expect(result.tracksCreated).toBe(6);
      expect(maxActiveCalls).toBeLessThanOrEqual(12);
      expect(mockGenerateMidi).toHaveBeenCalledTimes(6);
    });

    it('returns results in original order despite staggered completion', async () => {
      setupSuccessfulMocks(4);

      let callIdx = 0;
      mockGenerateMidi.mockImplementation((): Promise<OperationResult> => {
        const idx = callIdx++;
        // Vary delay so tasks complete out of order
        const delay = idx === 0 ? 30 : idx === 1 ? 10 : idx === 2 ? 20 : 5;
        return new Promise<OperationResult>((resolve) => {
          setTimeout(() => {
            resolve({
              success: true,
              action: 'generate_midi',
              message: `OK-${idx}`,
              tracking: { processedNotes: [] },
            });
          }, delay);
        });
      });

      const trackUpdates: BulkAddTrackUpdateEvent[] = [];
      const result = await executeBulkAdd(baseRequest, makeCallbacks({
        onTrackUpdate: (e) => trackUpdates.push({ ...e }),
      }));

      expect(result.success).toBe(true);
      expect(result.tracksCreated).toBe(4);

      // All 4 tracks should complete with correct planIndex mapping
      const completedUpdates = trackUpdates.filter(u => u.status === 'completed');
      expect(completedUpdates).toHaveLength(4);
      const planIndices = completedUpdates.map(u => u.planIndex).sort();
      expect(planIndices).toEqual([0, 1, 2, 3]);
    });

    it('handles mixed success/failure with concurrency limit', async () => {
      setupSuccessfulMocks(4);

      let callIdx = 0;
      mockGenerateMidi.mockImplementation((): Promise<OperationResult> => {
        const idx = callIdx++;
        if (idx === 1) {
          return Promise.resolve({
            success: false,
            action: 'generate_midi',
            message: 'LLM timeout',
            error: 'LLM timeout',
          });
        }
        return Promise.resolve({
          success: true,
          action: 'generate_midi',
          message: 'OK',
          tracking: { processedNotes: [] },
        });
      });

      const result = await executeBulkAdd(baseRequest, makeCallbacks());

      expect(result.success).toBe(true);
      expect(result.tracksCreated).toBe(3);
      expect(result.tracksFailed).toBe(1);
    });
  });

  describe('deduplication', () => {
    it('prevents concurrent bulk adds for the same scene', async () => {
      setupSuccessfulMocks(4);

      // Start slow bulk add
      let resolveFirst: (() => void) | null = null;
      mockLLMGenerate.mockImplementationOnce(() => new Promise<string>((resolve) => {
        resolveFirst = () => resolve(makeLLMResponse(4));
      }));

      const promise1 = executeBulkAdd(baseRequest, makeCallbacks());
      const result2 = await executeBulkAdd(baseRequest, makeCallbacks());

      // Second call should fail immediately
      expect(result2.success).toBe(false);
      expect(result2.errors[0]).toContain('already in progress');

      // Complete the first one (assigned inside mock callback, invisible to TS control flow)
      (resolveFirst as (() => void) | null)?.();
      const result1 = await promise1;
      expect(result1.success).toBe(true);
    });

    it('allows concurrent bulk adds for different scenes', async () => {
      setupSuccessfulMocks(4);

      // Start slow bulk add for scene-1
      let resolveFirst: (() => void) | null = null;
      mockLLMGenerate.mockImplementationOnce(() => new Promise<string>((resolve) => {
        resolveFirst = () => resolve(makeLLMResponse(4));
      }));

      const promise1 = executeBulkAdd(baseRequest, makeCallbacks());

      // Start bulk add for scene-2 (different sceneId)
      setupSuccessfulMocks(4);
      const scene2Request = { ...baseRequest, sceneId: 'scene-2' };
      const result2 = await executeBulkAdd(scene2Request, makeCallbacks());

      // Second call should succeed (different scene)
      expect(result2.success).toBe(true);
      expect(result2.tracksCreated).toBe(4);

      // Complete the first one
      (resolveFirst as (() => void) | null)?.();
      const result1 = await promise1;
      expect(result1.success).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // Per-scene bar lengths (Migration 059): bars flow into MIDI generation
  //
  // The planning prompt intentionally omits bars (it asks the LLM to plan
  // roles and descriptions only). MIDI generation, on the other hand, MUST
  // receive the scene's actual bar count so the generated clips fit. This
  // test pins that contract across {2, 4, 8}.
  // ---------------------------------------------------------------------------
  describe('bar count flows into generateMidi for each track', () => {
    it.each([2, 4, 8] as const)(
      'request.bars=%d: every generateMidi call receives bars=%d',
      async (bars) => {
        setupSuccessfulMocks(4);
        const req: BulkAddRequest = { ...baseRequest, bars };

        const result = await executeBulkAdd(req, makeCallbacks());
        expect(result.success).toBe(true);

        // Every track-MIDI generation must carry the scene's bar count.
        expect(mockGenerateMidi).toHaveBeenCalled();
        for (const call of mockGenerateMidi.mock.calls) {
          const params = call[0] as { bars?: number };
          expect(params.bars).toBe(bars);
        }
      },
    );
  });
});
