/**
 * What decides how a track sounds over one pass of its scene, as one short text: the track as the document holds it,
 * plus the scene's length and meter and the project's tempo. Equal texts mean an equal `readTrackOnsets` reading.
 *
 * `readTrackOnsets` keeps its readings by it, and `listSceneAudioTracks` gives it to the panels (`soundSignature`), so that
 * what a panel keeps and what the host keeps go out of date together.
 */
import { createHash } from 'crypto';

import type { CoreScene, CoreTrack } from './core-document';

/** `notes`: how many MIDI notes the track's clip has; null when that was not read. */
export function trackSoundSignature(track: CoreTrack, scene: CoreScene, tempo: number, notes: number | null): string {
  const parts = {
    track: { chain: track.chain, audioClips: track.audioClips, levelDb: track.levelDb, pan: track.pan, muted: track.muted, meta: track.meta, data: track.data, volumeAutomation: track.volumeAutomation ?? [], clipId: track.clipId, notes },
    bars: scene.lengthBars,
    meter: `${scene.meter.num}/${scene.meter.den}`,
    tempo,
  };
  return createHash('md5').update(JSON.stringify(parts)).digest('hex');
}
