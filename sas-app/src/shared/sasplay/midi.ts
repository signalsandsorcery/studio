import type { MidiClipData, PluginMidiNote } from '../types/plugin-sdk.types';
import { isPlainRecord } from '../utils/safe-object-keys';
import { MIDI_CHANNEL_MAX, MIDI_PITCH_MAX, MIDI_VEL_MAX } from '../utils/midi-clamp';

// Older Web clips omit the SDK's timing fields. Keep them when present so
// reloading the clip preserves its trailing rests and the original tempo.
export type SasplayMidiClip = Pick<MidiClipData, 'notes'> & Partial<Omit<MidiClipData, 'notes'>>;

/** No song is this long, in beats or in seconds: a larger number is damage, and would keep a player busy for ever. */
const LONGEST = 1e6;

function nonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= LONGEST;
}

// Only carry musical fields across the file boundary. Never copy an arbitrary
// plug-in store, or accept an archive-provided storage key.
export function readSasplayMidi(value: unknown): SasplayMidiClip | null {
  const clip = Array.isArray(value) ? { notes: value } : value;
  if (!isPlainRecord(clip) || !Array.isArray(clip.notes)) return null;
  const { startTime, endTime, tempo } = clip;
  if (startTime !== undefined && !nonnegative(startTime)) return null;
  if (endTime !== undefined && (!nonnegative(endTime) || endTime <= (startTime ?? 0))) return null;
  if (tempo !== undefined && (!nonnegative(tempo) || tempo === 0)) return null;

  const notes: PluginMidiNote[] = [];
  for (const raw of clip.notes) {
    if (!isPlainRecord(raw)) return null;
    const pitch = raw.pitch ?? raw.note ?? raw.midi;
    const velocity = raw.velocity ?? raw.vel;
    const startBeat = raw.startBeat ?? raw.start ?? raw.time;
    const durationBeats = raw.durationBeats ?? raw.duration ?? raw.length;
    const { channel, slide } = raw;
    if (!nonnegative(pitch) || !Number.isInteger(pitch) || pitch > MIDI_PITCH_MAX ||
        !nonnegative(velocity) || velocity > MIDI_VEL_MAX ||
        !nonnegative(startBeat) || !nonnegative(durationBeats) || durationBeats === 0 ||
        !Number.isFinite(startBeat + durationBeats)) return null;
    if (channel !== undefined && (!nonnegative(channel) || !Number.isInteger(channel) ||
        channel > MIDI_CHANNEL_MAX)) return null;
    if (slide !== undefined && typeof slide !== 'boolean') return null;
    notes.push({
      pitch, velocity, startBeat, durationBeats,
      ...(channel !== undefined ? { channel } : {}),
      ...(slide !== undefined ? { slide } : {}),
    });
  }
  return {
    notes,
    ...(startTime !== undefined ? { startTime } : {}),
    ...(endTime !== undefined ? { endTime } : {}),
    ...(tempo !== undefined ? { tempo } : {}),
  };
}
