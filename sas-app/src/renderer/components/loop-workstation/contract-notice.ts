/**
 * What is said when a description was taken, once and in one notice: the key and the tempo, the length and the meter
 * where the description changed them, and whether the key and chords were picked because none could be read from it.
 */
export function describedWords(
  { parameters, usedDefaults }: { parameters: { key: { tonic: string; mode: string }; genre?: string | null; style: string }; usedDefaults?: boolean },
  { bpm, bars, meter }: { bpm: number; bars?: number; meter?: string },
): string {
  const { key, genre, style } = parameters;
  const length = [bars && `${bars} bars`, meter && `in ${meter}`].filter(Boolean).join(' ');
  return `${key.tonic} ${key.mode} at ${bpm} BPM${length && `, ${length}`} (${genre ?? style})${usedDefaults ? '. No key or chords could be read from the description: they were picked for you.' : ''}`;
}
