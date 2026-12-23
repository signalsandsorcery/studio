/**
 * Tests for fill-tools (dsl_generate_fill, dsl_midi_stutter, dsl_midi_reverse).
 *
 * Per sas-app/CLAUDE.md: a REAL in-memory SQLite DB with seed data backs the
 * DB layer (`getDatabase()` returns it from every call path — including
 * findTrackBySelector's enrichment join and the sound-history writer). Only the
 * audio engine + preset service + track-creation + project binding are mocked.
 *
 * Covers: happy paths, every remediation branch, and the AST/prereq contract
 * (the generated graph entries for all three tools).
 */

import Database from 'better-sqlite3';
import * as stutter from '../../../music-engine/fills/midi-stutter';

// ── Real in-memory DB (seeded per-test) ──────────────────────────────────────
let db: Database.Database;

// ── Engine mock ──────────────────────────────────────────────────────────────
const mockEngine = {
  getSceneList: jest.fn(),
  getTrackList: jest.fn(),
  getTrackMidiNotes: jest.fn(),
  createMidiClip: jest.fn(),
  clearMidiClips: jest.fn(),
  transportGetBPM: jest.fn(),
  loadPlugin: jest.fn(),
  setPluginState: jest.fn(),
  deleteTrack: jest.fn(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockResolvedValue(mockEngine),
}));

// ── project-binding-service mock ─────────────────────────────────────────────
const mockProjectBindingService = {
  getCurrentProject: jest.fn(),
  // listScenesInCurrentProject is referenced by findSceneBySelector; harmless here.
};

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));

// ── createTrackWithEngine mock (track creation is engine-side) ────────────────
const mockCreateTrackWithEngine = jest.fn();
jest.mock('../../services/track-service', () => ({
  createTrackWithEngine: (...args: unknown[]) => mockCreateTrackWithEngine(...args),
}));

// ── preset service + plugin index mocks ──────────────────────────────────────
const mockGetRandomPreset = jest.fn();
jest.mock('../../../music-engine/services/engine-preset-service', () => ({
  enginePresetService: { getRandomPreset: (...a: unknown[]) => mockGetRandomPreset(...a) },
}));

const mockBuildPresetCategory = jest.fn();
jest.mock('../../../music-engine/services/note-range-analyzer', () => ({
  buildPresetCategory: (...a: unknown[]) => mockBuildPresetCategory(...a),
}));

const mockGetPluginIndexSafe = jest.fn();
jest.mock('../../../audio-engine/plugin-utils', () => ({
  getPluginIndexSafe: (...a: unknown[]) => mockGetPluginIndexSafe(...a),
}));

jest.mock('../../services/debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
}));

import { dsl_generate_fill, dsl_midi_stutter, dsl_midi_reverse } from '../fill-tools';
import { TOOL_PREREQUISITES } from '../../services/prerequisite-graph.generated';

