// What a panel's ducking and Motion follow on Web: the scene's kicks, its bars and loop, and the audio clock. The sound is
// made in public/bus-shape/worklet.js.
import { deriveGhostOnsets, finalizeOnsets, kickHits, type KickOnsetResult, type RawOnset } from '../../shared/audio/kick-onsets';
import type { BrowserPanelBus } from '../../shared/sasplay/panel-bus';
import type { DuckSettings, MotionSettings } from '../../shared/sasplay/panel-shape';
import type { LoopWindow } from './browserLoopWindow';

/** What the worklet plays. Places and lengths are in quarter notes. */
export interface BusShape {
  duck: { amount: number; presetId: string; onsets: number[]; velocities: number[]; lengthQn: number } | null;
  motion: (MotionSettings & { barQn: number }) | null;
  /** A track's volume curve, in seconds from the scene's start. A bus has none. */
  lane?: Array<{ time: number; place: number }>;
  loopQn: number;
}
/** The tempo from each frame of the audio clock on, and the marked bars while there are any. */
export interface BusClock { parts: Array<{ frame: number; qn: number; bpm: number }>; window: LoopWindow | null }

/** A track as its ducking neighbours see it. `velocity` is 0 to 1; `loopQn` is how long the part is before it repeats. */
export interface KickTrack { pluginId?: string; role?: string | null; notes: ReadonlyArray<{ pitch: number; startBeat: number; velocity: number }>; loopQn: number }

/** Every kick a panel hears in one pass of the scene. A shorter part repeats, as it does when it plays. */
export function sceneKicks(tracks: Iterable<KickTrack>, exceptPlugin: string, sceneQn: number): KickOnsetResult {
  const hits: RawOnset[] = [];
  let count = 0;
  for (const track of tracks) {
    if (track.pluginId === exceptPlugin) continue;
    const once = kickHits(track.role ?? null, track.notes.map((n) => ({ pitch: n.pitch, startTime: n.startBeat, velocity: n.velocity * 127 })));
    if (once.length === 0) continue;
    count += 1;
    const every = track.loopQn > 0 ? track.loopQn : sceneQn;
    for (let from = 0; from < sceneQn - 1e-9; from += every) {
      for (const hit of once) {
        if (hit.qn < every && from + hit.qn < sceneQn) hits.push({ qn: from + hit.qn, velocity: hit.velocity });
      }
    }
  }
  return finalizeOnsets(hits, count);
}

const LENGTH_QN: Readonly<Record<DuckSettings['length'], number>> = { preset: 0, '1/8': 0.5, '1/4': 1, '1/2': 2, bar: 0 };

/** What a panel's saved ducking and Motion come to in this scene, or null when it has neither. */
export function busShape(bus: BrowserPanelBus | undefined, kicks: () => KickOnsetResult, barQn: number, sceneQn: number): BusShape | null {
  if (!bus?.duck && !bus?.motion) return null;
  const { duck, motion } = bus;
  const heard = duck?.source === 'kicks' ? kicks() : null;
  return {
    duck: duck ? {
      amount: duck.amount, presetId: duck.presetId, lengthQn: duck.length === 'bar' ? barQn : LENGTH_QN[duck.length],
      onsets: heard?.onsetsQn ?? deriveGhostOnsets(sceneQn, duck.source === 'eighths' ? 0.5 : 1),
      velocities: heard?.onsetVels ?? [],
    } : null,
    motion: motion ? { ...motion, barQn } : null,
    loopQn: sceneQn,
  };
}
