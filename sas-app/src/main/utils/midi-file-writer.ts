/**
 * Standard MIDI File (SMF) writer for track export.
 *
 * Converts engine MIDI clip data into SMF format-0 files using midi-writer-js.
 * Used by the synth panel "Export Tracks" feature to bundle a scene's MIDI
 * tracks into a ZIP for handoff to other DAWs.
 */

import MidiWriter from 'midi-writer-js';

import { tryParseTimeSignature } from '../../shared/utils/time-signature';

export interface MidiNoteInput {
  /** MIDI pitch number (0-127). */
  pitch: number;
  /** Note start position in beats, relative to the clip start. */
  startBeat: number;
  /** Note duration in beats. */
  durationBeats: number;
  /** Velocity in MIDI standard range (0-127). */
  velocity: number;
  /** MIDI channel (0-15, zero-indexed). */
  channel: number;
}

export interface MidiClipInput {
  /** Clip start position in beats (relative to song/track start). */
  startTime: number;
  /** Clip end position in beats. */
  endTime: number;
  /** Notes within this clip (timing relative to clip start). */
  notes: MidiNoteInput[];
}

export interface TrackMidiExportInput {
  /** Display name written into the SMF as the track name meta-event. */
  trackName: string;
  /** All MIDI clips for this track. */
  clips: MidiClipInput[];
  /** Tempo (BPM) embedded in the file's tempo meta-event. */
  bpm: number;
  /**
   * Scene meter as a canonical "N/D" string (e.g. "3/4", "6/8"). When present
   * and parse-legal, an SMF time-signature meta event (FF 58 04 nn dd cc bb)
   * is written at delta 0 in the same track as the tempo meta. OMITTED →
   * no event is written and the output stays byte-identical to the pre-meter
   * writer (pinned by test). Unparseable values are ignored (no event) rather
   * than failing the export — Migration 078's DB trigger makes such values
   * unreachable from production callers.
   */
  timeSignature?: string;
}

/** midi-writer-js default ticks per quarter note. Must match Writer's TPB. */
const TICKS_PER_BEAT = 128;

/**
 * MIDI clocks per metronome click (the `cc` byte of FF 58), scaled so the
 * metronome clicks once per DENOMINATOR beat: 24 MIDI clocks = one quarter
 * note, so one 1/den note = 24 * (4/den) = 96/den clocks — 24 for /4, 12
 * for /8, 48 for /2, 6 for /16. This is the standard SMF convention (and
 * what notation/DAW exporters emit for 6/8 etc.); midi-writer-js's own
 * default is a flat 24, which is only correct for /4 meters.
 */
function midiClocksPerClick(den: number): number {
  return 96 / den;
}

/**
 * Encode a single track's MIDI clips into a Standard MIDI File as a Uint8Array.
 *
 * - Velocity is scaled from 0-127 (engine) to 0-100 (midi-writer-js).
 * - Channel is converted from 0-indexed (engine) to 1-indexed (midi-writer-js).
 * - Beat positions are converted to ticks at 128 ticks/beat.
 * - `timeSignature` (optional) adds a delta-0 FF 58 meta event; see
 *   {@link TrackMidiExportInput.timeSignature} for the omission contract.
 */
export function encodeTrackToSMF(input: TrackMidiExportInput): Uint8Array {
  const track = new MidiWriter.Track();
  track.setTempo(input.bpm);
  const meter = input.timeSignature !== undefined ? tryParseTimeSignature(input.timeSignature) : null;
  if (meter) {
    // FF 58 04 nn dd cc bb — nn = numerator; dd = log2(denominator) (the
    // library derives it); cc = MIDI clocks per metronome click (see
    // midiClocksPerClick); bb = 8 (32nd notes per quarter, standard value).
    track.setTimeSignature(meter.num, meter.den, midiClocksPerClick(meter.den), 8);
  }
  track.addTrackName(input.trackName);

  for (const clip of input.clips) {
    const clipStartTicks = Math.max(0, Math.round(clip.startTime * TICKS_PER_BEAT));

    for (const note of clip.notes) {
      const startTick = clipStartTicks + Math.max(0, Math.round(note.startBeat * TICKS_PER_BEAT));
      const durationTicks = Math.max(1, Math.round(note.durationBeats * TICKS_PER_BEAT));

      // Velocity: engine uses 0-127, midi-writer-js wants 0-100
      const velocity100 = Math.max(1, Math.min(100, Math.round((note.velocity * 100) / 127)));

      // Channel: engine uses 0-15, midi-writer-js uses 1-16
      const channel = Math.max(1, Math.min(16, (note.channel ?? 0) + 1));

      track.addEvent(
        new MidiWriter.NoteEvent({
          pitch: [note.pitch],
          duration: `T${durationTicks}`,
          velocity: velocity100,
          startTick,
          channel,
        })
      );
    }
  }

  const writer = new MidiWriter.Writer([track]);
  return new Uint8Array(writer.buildFile());
}

/**
 * Sanitize a track name into a filesystem-safe base filename.
 * Strips invalid chars, normalizes whitespace, caps length, and provides
 * a fallback for empty/all-stripped inputs.
 */
export function sanitizeFilename(name: string): string {
  const cleaned = name
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, '_')
    .replace(/^\.+/, '')
    .substring(0, 200)
    .trim();
  return cleaned || 'track';
}

/**
 * Assign unique `.mid` filenames to a list of track names with case-insensitive
 * collision avoidance (matters on macOS/Windows). Duplicates get `_2`, `_3`, ...
 *
 * Returns the new filenames in the same order as the input.
 */
export function assignUniqueFilenames(trackNames: string[]): string[] {
  const used = new Set<string>();
  const result: string[] = [];

  for (const raw of trackNames) {
    const base = sanitizeFilename(raw);
    let candidate = `${base}.mid`;
    let n = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = `${base}_${n}.mid`;
      n++;
    }
    used.add(candidate.toLowerCase());
    result.push(candidate);
  }

  return result;
}
