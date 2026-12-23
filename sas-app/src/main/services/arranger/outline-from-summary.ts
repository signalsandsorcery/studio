/** The song order from a summarised arrangement: pure, so Desktop's main process and the Web page answer alike. */
import type { ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import type { ArrangementOutline, ArrangementOutlineSection } from '../../../shared/types/plugin-sdk.types';
import type { SongLyrics } from '../../../shared/types/song-lyrics.types';
import type { ArrangementSummaryView, InstanceSummary } from './arrangement-editing';

/** The outline of one summarised arrangement (pure). */
export function outlineFromSummary(doc: ArrangementDoc, summary: ArrangementSummaryView, lyrics: SongLyrics | null = null): ArrangementOutline {
  const rawLabels = new Map<string, string | undefined>();
  for (const inst of Object.values(doc.instances)) rawLabels.set(String(inst.id), inst.label);
  const variantScene = new Map<string, string>();
  for (const variant of Object.values(doc.variants)) variantScene.set(String(variant.id), String(variant.sceneId ?? ''));

  const seen = new Map<string, number>();
  const sections: ArrangementOutlineSection[] = [];
  for (const inst of summary.instances) {
    const sceneId = variantScene.get(inst.variantId);
    if (!sceneId || inst.sceneId === '') continue; // its variant (or the variant's scene) is gone
    const occurrence = (seen.get(inst.sceneId) ?? 0) + 1;
    seen.set(inst.sceneId, occurrence);
    sections.push(sectionOf(inst, occurrence, rawLabels.get(inst.instanceId), lyrics?.sections[inst.instanceId]?.role));
  }
  return summary.pickupBars > 0 ? { sections, pickupBars: summary.pickupBars } : { sections };
}

function sectionOf(inst: InstanceSummary, occurrence: number, rawLabel: string | undefined, docRole: string | undefined): ArrangementOutlineSection {
  const hasLabel = typeof rawLabel === 'string' && rawLabel.trim() !== '';
  const role = typeof docRole === 'string' ? docRole.trim().toLowerCase() : '';
  return {
    instanceId: inst.instanceId,
    sceneId: inst.sceneId,
    sceneName: inst.sceneName,
    ...(hasLabel ? { label: rawLabel } : {}),
    ...(role !== '' ? { role } : {}),
    startBar: inst.startBar,
    bars: inst.lengthBars,
    occurrence,
  };
}