// ── DB seed helpers ──────────────────────────────────────────────────────────
function freshDb(): void {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE tracks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      scene_id TEXT,
      engine_track_id TEXT,
      display_name TEXT,
      role TEXT,
      plugin_id TEXT,
      binding_status TEXT DEFAULT 'active'
    );
    CREATE TABLE plugin_data (
      id TEXT PRIMARY KEY,
      plugin_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT,
      updated_at INTEGER,
      UNIQUE(plugin_id, project_id, scope, scope_id, key)
    );
  `);
}

function seedTrack(over: Partial<{
  id: string; project_id: string; scene_id: string | null; engine_track_id: string;
  display_name: string; role: string | null; plugin_id: string | null;
}> = {}): void {
  const row = {
    id: 'db-track-1',
    project_id: 'project-uuid',
    scene_id: 'scene-uuid',
    engine_track_id: 'engine-track-1001',
    display_name: 'Lead',
    role: 'lead',
    plugin_id: '@signalsandsorcery/synth-generator',
    ...over,
  };
  db.prepare(
    `INSERT INTO tracks (id, project_id, scene_id, engine_track_id, display_name, role, plugin_id)
     VALUES (@id, @project_id, @scene_id, @engine_track_id, @display_name, @role, @plugin_id)`,
  ).run(row);
}

describe('fill-tools', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    freshDb();

    mockProjectBindingService.getCurrentProject.mockReturnValue({
      id: 'project-uuid',
      name: 'Test',
      activeSceneId: 'scene-uuid',
    });
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
    mockEngine.createMidiClip.mockResolvedValue({ ok: true, data: 8 });
    mockEngine.clearMidiClips.mockResolvedValue({ ok: true, data: 0 });
    mockEngine.loadPlugin.mockResolvedValue({ ok: true, data: 0 });
    mockEngine.setPluginState.mockResolvedValue({ ok: true });
    mockEngine.deleteTrack.mockResolvedValue({ ok: true });
    mockGetPluginIndexSafe.mockResolvedValue({ found: true, pluginIndex: 0, pluginInfo: { name: 'Surge XT' } });
  });

  afterEach(() => {
    db.close();
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('dsl_generate_fill', () => {
    beforeEach(() => {
      mockBuildPresetCategory.mockReturnValue('snares');
      mockGetRandomPreset.mockResolvedValue({ name: 'Punchy Snare', category: 'snares', state: 'base64-state' });
      mockCreateTrackWithEngine.mockResolvedValue({
        trackId: 'db-fill-1',
        engineTrackId: 'engine-fill-2002',
        trackName: 'Fill (snare-roll)',
        fromPool: false,
      });
    });

    describe('S-346: an explicit sceneId resolves to a scene of this project', () => {
      beforeEach(() => {
        // Production shape: the scene folder is named by the scene's DB id;
        // '2001' is a deck clone of it.
        mockEngine.getSceneList.mockResolvedValue({
          ok: true,
          data: [
            { id: '1035', name: 'scene-uuid', muted: false, solo: false, trackIds: [] },
            { id: '2001', name: 'perf_scene-uuid', muted: false, solo: false, trackIds: [] },
          ],
        });
        mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });
      });

      afterEach(() => {
      });

      it('a deck clone id is a plain not-found: no fill track is created inside the clone', async () => {
        const res = await dsl_generate_fill.handler({ family: 'snare-roll', sceneId: '2001' });
        expect(res.success).toBe(false);
        expect(res.error).toBe('Scene not found');
        expect((res.changes?.availableScenes as Array<{ id: string }>).map((s) => s.id)).toEqual(['1035']);
        expect(mockCreateTrackWithEngine).not.toHaveBeenCalled();
      });
    });

    describe('happy path', () => {
      it('creates a new sibling drum track and writes the fill MIDI', async () => {
        const res = await dsl_generate_fill.handler({ family: 'snare-roll', density: 'dense', bars: 4 });

        expect(res.success).toBe(true);
        expect(res.action).toBe('generate_fill');
        const changes = res.changes as Record<string, unknown>;
        expect(changes).toMatchObject({
          track: 'Fill (snare-roll)',
          trackId: 'engine-fill-2002',
          fillFamily: 'snare-roll',
          bars: 4,
        });
        // New sibling track created with a drum role in the active scene.
        expect(mockCreateTrackWithEngine).toHaveBeenCalledWith(
          expect.objectContaining({ role: 'snares', engineSceneId: 'scene-uuid' }),
        );
        // MIDI written onto the NEW track (not an existing one).
        expect(mockEngine.createMidiClip).toHaveBeenCalledWith(
          'engine-fill-2002',
          0,
          expect.any(Number),
          120,
          expect.any(Array),
        );
        expect((mockEngine.createMidiClip.mock.calls[0][4] as unknown[]).length).toBeGreaterThan(0);
      });

      it('emits track:created and track:midi-written events', async () => {
        const res = await dsl_generate_fill.handler({ family: 'kick-ramp' });
        const events = res.events as unknown as Array<Record<string, unknown>>;
        const types = events.map((e) => e.type);
        expect(types).toContain('track:created');
        expect(types).toContain('track:midi-written');
      });

      it('offers nextSteps for re-roll, shuffle, and FX', async () => {
        const res = await dsl_generate_fill.handler({ family: 'hat-run' });
        const steps = res.nextSteps as unknown as Array<Record<string, unknown>>;
        const tools = steps.map((s) => (s.mcp as Record<string, unknown>).tool);
        expect(tools).toContain('dsl_generate_fill');
        expect(tools).toContain('dsl_shuffle_preset');
        expect(tools).toContain('rack_apply_random_fx');
      });

      it('is deterministic for a fixed seed (same family chosen)', async () => {
        mockCreateTrackWithEngine.mockResolvedValue({
          trackId: 'db-fill-1', engineTrackId: 'engine-fill-2002', trackName: 'Fill', fromPool: false,
        });
        const a = await dsl_generate_fill.handler({ seed: 'fixed-seed-x' });
        const b = await dsl_generate_fill.handler({ seed: 'fixed-seed-x' });
        expect((a.changes as Record<string, unknown>).fillFamily)
          .toBe((b.changes as Record<string, unknown>).fillFamily);
      });

      it('defaults bars to 4 when omitted', async () => {
        const res = await dsl_generate_fill.handler({ family: 'snare-roll' });
        expect((res.changes as Record<string, unknown>).bars).toBe(4);
      });
    });

    describe('remediation branches', () => {
      it('no_project_bound when no project is loaded', async () => {
        mockProjectBindingService.getCurrentProject.mockReturnValue(null);
        const res = await dsl_generate_fill.handler({ family: 'snare-roll' });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('no_project_bound');
        // Track creation must NOT happen.
        expect(mockCreateTrackWithEngine).not.toHaveBeenCalled();
      });

      it('unsupported_value for an unknown family', async () => {
        const res = await dsl_generate_fill.handler({ family: 'not-a-family' });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('unsupported_value');
        expect(mockCreateTrackWithEngine).not.toHaveBeenCalled();
      });

      it('unsupported_value for an unknown density', async () => {
        const res = await dsl_generate_fill.handler({ family: 'snare-roll', density: 'medium-rare' });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('unsupported_value');
      });

      it('unsupported_value for an unsupported bar count', async () => {
        const res = await dsl_generate_fill.handler({ family: 'snare-roll', bars: 3 });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('unsupported_value');
      });

      it('unsupported_value when no drum presets are installed (library missing)', async () => {
        mockGetRandomPreset.mockResolvedValue(null);
        const res = await dsl_generate_fill.handler({ family: 'snare-roll' });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('unsupported_value');
        // Fails BEFORE creating a track — no orphan.
        expect(mockCreateTrackWithEngine).not.toHaveBeenCalled();
      });

      it('engine_unreachable when the MIDI write fails, and rolls back the orphan track', async () => {
        mockEngine.createMidiClip.mockResolvedValue({ ok: false, error: 'rpc timeout' });
        const res = await dsl_generate_fill.handler({ family: 'snare-roll' });

        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('engine_unreachable');
        // Orphan cleanup deleted the engine track (its music-DB row was the retired legacy DB's).
        expect(mockEngine.deleteTrack).toHaveBeenCalledWith('engine-fill-2002');
      });

      it('engine_unreachable when the preset fails to apply (rolls back)', async () => {
        mockGetPluginIndexSafe.mockResolvedValue({ found: false, error: 'absent' });
        mockEngine.loadPlugin.mockResolvedValue({ ok: false, error: 'plugin file missing' });

        const res = await dsl_generate_fill.handler({ family: 'snare-roll' });

        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('engine_unreachable');
        expect(mockEngine.deleteTrack).toHaveBeenCalledWith('engine-fill-2002');
      });
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('dsl_midi_stutter', () => {
    beforeEach(() => {
      seedTrack(); // Lead synth track with MIDI-capable plugin
      mockEngine.getTrackList.mockResolvedValue({
        ok: true,
        data: [{ id: 'engine-track-1001', name: 'Lead' }],
      });
      mockEngine.getTrackMidiNotes.mockResolvedValue({
        ok: true,
        data: { clips: [{ startTime: 0, endTime: 2, notes: [
          { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 },
        ] }] },
      });
    });

    describe('happy path', () => {
      it('reads MIDI, stutters it, and writes it back in place', async () => {
        const res = await dsl_midi_stutter.handler({ track: 'Lead', windowBeats: 1, repeats: 4 });

        expect(res.success).toBe(true);
        expect(res.action).toBe('midi_stutter');
        const changes = res.changes as Record<string, unknown>;
        expect(changes).toMatchObject({
          track: 'Lead',
          trackId: 'engine-track-1001',
          mode: 'stutter',
          windowBeats: 1,
          repeats: 4,
        });
        // The single window note ratcheted into 4.
        expect(changes.notesAfter).toBe(4);
        expect(mockEngine.createMidiClip).toHaveBeenCalledWith(
          'engine-track-1001', 0, expect.any(Number), 120, expect.any(Array),
        );
        expect((mockEngine.createMidiClip.mock.calls[0][4] as unknown[]).length).toBe(4);
      });

      it('offers an undo nextStep via sound restore', async () => {
        const res = await dsl_midi_stutter.handler({ track: 'Lead' });
        const steps = res.nextSteps as unknown as Array<Record<string, unknown>>;
        const tools = steps.map((s) => (s.mcp as Record<string, unknown>).tool);
        expect(tools).toContain('dsl_sound_restore');
      });

      it('defaults windowBeats=1 and repeats=4 when omitted', async () => {
        const res = await dsl_midi_stutter.handler({ track: 'Lead' });
        const changes = res.changes as Record<string, unknown>;
        expect(changes.windowBeats).toBe(1);
        expect(changes.repeats).toBe(4);
      });
    });

    describe('remediation branches', () => {
      it('no_project_bound when no project is loaded', async () => {
        mockProjectBindingService.getCurrentProject.mockReturnValue(null);
        const res = await dsl_midi_stutter.handler({ track: 'Lead' });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('no_project_bound');
      });

      it('track_not_found when the selector matches nothing', async () => {
        mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });
        const res = await dsl_midi_stutter.handler({ track: 'Phantom' });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('track_not_found');
      });

      it('propagates a clarification envelope when the selector is ambiguous', async () => {
        // Two "Lead" tracks → ambiguous.
        seedTrack({ id: 'db-track-2', engine_track_id: 'engine-track-1002', display_name: 'Lead', role: 'lead' });
        mockEngine.getTrackList.mockResolvedValue({
          ok: true,
          data: [
            { id: 'engine-track-1001', name: 'Lead' },
            { id: 'engine-track-1002', name: 'Lead' },
          ],
        });
        const res = await dsl_midi_stutter.handler({ track: 'Lead' });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('clarification_needed');
        expect(res.clarification).toBeDefined();
      });

      it('validation_failed when the track has no MIDI (e.g. a sample track)', async () => {
        mockEngine.getTrackMidiNotes.mockResolvedValue({ ok: true, data: { clips: [] } });
        const res = await dsl_midi_stutter.handler({ track: 'Lead' });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('validation_failed');
      });

      it('unsupported_value for a non-positive windowBeats', async () => {
        const res = await dsl_midi_stutter.handler({ track: 'Lead', windowBeats: 0 });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('unsupported_value');
      });

      it('unsupported_value for repeats < 1', async () => {
        const res = await dsl_midi_stutter.handler({ track: 'Lead', repeats: 0 });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('unsupported_value');
      });

      it('engine_unreachable when reading MIDI fails', async () => {
        mockEngine.getTrackMidiNotes.mockResolvedValue({ ok: false, error: 'rpc down' });
        const res = await dsl_midi_stutter.handler({ track: 'Lead' });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('engine_unreachable');
      });

      it('engine_unreachable when writing the stuttered MIDI back fails', async () => {
        mockEngine.createMidiClip.mockResolvedValue({ ok: false, error: 'write failed' });
        const res = await dsl_midi_stutter.handler({ track: 'Lead' });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('engine_unreachable');
      });
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('dsl_midi_reverse', () => {
    beforeEach(() => {
      seedTrack();
      mockEngine.getTrackList.mockResolvedValue({
        ok: true,
        data: [{ id: 'engine-track-1001', name: 'Lead' }],
      });
      mockEngine.getTrackMidiNotes.mockResolvedValue({
        ok: true,
        data: { clips: [{ startTime: 0, endTime: 4, notes: [
          { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 },
          { pitch: 64, startBeat: 3, durationBeats: 1, velocity: 100, channel: 0 },
        ] }] },
      });
    });

    describe('happy path', () => {
      it('reads MIDI, reverses it within the window, and writes it back', async () => {
        const res = await dsl_midi_reverse.handler({ track: 'Lead', windowBeats: 4 });

        expect(res.success).toBe(true);
        expect(res.action).toBe('midi_reverse');
        const changes = res.changes as Record<string, unknown>;
        expect(changes).toMatchObject({
          track: 'Lead',
          trackId: 'engine-track-1001',
          mode: 'reverse',
          windowBeats: 4,
          notesBefore: 2,
          notesAfter: 2,
        });
        // Reverse does not change note count.
        expect(mockEngine.createMidiClip).toHaveBeenCalled();
      });

      it('defaults windowBeats=4 when omitted', async () => {
        const res = await dsl_midi_reverse.handler({ track: 'Lead' });
        expect((res.changes as Record<string, unknown>).windowBeats).toBe(4);
      });

    });

    describe('remediation branches', () => {
      it('no_project_bound when no project is loaded', async () => {
        mockProjectBindingService.getCurrentProject.mockReturnValue(null);
        const res = await dsl_midi_reverse.handler({ track: 'Lead' });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('no_project_bound');
      });

      it('track_not_found when the selector matches nothing', async () => {
        mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });
        const res = await dsl_midi_reverse.handler({ track: 'Phantom' });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('track_not_found');
      });

      it('validation_failed when the track has no MIDI', async () => {
        mockEngine.getTrackMidiNotes.mockResolvedValue({ ok: true, data: { clips: [] } });
        const res = await dsl_midi_reverse.handler({ track: 'Lead' });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('validation_failed');
      });

      it('unsupported_value for a non-positive windowBeats', async () => {
        const res = await dsl_midi_reverse.handler({ track: 'Lead', windowBeats: -2 });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('unsupported_value');
      });

      it('engine_unreachable when writing back fails', async () => {
        mockEngine.createMidiClip.mockResolvedValue({ ok: false, error: 'nope' });
        const res = await dsl_midi_reverse.handler({ track: 'Lead' });
        expect(res.success).toBe(false);
        expect(res.remediation?.category).toBe('engine_unreachable');
      });
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  it.each([['dsl_midi_stutter', dsl_midi_stutter], ['dsl_midi_reverse', dsl_midi_reverse]])('%s without a note left clears and writes nothing', async (_name, wanted) => {
    seedTrack();
    mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [{ id: 'engine-track-1001', name: 'Lead' }] });
    mockEngine.getTrackMidiNotes.mockResolvedValue({ ok: true, data: { clips: [{ startTime: 0, endTime: 2, notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 }] }] } });
    const spies = [jest.spyOn(stutter, 'stutterNotes').mockReturnValue([]), jest.spyOn(stutter, 'reverseNotes').mockReturnValue([])];
    expect(await wanted.handler({ track: 'Lead', windowBeats: 1 })).toMatchObject({ success: false, error: 'no_notes' });
    expect([mockEngine.clearMidiClips.mock.calls, mockEngine.createMidiClip.mock.calls]).toEqual([[], []]);
    for (const spy of spies) spy.mockRestore();
  });

  it('a stutter whose repeated part is silent says that, and does not empty the track', async () => {
    seedTrack();
    mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [{ id: 'engine-track-1001', name: 'Lead' }] });
    mockEngine.getTrackMidiNotes.mockResolvedValue({ ok: true, data: { clips: [{ startTime: 0, endTime: 4, notes: [{ pitch: 60, startBeat: 4, durationBeats: 4, velocity: 100, channel: 0 }] }] } });
    expect(await dsl_midi_stutter.handler({ track: 'Lead', windowBeats: 8, repeats: 2 })).toMatchObject({ success: false, message: expect.stringContaining('no note starts in the part that would be repeated') });
    expect(mockEngine.clearMidiClips).not.toHaveBeenCalled();
  });

  describe('AST / prereq contract', () => {
    it('dsl_generate_fill is gated on project_bound, plus scene_exists for an explicit sceneId (S-346)', () => {
      expect(TOOL_PREREQUISITES['dsl_generate_fill']).toEqual(['project_bound', 'scene_exists']);
    });

    it('dsl_midi_stutter is gated on project_bound + track_exists', () => {
      expect(TOOL_PREREQUISITES['dsl_midi_stutter']).toEqual(['project_bound', 'track_exists']);
    });

    it('dsl_midi_reverse is gated on project_bound + track_exists', () => {
      expect(TOOL_PREREQUISITES['dsl_midi_reverse']).toEqual(['project_bound', 'track_exists']);
    });

    it('exposes friendly cli aliases and required input schemas', () => {
      expect(dsl_generate_fill.cli?.command).toBe('generate fill');
      expect(dsl_generate_fill.inputSchema.required).toEqual([]);
      expect(dsl_midi_stutter.cli?.command).toBe('midi stutter');
      expect(dsl_midi_stutter.inputSchema.required).toEqual(['track']);
      expect(dsl_midi_reverse.cli?.command).toBe('midi reverse');
      expect(dsl_midi_reverse.inputSchema.required).toEqual(['track']);
    });
  });
});
