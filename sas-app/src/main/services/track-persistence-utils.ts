

/** Minimal shape of a DB track row needed for MIDI persistence lookup */
export interface DbTrackRow {
  id: string;
  engine_track_id: string;
}

/** DB-format MIDI note */
export interface DbMidiNote {
  startTime: number;
  duration: number;
  pitch: number;
  velocity: number;
  channel: number;
}

/**
 * Map engine notes (start_qn/dur_qn/vel/chan) to DB format (startTime/duration/velocity/channel).
 */
export function mapEngineNotesToDbFormat(rawNotes: unknown[]): DbMidiNote[] {
  return rawNotes.map((n: unknown): DbMidiNote => {
    const note = n as Record<string, unknown>;
    return {
      startTime: note.start_qn as number,
      duration: note.dur_qn as number,
      pitch: note.pitch as number,
      velocity: note.vel as number,
      channel: ((note.chan as number | undefined) ?? 0),
    };
  });
}

