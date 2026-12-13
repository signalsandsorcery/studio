/**
 * S-374 / D-167 — the arrangement's section badge ("−3.0 dB" on each section of a scene) shows the
 * scene's ONE level: the doc the timeline DRAWS carries each scene's level (its scene level + any
 * legacy scene gain, with who set it) as `sceneGains`. Display only: the timeline reads `sceneGains`
 * for the badge and nothing else, and the doc the editor applies ops to is never this one.
 */
import { asSceneId, type ArrangementDoc, type SceneGain } from '@signalsandsorcery/arranger-contract';

export function withSceneLevelBadges(doc: ArrangementDoc | null, gains: Readonly<Record<string, SceneGain>>): ArrangementDoc | null {
  if (!doc) return doc;
  const ids = Object.keys(gains);
  if (ids.length === 0 && !doc.sceneGains) return doc;
  const next: ArrangementDoc = { ...doc };
  if (ids.length === 0) {
    delete next.sceneGains;
    return next;
  }
  const sceneGains: NonNullable<ArrangementDoc['sceneGains']> = {};
  for (const id of ids.sort()) sceneGains[asSceneId(id)] = gains[id];
  next.sceneGains = sceneGains;
  return next;
}
