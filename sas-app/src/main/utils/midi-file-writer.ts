/**
 * Standard MIDI File (SMF) writer for track export.
 *
 * Converts engine MIDI clip data into SMF format-0 files.
 * Used by the synth panel "Export Tracks" feature to bundle a scene's MIDI
 * tracks into a ZIP for handoff to other DAWs.
 */

import { withoutDeviceName } from '../../shared/path-name';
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

/** Ticks per quarter note, as the file's header says. */
const TICKS_PER_BEAT = 128;

const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, Math.round(value)));

/** The whole number in `count` bytes, the highest first. */
const bytesOf = (value: number, count: number): number[] => Array.from({ length: count }, (_, i) => Math.floor(value / 256 ** (count - 1 - i)) % 256);

/** SMF's variable-length number: seven bits a byte, the high bit set on every byte but the last. */
function variableLength(value: number): number[] {
  const bytes = [value % 128];
  for (let rest = Math.floor(value / 128); rest > 0; rest = Math.floor(rest / 128)) bytes.unshift(128 + (rest % 128));
  return bytes;
}

const meta = (type: number, data: readonly number[]): number[] => [0xff, type, ...variableLength(data.length), ...data];

/**
 * Encode a single track's MIDI clips into a Standard MIDI File as a Uint8Array.
 *
 * Every note starts at its own beat, also the notes that start together. Where notes meet on one tick, those that end
 * come before those that begin, so that a repeated pitch sounds again. The end mark is written once, as the last event.
 * `timeSignature` (optional) adds a delta-0 FF 58 meta event; see {@link TrackMidiExportInput.timeSignature}.
 */
export function encodeTrackToSMF(input: TrackMidiExportInput): Uint8Array {
  const events: { tick: number; begins: boolean; data: number[] }[] = [];
  for (const clip of input.clips) {
    const clipStart = Math.max(0, Math.round(clip.startTime * TICKS_PER_BEAT));
    for (const note of clip.notes) {
      const start = clipStart + Math.max(0, Math.round(note.startBeat * TICKS_PER_BEAT));
      const length = Math.max(1, Math.round(note.durationBeats * TICKS_PER_BEAT));
      const [channel, pitch, velocity] = [clamp(note.channel ?? 0, 0, 15), clamp(note.pitch, 0, 127), clamp(note.velocity, 1, 127)];
      events.push({ tick: start, begins: true, data: [0x90 + channel, pitch, velocity] });
      events.push({ tick: start + length, begins: false, data: [0x80 + channel, pitch, velocity] });
    }
  }
  events.sort((a, b) => a.tick - b.tick || Number(a.begins) - Number(b.begins));

  const track = [0, ...meta(0x51, bytesOf(Math.round(60_000_000 / input.bpm), 3))];
  const meter = input.timeSignature !== undefined ? tryParseTimeSignature(input.timeSignature) : null;
  // nn = numerator; dd = log2(denominator); cc = MIDI clocks per metronome click, one click per denominator beat (24 to
  // a quarter note); bb = 8 thirty-second notes per quarter.
  if (meter) track.push(0, ...meta(0x58, [meter.num, Math.log2(meter.den), 96 / meter.den, 8]));
  track.push(0, ...meta(0x03, [...new TextEncoder().encode(input.trackName)]));
  let at = 0;
  for (const { tick, data } of events) {
    for (const byte of variableLength(tick - at)) track.push(byte);
    for (const byte of data) track.push(byte);
    at = tick;
  }
  track.push(0, ...meta(0x2f, []));

  const text = (letters: string): number[] => [...letters].map((letter) => letter.charCodeAt(0));
  return Uint8Array.from([
    ...text('MThd'), ...bytesOf(6, 4), ...bytesOf(0, 2), ...bytesOf(1, 2), ...bytesOf(TICKS_PER_BEAT, 2),
    ...text('MTrk'), ...bytesOf(track.length, 4),
  ].concat(track));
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
  return withoutDeviceName(cleaned || 'track');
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
