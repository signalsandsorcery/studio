/**
 * Tests for midi-clip-tools (midi_read_notes / midi_write_notes) — the
 * piano-roll parity pair (Phase 2).
 *
 * Neighbor mock style (preset-tools.test.ts): mock the engine, DB, and
 * project binding; run the REAL prerequisite helpers; mock the extracted
 * midi-clip-write-service so replace semantics assert at the seam.
 */

const mockEngine = {
  getTrackList: jest.fn(),
  getTrackMidiNotes: jest.fn(),
  transportGetBPM: jest.fn(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockResolvedValue(mockEngine),
}));

const mockProjectBindingService = {
  getCurrentProject: jest.fn(),
};

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));

const mockDb = {
  prepare: jest.fn(),
};

const mockWriteMidiClipToTrack = jest.fn();

jest.mock('../../services/midi-clip-write-service', () => ({
  writeMidiClipToTrack: (...args: unknown[]): unknown => mockWriteMidiClipToTrack(...args),
}));

import { midi_read_notes, midi_write_notes } from '../midi-clip-tools';

/** Route mockDb.prepare by SQL: tracks row (scene lookup) vs loop_sections.
 *  track_freezes returns no row (tracks here are live — the freeze edit-gate
 *  in findTrackBySelector queries it since the §8.1 revision and must see
 *  "not frozen", not the catch-all track row). */
function wireBarsLookup(trackRow: unknown, sceneRow: unknown): void {
  mockDb.prepare.mockImplementation((sql: string) => {
    if (sql.includes('FROM loop_sections')) return { get: jest.fn().mockReturnValue(sceneRow), all: jest.fn() };
    if (sql.includes('track_freezes')) return { get: jest.fn().mockReturnValue(undefined), all: jest.fn().mockReturnValue([]) };
    return { get: jest.fn().mockReturnValue(trackRow), all: jest.fn().mockReturnValue([]) };
  });
}

describe('midi_read_notes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockProjectBindingService.getCurrentProject.mockReturnValue({
      id: 'project-uuid',
      activeSceneId: 'scene-uuid',
    });
    mockEngine.getTrackList.mockResolvedValue({
      ok: true,
      data: [{ id: 'engine-track-1001', name: 'Bass' }],
    });
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 100 });
    wireBarsLookup(undefined, undefined);
  });

  it('returns clips, noteCount, bars, bpm from the LIVE engine read', async () => {
    mockEngine.getTrackMidiNotes.mockResolvedValue({
      ok: true,
      data: {
        clips: [
          {
            startTime: 0,
            endTime: 9.6,
            notes: [
              { pitch: 36, startBeat: 0, durationBeats: 1, velocity: 100, channel: 1 },
              { pitch: 40, startBeat: 6, durationBeats: 1.5, velocity: 90 }, // no channel → 0
            ],
          },
        ],
      },
    });

    const result = await midi_read_notes.handler({ track: 'Bass' });

    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({
      track: 'Bass',
      trackId: 'engine-track-1001',
      bpm: 100,
      noteCount: 2,
      bars: 2, // maxBeat 7.5 → ceil(7.5/4)
    });
    const clips = (result.changes as { clips: Array<{ notes: Array<{ channel: number }> }> }).clips;
    expect(clips[0].notes[1].channel).toBe(0);
    expect((result.changes as Record<string, unknown>).truncated).toBeUndefined();
  });

  it('empty track still SUCCEEDS with clips: [] and points at generate/write next', async () => {
    mockEngine.getTrackMidiNotes.mockResolvedValue({ ok: true, data: { clips: [] } });

    const result = await midi_read_notes.handler({ track: 'Bass' });

    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ clips: [], noteCount: 0, bars: 0 });
    expect(result.nextSteps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mcp: expect.objectContaining({ tool: 'dsl_generate_midi' }) }),
        expect.objectContaining({ mcp: expect.objectContaining({ tool: 'midi_write_notes' }) }),
      ]),
    );
  });

  it('mirrors the host read: an engine failure degrades to clips: [] (no error)', async () => {
    mockEngine.getTrackMidiNotes.mockResolvedValue({ ok: false, error: 'boom' });

    const result = await midi_read_notes.handler({ track: 'Bass' });

    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ clips: [], noteCount: 0 });
  });

  it('truncates the clips payload above 2000 notes but keeps noteCount accurate', async () => {
    const bigClip = {
      startTime: 0,
      endTime: 100,
      notes: Array.from({ length: 2100 }, (_, i) => ({
        pitch: 60,
        startBeat: i * 0.25,
        durationBeats: 0.25,
        velocity: 80,
        channel: 0,
      })),
    };
    mockEngine.getTrackMidiNotes.mockResolvedValue({ ok: true, data: { clips: [bigClip] } });

    const result = await midi_read_notes.handler({ track: 'Bass' });

    expect(result.success).toBe(true);
    const changes = result.changes as { noteCount: number; truncated: boolean; clips: Array<{ notes: unknown[] }> };
    expect(changes.noteCount).toBe(2100);
    expect(changes.truncated).toBe(true);
    const payloadNotes = changes.clips.reduce((sum, c) => sum + c.notes.length, 0);
    expect(payloadNotes).toBe(2000);
    expect(result.message).toContain('truncated');
  });

  it('fails with no_project_bound when no project is loaded', async () => {
    mockProjectBindingService.getCurrentProject.mockReturnValue(null);
    const result = await midi_read_notes.handler({ track: 'Bass' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('no_project_bound');
  });

  it('fails with track_not_found when the selector matches nothing', async () => {
    mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });
    const result = await midi_read_notes.handler({ track: 'Phantom' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('track_not_found');
  });
});

