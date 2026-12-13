/**
 * @jest-environment node
 *
 * S-411: the app's mirror of the SDK 3.24.0 track-onsets surface is the SDK's, exactly (compile-time: `Equals` is
 * mutual and exact, so a field added, renamed, loosened or tightened on either side fails tsc), and the PluginHost
 * method is compared by signature. At runtime: the SDK's pure half the host imports from main resolves.
 */
import type * as Sdk from '@signalsandsorcery/plugin-sdk/track-onsets';
import type { PluginHost as SdkPluginHost } from '@signalsandsorcery/plugin-sdk';
import {
  TRACK_ONSETS_BUSY_REASONS as SDK_BUSY_REASONS,
  TRACK_ONSETS_LIMITS,
  finishTrackOnsets,
  resolveTrackOnsetsMaxCount,
} from '@signalsandsorcery/plugin-sdk/track-onsets';
import type * as App from '../plugin-sdk.types';
import { TRACK_ONSETS_BUSY_REASONS } from '../plugin-sdk.types';

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

const TYPE_PARITY: [
  Equals<App.TrackOnsets, Sdk.TrackOnsets>,
  Equals<App.TrackOnset, Sdk.TrackOnset>,
  Equals<App.ReadTrackOnsetsOptions, Sdk.ReadTrackOnsetsOptions>,
  Equals<App.TrackOnsetsBusyReason, Sdk.TrackOnsetsBusyReason>,
  Equals<typeof TRACK_ONSETS_BUSY_REASONS, typeof SDK_BUSY_REASONS>,
  Equals<Pick<App.PluginHost, 'readTrackOnsets'>, Pick<SdkPluginHost, 'readTrackOnsets'>>,
] = [true, true, true, true, true, true];

describe('SDK 3.24.0 track-onsets parity (S-411)', () => {
  it('the mirrored types and the optional PluginHost method equal the SDK\'s (compile-time)', () => {
    expect(TYPE_PARITY.every(Boolean)).toBe(true);
  });

  it('the busy reasons are the SDK\'s, in its order', () => {
    expect(TRACK_ONSETS_BUSY_REASONS).toEqual(SDK_BUSY_REASONS);
    expect([...TRACK_ONSETS_BUSY_REASONS]).toEqual(['TRANSPORT_PLAYING', 'TRANSITION_RENDER_IN_PROGRESS']);
  });

  it('the subpath the main process imports resolves, with the limits the host validates against', () => {
    expect(TRACK_ONSETS_LIMITS).toEqual({ defaultMaxCount: 512, maxCount: 4096 });
    expect(resolveTrackOnsetsMaxCount({ maxCount: 4096 })).toBe(4096);
    expect(resolveTrackOnsetsMaxCount({ maxCount: 4097 })).toBeNull();
    expect(finishTrackOnsets({ times: [0.5], sampleRate: 48000, durationSec: 1, bpm: 120 }).onsets).toEqual([{ timeSec: 0.5, beat: 1, strength: 1 }]);
  });
});
