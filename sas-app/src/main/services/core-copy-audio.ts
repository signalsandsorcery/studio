import { randomUUID } from 'crypto';
import type { CoreTrack } from './core-document';
import type { CoreIntent } from './core-intents';

/** Legacy track.copyToScene omits ordinary clips. Restore them in the placement batch.
 * The package owns the media. A copy owns fresh clip IDs and no recording provenance. */
export function copyAudioIntents(source: CoreTrack, trackId: string): CoreIntent[] {
  return source.audioClips.map(({ source, rate, startFrames, offsetFrames, lengthFrames, gainDb, meta }, index) => ({
    command: 'audioClip.insert',
    params: {
      trackId,
      index,
      clip: { id: randomUUID(), source, rate, startFrames, offsetFrames, lengthFrames, gainDb,
        ...(meta && Object.keys(meta).length > 0 ? { meta } : {}) },
    },
  }));
}
