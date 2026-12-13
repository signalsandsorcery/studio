/**
 * Grid row badge for a rhythm-stamped layer (brain-0.20.0, S-010): when the
 * brain arranged a generic percussion loop by LISTENING to it (the stamp
 * carries `role`), the row label says which job it got — the beat, a top, a
 * perc texture or a downbeat accent. Kit-piece layers (kick1, hat2 …) and
 * unanalysed stems keep their plain label. Pure; the canvas paints the string.
 */
import type { RhythmClass, RhythmStamp } from '@signalsandsorcery/arranger-contract';

export const RHYTHM_BADGE: Readonly<Record<RhythmClass, string>> = {
  foundation: '◆', // ◆ the beat
  groove_top: '◇', // ◇ top
  perc_texture: '·', // · perc texture
  fx_accent: '✦', // ✦ downbeat accent
};

export function rhythmRowLabel(label: string, stamp: RhythmStamp | null | undefined): string {
  if (!stamp || typeof stamp.role !== 'string') return label;
  const badge = RHYTHM_BADGE[stamp.class];
  return badge ? `${label} ${badge}` : label;
}
