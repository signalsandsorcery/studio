/**
 * Does a track's stored part (`tracks.midi_data`) hold notes? One reader for every caller — the
 * freeze silence guard (S-262) and the arranger's content signal (S-278).
 *
 * The real shape is a BARE ARRAY of notes (`[{"startTime":…,"pitch":…}, …]`: all 161 non-NULL rows of
 * Steve's four D-109 projects); `{"notes": [...]}` is accepted too. Anything unreadable is 'unknown'
 * (S-262: the freeze guard treats 'unknown' as notes — the safe side).
 */

export type MidiNotesVerdict = 'notes' | 'no-notes' | 'unknown';

export function midiNotesVerdict(raw: Buffer | string | null | undefined): MidiNotesVerdict {
  if (raw === null || raw === undefined) return 'unknown';
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
  if (text.length === 0) return 'unknown';
  try {
    const parsed = JSON.parse(text) as unknown;
    const notes = Array.isArray(parsed)
      ? parsed
      : parsed !== null && typeof parsed === 'object' && Array.isArray((parsed as { notes?: unknown }).notes)
        ? ((parsed as { notes: unknown[] }).notes)
        : null;
    if (!notes) return 'unknown';
    return notes.length > 0 ? 'notes' : 'no-notes';
  } catch {
    return 'unknown';
  }
}
