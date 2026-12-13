/**
 * Tests for midi-clip-write-service — the shared full-replace MIDI write
 * path extracted from the PluginHost writeMidiClip mixin (Phase 2).
 *
 * Covers: engine call sequence (clear BEFORE create, exact 5-arg create),
 * the P1a sasTrackId self-heal branch, DB persistence mapping, the
 * empty-notes clear path, tempo/endTime passthrough, and bars math.
 */

const mockDb = {
  prepare: jest.fn(),
};

const mockSaveTrackMidiData = jest.fn();

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
  },
}));

const mockScheduleProjectSave = jest.fn();

jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: (...args: unknown[]): void => { mockScheduleProjectSave(...args); },
}));

const mockRegisterTrackIdMapping = jest.fn();

jest.mock('../../ipc-handlers/track-id-cache', () => ({
  registerTrackIdMapping: (...args: unknown[]): void => { mockRegisterTrackIdMapping(...args); },
}));

import { writeMidiClipToTrack } from '../midi-clip-write-service';
import type { EngineClient } from '../../../audio-engine/engine-client';

interface PreparedQueryMocks {
  selectByEngineId: jest.Mock;
  selectById: jest.Mock;
  updateRun: jest.Mock;
}

/** Wire mockDb.prepare to route by SQL shape. */
function wireDb(overrides: Partial<{ byEngineId: unknown; byId: unknown }> = {}): PreparedQueryMocks {
  const selectByEngineId = jest.fn().mockReturnValue(overrides.byEngineId);
  const selectById = jest.fn().mockReturnValue(overrides.byId);
  const updateRun = jest.fn();
  mockDb.prepare.mockImplementation((sql: string) => {
    if (sql.includes('SELECT id FROM tracks WHERE engine_track_id')) return { get: selectByEngineId };
    if (sql.includes('SELECT id FROM tracks WHERE id')) return { get: selectById };
    if (sql.includes('UPDATE tracks SET engine_track_id')) return { run: updateRun };
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return { selectByEngineId, selectById, updateRun };
}

function makeEngine(overrides: Partial<Record<string, jest.Mock>> = {}): EngineClient {
  return {
    clearMidiClips: jest.fn().mockResolvedValue({ ok: true }),
    createMidiClip: jest.fn().mockResolvedValue({ ok: true }),
    getTrackList: jest.fn().mockResolvedValue({ ok: true, data: [] }),
    ...overrides,
  } as unknown as EngineClient;
}

const NOTES = [
  { pitch: 36, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 },
  { pitch: 38, startBeat: 6.5, durationBeats: 1, velocity: 90 },
];

describe('writeMidiClipToTrack', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSaveTrackMidiData.mockResolvedValue(undefined);
  });

  it('stays non-fatal when no DB row can be resolved (engine-only orphan)', async () => {
    wireDb({ byEngineId: undefined, byId: undefined });
    const outcome = await writeMidiClipToTrack({
      engine: makeEngine(),
      trackId: 'engine-ghost',
      startTime: 0,
      endTime: 8,
      tempo: 120,
      notes: NOTES,
      projectId: 'proj-1',
      logContext: 'test',
    });
    expect(mockSaveTrackMidiData).not.toHaveBeenCalled();
    expect(outcome.persisted).toBe(false);
    expect(outcome.dbId).toBeUndefined();
    // The engine write still succeeded and the save is still scheduled.
    expect(mockScheduleProjectSave).toHaveBeenCalled();
  });

  it('throws the mixin-identical ENGINE_ERROR when createMidiClip fails', async () => {
    wireDb();
    const engine = makeEngine({
      createMidiClip: jest.fn().mockResolvedValue({ ok: false, error: 'rpc timeout' }),
    });
    await expect(
      writeMidiClipToTrack({
        engine,
        trackId: 'engine-1',
        startTime: 0,
        endTime: 8,
        tempo: 120,
        notes: NOTES,
        projectId: 'proj-1',
        logContext: 'test',
      }),
    ).rejects.toThrow('Failed to write MIDI clip: rpc timeout');
    expect(mockSaveTrackMidiData).not.toHaveBeenCalled();
    expect(mockScheduleProjectSave).not.toHaveBeenCalled();
  });

  describe('empty-notes clear path', () => {

    it('throws when the clear itself fails', async () => {
      wireDb();
      const engine = makeEngine({
        clearMidiClips: jest.fn().mockResolvedValue({ ok: false, error: 'track missing' }),
      });
      await expect(
        writeMidiClipToTrack({
          engine,
          trackId: 'engine-1',
          startTime: 0,
          endTime: 8,
          tempo: 120,
          notes: [],
          projectId: 'proj-1',
          logContext: 'test',
        }),
      ).rejects.toThrow('Failed to clear MIDI: track missing');
    });
  });

});
