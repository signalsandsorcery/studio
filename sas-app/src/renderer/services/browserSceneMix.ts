/** What moves a scene's sound, worked out from its tracks: the same for playing it and for writing it to a file. */
import type { AnimationSpec } from '../../shared/types/plugin-sdk.types';
import type { BrowserPanelBus } from '../../shared/sasplay/panel-bus';
import { trackAnimations } from './browserAnimations';
import { busShape, sceneKicks, type BusShape } from './browserBusShape';
import { clipLength } from './browserLoopWindow';

type Notes = Parameters<typeof clipLength>[0];
export interface ShapedTrack {
  pluginId?: string;
  role?: string | null;
  midiNotes?: Notes & ReadonlyArray<{ pitch: number; startBeat: number; velocity: number }>;
  loopBeats?: number;
  /** The volume curve, drawn or from a fade. */
  lane?: BusShape['lane'];
}
export interface SceneTime { barQn: number; sceneQn: number; bpm: number }

/** The ducking and Motion of each panel, and the curve, ducking and Motion of each track. */
export function sceneShapes(
  tracks: ReadonlyMap<string, ShapedTrack>, panels: ReadonlyMap<string, BrowserPanelBus>,
  animations: readonly AnimationSpec[], { barQn, sceneQn, bpm }: SceneTime,
): { panels: Map<string, BusShape>; tracks: Map<string, BusShape> } {
  const parts = new Map(Array.from(tracks, ([id, t]) => [id, {
    pluginId: t.pluginId, role: t.role, notes: t.midiNotes ?? [], loopQn: clipLength(t.midiNotes ?? [], t.loopBeats, barQn),
  }]));
  const shapes = { panels: new Map<string, BusShape>(), tracks: new Map<string, BusShape>() };
  for (const [id, panel] of panels) {
    // Ducking follows the kicks as they are now, so an edited kick moves the dip with it.
    const shape = busShape(panel, () => sceneKicks(parts.values(), id, sceneQn), barQn, sceneQn);
    if (shape) shapes.panels.set(id, shape);
  }
  const animated = trackAnimations(animations, parts, { barQn, loopLengthQn: sceneQn, bpm });
  for (const [id, track] of tracks) {
    const { duck = null, motion = null, lane = track.lane } = { ...animated.get(id), ...(track.lane ? { lane: track.lane } : {}) };
    if (lane || duck || motion) shapes.tracks.set(id, { duck, motion, ...(lane ? { lane } : {}), loopQn: sceneQn });
  }
  return shapes;
}
