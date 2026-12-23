/**
 * The placed treatments the engine could not play (`treatmentsFailed` of `arrangement.getState`, a render's answer and
 * its `TREATMENTS_FAILED` refusal), in words: each with its layer, section and bar, so nothing goes missing silently.
 */
import { TREATMENT_SPECS } from '@signalsandsorcery/arranger-contract';

import { findCoreScene, type CoreDocument } from './core-document';

export interface CoreFailedTreatment {
  /** `"<scene id>|<track id>"` */
  trackKey: string;
  type: string;
  /** 1-based, within its section. */
  bar: number;
  reason: string;
  /** This engine knows the type and does not play it yet (a render goes on without it). */
  notYet: boolean;
}

export function parseFailedTreatments(v: unknown): CoreFailedTreatment[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x: unknown): CoreFailedTreatment[] => {
    if (typeof x !== 'object' || x === null) return [];
    const o = x as Record<string, unknown>;
    if (typeof o.trackKey !== 'string' || typeof o.type !== 'string') return [];
    return [{ trackKey: o.trackKey, type: o.type, bar: typeof o.bar === 'number' ? o.bar : 0, reason: typeof o.reason === 'string' ? o.reason : '', notYet: o.notYet === true }];
  });
}

/** One sentence for each: `Crash wash at bar 2 of "Pad" in "Chorus" is not in the sound: …`. */
export function failedTreatmentWarnings(doc: CoreDocument | null, failed: readonly CoreFailedTreatment[]): string[] {
  const said = failed.map((f) => {
    const [sceneId = '', trackId = ''] = f.trackKey.split('|');
    const scene = doc ? findCoreScene(doc.project, sceneId)?.scene : undefined;
    const track = scene?.tracks.find((t) => t.id === trackId);
    const label = Object.values(TREATMENT_SPECS).find((s) => s.type === f.type)?.label ?? f.type;
    const where = `${f.bar > 0 ? ` at bar ${f.bar}` : ''}${track ? ` of "${track.name}"` : ''}${scene ? ` in "${scene.name}"` : ''}`;
    const why = f.notYet ? 'this version does not play it yet' : f.reason || 'it could not be made';
    return `${label}${where} is not in the sound: ${why}.`;
  });
  // A section played several times names the same one once.
  return [...new Set(said)];
}
