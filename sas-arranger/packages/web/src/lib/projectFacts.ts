/**
 * The remix view's musical facts line — "150 BPM · F minor · 4/4 · 48 kHz ·
 * 4 scenes". Facts a project lacks drop out silently; null means there is
 * nothing to say at all (no sealed push yet).
 */
import type { ProjectDetail } from '@signalsandsorcery/arranger-contract';

export function projectFactsLine(music: ProjectDetail['music']): string | null {
  if (!music) return null;
  const parts = [
    music.bpm != null ? `${Math.round(music.bpm * 10) / 10} BPM` : null,
    music.keys.length > 0 ? music.keys.join(' / ') : null,
    music.time_signatures.length > 0 ? music.time_signatures.join(', ') : null,
    music.sample_rate != null ? `${music.sample_rate / 1000} kHz` : null,
    `${music.scene_count} scene${music.scene_count === 1 ? '' : 's'}`,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(' · ') : null;
}
