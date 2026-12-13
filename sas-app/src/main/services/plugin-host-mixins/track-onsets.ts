

import { resolveTrackOnsetsMaxCount } from '@signalsandsorcery/plugin-sdk/track-onsets';

import { PluginError, type ReadTrackOnsetsOptions, type TrackOnsets } from '../../../shared/types/plugin-sdk.types';
import type { PluginHostImplCore } from '../plugin-host-impl';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * `readTrackOnsets` (SDK 3.24.0, S-411): where a track's hits land, measured from its audio as heard. This mixin only
 * gates and adapts; `track-onsets/read-track-onsets.ts` is the derivation (the bounce, the detector, strength, the
 * cache), host-free so the animate audio derive can reuse it.
 *
 * Read-only and NOT ownership-gated, like `readImportableTrackMidi`: the drum loops it reads belong to other panels,
 * and the id is a DB id (never `assertOwned`, which takes engine ids). `ipc-plugin-host.ts` runs it on the plugin's
 * SERIALIZED queue, like `exportTrackAudio` (a cold read is a bounce); the bound project is still captured once at
 * entry. It never stops the user's playback: playing → a retryable busy refusal (see read-track-onsets.ts).
 */
export function TrackOnsetsMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {
    async readTrackOnsets(trackDbId: string, opts?: ReadTrackOnsetsOptions): Promise<TrackOnsets | null> {
      const projectId = this.projectId;
      if (resolveTrackOnsetsMaxCount(opts) === null) {
        throw new PluginError('VALIDATION_ERROR', 'maxCount must be an integer from 1 to 4096');
      }
      if (!projectId) return null;
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('track-onsets: the music DB rows');
    }
  };
}
