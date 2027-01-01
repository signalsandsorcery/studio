/**
 * Finished takes that are not on a track yet, because their scene or the panel was closed when the recording ended. A new
 * track goes to the scene that is open, so they wait here, outside the panel, until the Recorder is open in their scene.
 */
import type { RecordingChunkFinalizedEvent, RecordingTargetInfo } from '@signalsandsorcery/plugin-sdk';

/** Where a recording was made. The tempo and length its scene had then decide where its takes start. */
export interface RecordingPlace {
  projectId: string | null;
  sceneId: string;
  target: RecordingTargetInfo | null;
  /** It ran before its scene, and its takes say where the scene began. */
  takeFirst?: boolean;
}
/** `from`: the first take that is not on a track. The ones before it say where it starts. */
interface Held { place: RecordingPlace; chunks: RecordingChunkFinalizedEvent[]; from: number }

let held: Held[] = [];
const listeners = new Set<() => void>();

export function holdTakes(place: RecordingPlace, chunks: RecordingChunkFinalizedEvent[], from: number): void {
  held.push({ place, chunks, from });
  for (const listener of [...listeners]) listener();
}

/** They leave the list with this call, so that they are placed once. */
export function takeWaiting(projectId: string | null, sceneId: string): Held[] {
  const here = ({ place }: Held): boolean => place.projectId === projectId && place.sceneId === sceneId;
  const found = held.filter(here);
  held = held.filter((one) => !here(one));
  return found;
}

export function onTakesHeld(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