describe('midi_write_notes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockProjectBindingService.getCurrentProject.mockReturnValue({
      id: 'project-uuid',
      activeSceneId: 'scene-uuid',
    });
    mockEngine.getTrackList.mockResolvedValue({
      ok: true,
      data: [{ id: 'engine-track-1001', name: 'Bass' }],
    });
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
    wireBarsLookup(undefined, undefined);
    mockWriteMidiClipToTrack.mockResolvedValue({ notesInserted: 1, bars: 4, dbId: 'db-1', persisted: true });
  });

  describe('validation matrix (pre-engine, ALL violations collected)', () => {
    it('lists EVERY offending index across mixed violations', async () => {
      const result = await midi_write_notes.handler({
        track: 'Bass',
        notes: [
          { pitch: 36, startBeat: 0, durationBeats: 1 }, // valid
          { pitch: 200, startBeat: 0, durationBeats: 1 }, // bad pitch
          { pitch: 36, startBeat: -1, durationBeats: 1 }, // bad startBeat
          { pitch: 36, startBeat: 0, durationBeats: 0 }, // bad duration
          { pitch: 36, startBeat: 0, durationBeats: 1, velocity: 0 }, // bad velocity
          { pitch: 60.5, startBeat: 0, durationBeats: 1 }, // non-integer pitch
        ],
      });

      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
      const violations = (result.changes as { violations: Array<{ index: number }> }).violations;
      expect(violations.map((v) => v.index).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
      expect(mockWriteMidiClipToTrack).not.toHaveBeenCalled();
      // The reason string lists the offending indexes for the LLM.
      expect(result.remediation?.reason).toContain('note[1]');
      expect(result.remediation?.reason).toContain('note[5]');
    });

    it('rejects note ends beyond bars*4 + 1 beat tolerance', async () => {
      const result = await midi_write_notes.handler({
        track: 'Bass',
        bars: 2,
        notes: [
          { pitch: 36, startBeat: 8.5, durationBeats: 0.5 }, // end 9.0 → exactly at tolerance, ok
          { pitch: 36, startBeat: 8.75, durationBeats: 0.5 }, // end 9.25 → beyond 9.0, violation
        ],
      });

      expect(result.success).toBe(false);
      const violations = (result.changes as { violations: Array<{ index: number }> }).violations;
      expect(violations).toHaveLength(1);
      expect(violations[0].index).toBe(1);
    });

    it('rejects more than 4000 notes', async () => {
      const notes = Array.from({ length: 4001 }, () => ({ pitch: 60, startBeat: 0, durationBeats: 0.25 }));
      const result = await midi_write_notes.handler({ track: 'Bass', notes });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
      expect(result.remediation?.reason).toContain('4000');
    });

    it('rejects a non-array notes param', async () => {
      const result = await midi_write_notes.handler({ track: 'Bass', notes: 'nope' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
    });

    it('rejects a non-integer bars param', async () => {
      const result = await midi_write_notes.handler({
        track: 'Bass',
        bars: 2.5,
        notes: [{ pitch: 36, startBeat: 0, durationBeats: 1 }],
      });
      expect(result.success).toBe(false);
      expect(result.remediation?.reason).toContain('bars');
    });
  });

  describe('replace semantics through the shared service', () => {
    it('sends the COMPLETE prepared list once, velocity defaulted to 96, channel to 0', async () => {
      const result = await midi_write_notes.handler({
        track: 'Bass',
        bars: 4,
        notes: [
          { pitch: 36, startBeat: 0, durationBeats: 1 },
          { pitch: 40, startBeat: 4, durationBeats: 2, velocity: 70, channel: 3 },
        ],
      });

      expect(result.success).toBe(true);
      expect(mockWriteMidiClipToTrack).toHaveBeenCalledTimes(1);
      expect(mockWriteMidiClipToTrack).toHaveBeenCalledWith(
        expect.objectContaining({
          trackId: 'engine-track-1001',
          startTime: 0,
          endTime: 8, // (4 bars * 4 beats * 60) / 120 bpm
          tempo: 120,
          projectId: 'project-uuid',
          notes: [
            { pitch: 36, startBeat: 0, durationBeats: 1, velocity: 96, channel: 0 },
            { pitch: 40, startBeat: 4, durationBeats: 2, velocity: 70, channel: 3 },
          ],
        }),
      );
      expect(result.events?.[0]).toMatchObject({
        type: 'track:midi-written',
        payload: { trackId: 'engine-track-1001', noteCount: 2 },
      });
      expect(result.nextSteps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ mcp: expect.objectContaining({ tool: 'play_scene' }) }),
          expect.objectContaining({ mcp: expect.objectContaining({ tool: 'sas_audition' }) }),
        ]),
      );
    });

    it('notes=[] clears: service called with empty list, cleared flag + zero-count event', async () => {
      mockWriteMidiClipToTrack.mockResolvedValue({ notesInserted: 0, bars: 0, persisted: true });
      const result = await midi_write_notes.handler({ track: 'Bass', bars: 4, notes: [] });

      expect(result.success).toBe(true);
      expect(mockWriteMidiClipToTrack).toHaveBeenCalledWith(
        expect.objectContaining({ notes: [] }),
      );
      expect(result.changes).toMatchObject({ cleared: true, notesWritten: 0 });
      expect(result.events?.[0]).toMatchObject({
        type: 'track:midi-written',
        payload: { noteCount: 0 },
      });
      expect(result.message).toContain('Cleared');
    });
  });

  describe('bars defaulting', () => {

    it('without bars, fits the note extent rounded UP to 2/4/8/16 (no scene length is read: the retired music DB held it)', async () => {
      wireBarsLookup(undefined, undefined);

      const result = await midi_write_notes.handler({
        track: 'Bass',
        // maxEnd 17.5 beats → ceil(17.5/4) = 5 bars → rounds up to 8.
        notes: [{ pitch: 36, startBeat: 17, durationBeats: 0.5 }],
      });

      expect(result.success).toBe(true);
      expect((result.changes as { bars: number }).bars).toBe(8);
    });

    it('explicit bars wins over the scene default', async () => {
      wireBarsLookup({ id: 'db-1', scene_id: 'scene-uuid' }, { length_bars: 8 });
      const result = await midi_write_notes.handler({
        track: 'Bass',
        bars: 2,
        notes: [{ pitch: 36, startBeat: 0, durationBeats: 1 }],
      });
      expect(result.success).toBe(true);
      expect((result.changes as { bars: number }).bars).toBe(2);
    });
  });

  describe('failure envelopes', () => {
    it('fails with no_project_bound when no project is loaded', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValue(null);
      const result = await midi_write_notes.handler({ track: 'Bass', notes: [] });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('no_project_bound');
    });

    it('fails with track_not_found when the selector matches nothing', async () => {
      mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });
      const result = await midi_write_notes.handler({ track: 'Phantom', notes: [] });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('track_not_found');
    });

    it('maps a service failure to engine_unreachable', async () => {
      mockWriteMidiClipToTrack.mockRejectedValue(new Error('Failed to write MIDI clip: rpc down'));
      const result = await midi_write_notes.handler({
        track: 'Bass',
        bars: 4,
        notes: [{ pitch: 36, startBeat: 0, durationBeats: 1 }],
      });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('engine_unreachable');
      expect(result.error).toContain('rpc down');
    });
  });

  it('declares the track:midi-written emit contract (same event as dsl_generate_midi)', () => {
    expect(midi_write_notes.emits).toEqual(['track:midi-written']);
    expect(midi_read_notes.emits).toBeUndefined(); // read-only
  });
});
