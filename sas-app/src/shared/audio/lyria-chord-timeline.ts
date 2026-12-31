// Pure helper to convert scene chords into Lyria 4's timed chord_timeline payload.
// Spells chords concisely (e.g. "C:maj" -> "C", "A:min" -> "Am") so Lyria's filter accepts them cleanly.

export interface LyriaChordTiming {
  symbol: string;
  start_qn: number;
  end_qn: number;
}

export function formatLyriaChordSymbol(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  // Convert colon notation (e.g. "C:maj", "A:min", "G:7", "F#:min7") to compact lead-sheet symbols
  const parts = trimmed.split(':');
  if (parts.length !== 2) return trimmed.slice(0, 16);
  const root = parts[0].trim();
  const qual = parts[1].trim().toLowerCase();
  if (!root) return '';
  const suffix =
    qual === 'maj' || qual === 'major'
      ? ''
      : qual === 'min' || qual === 'minor' || qual === 'm'
        ? 'm'
        : qual === 'min7'
          ? 'm7'
          : qual === 'maj7'
            ? 'maj7'
            : qual;
  return `${root}${suffix}`.slice(0, 16);
}

/**
 * Build a contiguous `chord_timeline` in quarter notes from a scene's per-beat chord array.
 * Consecutive identical chords are merged into a single span.
 */
export function buildLyriaChordTimeline(
  chords: readonly string[] | undefined,
  bars: number,
  beatsPerBar = 4,
): LyriaChordTiming[] {
  if (!Array.isArray(chords) || chords.length === 0) return [];
  const totalQn = Math.max(1, bars * beatsPerBar);
  const stepQn = totalQn / chords.length;
  const out: LyriaChordTiming[] = [];

  for (let i = 0; i < chords.length; i += 1) {
    const symbol = formatLyriaChordSymbol(String(chords[i] ?? ''));
    if (!symbol) continue;
    const start_qn = Number((i * stepQn).toFixed(4));
    const end_qn = Number(((i + 1) * stepQn).toFixed(4));
    if (end_qn <= start_qn) continue;
    const prev = out[out.length - 1];
    if (prev && prev.symbol === symbol && Math.abs(prev.end_qn - start_qn) < 0.001) {
      prev.end_qn = end_qn;
    } else {
      out.push({ symbol, start_qn, end_qn });
    }
    if (out.length >= 512) break;
  }
  return out;
}
