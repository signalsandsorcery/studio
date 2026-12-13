/**
 * The web player's loop: the page's loop range (S-177; earlier, one instance's
 * span) in seconds, and where the audio goes when it runs past it. Pure, so tested.
 * The span comes from the page's document; the audio is the last synced mix,
 * so they line up once the edits have synced.
 */
import { lowerLiteral, type ArrangementDoc, type InstanceId, type SceneCatalog } from '@signalsandsorcery/arranger-contract';

export interface LoopRegion {
  instanceId: InstanceId;
  startSec: number;
  endSec: number;
}

/** An instance's span at `bpm`, or null when it isn't on the timeline. */
export function instanceLoop(doc: ArrangementDoc, catalog: SceneCatalog, bpm: number, instanceId: InstanceId): LoopRegion | null {
  const marker = lowerLiteral(doc, catalog).markers.find((m) => m.instanceId === instanceId);
  if (!marker || !(bpm > 0) || !(marker.lengthBeats > 0)) return null;
  return { instanceId, startSec: (marker.startBeat * 60) / bpm, endSec: ((marker.startBeat + marker.lengthBeats) * 60) / bpm };
}

/**
 * The page's loop (S-177, D-074): ON by default over the WHOLE arrangement —
 * kept as `range: null`, so it follows the length as edits land; a range the
 * user set is kept (clamped to the timeline as it shrinks).
 */
export interface PageLoop {
  range: { startBeat: number; endBeat: number } | null;
  enabled: boolean;
}

export const DEFAULT_PAGE_LOOP: PageLoop = { range: null, enabled: true };

/** The timeline's loop prop from the page's loop. */
export function timelineLoop(state: PageLoop, totalBeats: number): { startBeat: number; endBeat: number; enabled: boolean } {
  const range = state.range && state.range.startBeat < Math.min(state.range.endBeat, totalBeats) ? state.range : null;
  return range
    ? { startBeat: range.startBeat, endBeat: Math.min(range.endBeat, totalBeats), enabled: state.enabled }
    : { startBeat: 0, endBeat: totalBeats, enabled: state.enabled };
}

/** The page's loop from the timeline's change: the whole arrangement goes back to following its length. */
export function pageLoop(next: { startBeat: number; endBeat: number; enabled: boolean }, totalBeats: number): PageLoop {
  const whole = next.startBeat <= 0 && next.endBeat >= totalBeats;
  return { range: whole ? null : { startBeat: next.startBeat, endBeat: next.endBeat }, enabled: next.enabled };
}

/** The player's loop in seconds: null while it's off (or empty). */
export function loopSeconds(loop: { startBeat: number; endBeat: number; enabled: boolean }, bpm: number): Pick<LoopRegion, 'startSec' | 'endSec'> | null {
  if (!loop.enabled || !(bpm > 0) || !(loop.endBeat > loop.startBeat)) return null;
  return { startSec: (loop.startBeat * 60) / bpm, endSec: (loop.endBeat * 60) / bpm };
}

/** Where playback continues from `sec`: back to the loop's start once it reaches the end (or before the start). */
export function loopedTime(sec: number, loop: Pick<LoopRegion, 'startSec' | 'endSec'> | null): number {
  if (!loop) return sec;
  return sec >= loop.endSec || sec < loop.startSec ? loop.startSec : sec;
}
