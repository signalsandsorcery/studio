/**
 * MIDI pitch-shape primitives — leaf utilities shared by the transition plan
 * adapter and the layer-family resolver.
 *
 * These sit BELOW both consumers (no app dependencies) so the resolver can use
 * `countDistinctPitchClasses` for its content-fallback tier without creating an
 * import cycle with `transition-plan-adapter.ts`.
 */

/**
 * Parse `tracks.midi_data` — a JSON note array of
 * `{ startTime, duration, pitch, velocity, channel }`, where `startTime` is the
 * note's start in BEATS from the clip start (see PluginHost.writeMidiClip) —
 * into per-bar pitch-class sets for the layer classifier.
 *
 * Keys are '1'..'sceneBars' (every bar present; bars with no notes get an empty
 * Set, which the classifier treats as a wildcard). Returns `null` when the
 * track has no usable notes, so a harmonic caller leaves the layer
 * `harmonic_unknown` (excluded) instead of wildcard-everywhere.
 *
 * Bar math assumes 4/4 (4 beats/bar), matching the chord grid in
 * `loadChordGrid`. Pitch class is `((pitch % 12) + 12) % 12`.
 */
export function extractPitchClassesByBar(
  midiDataJson: string | null,
  sceneBars: number,
): Record<string, Set<number>> | null {
  if (!midiDataJson) return null;
  let notes: unknown;
  try {
    notes = JSON.parse(midiDataJson);
  } catch {
    return null;
  }
  if (!Array.isArray(notes) || notes.length === 0) return null;

  const beatsPerBar = 4;
  const byBar: Record<string, Set<number>> = {};
  for (let b = 1; b <= sceneBars; b++) byBar[String(b)] = new Set<number>();

  let any = false;
  for (const n of notes) {
    if (!n || typeof n !== 'object') continue;
    const startTime = (n as { startTime?: unknown }).startTime;
    const pitch = (n as { pitch?: unknown }).pitch;
    if (typeof startTime !== 'number' || typeof pitch !== 'number') continue;
    const bar = Math.min(Math.max(Math.floor(startTime / beatsPerBar) + 1, 1), sceneBars);
    const pc = (((Math.round(pitch) % 12) + 12) % 12);
    byBar[String(bar)].add(pc);
    any = true;
  }
  return any ? byBar : null;
}

/** Count distinct pitch classes across all bars (drum=flattened ⇒ ≤1). */
export function countDistinctPitchClasses(byBar: Record<string, Set<number>>): number {
  const all = new Set<number>();
  for (const set of Object.values(byBar)) {
    for (const pc of set) all.add(pc);
  }
  return all.size;
}
