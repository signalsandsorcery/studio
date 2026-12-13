/**
 * @jest-environment node
 *
 * S-413: the app's mirror of the SDK 3.24.0 `listSceneAudioTracks` surface is the SDK's, exactly (compile-time
 * `Equals`, mutual and exact), and the SDK's feature probe the plugins use recognises the host method.
 */
import type { PluginHost as SdkPluginHost, SceneAudioTrackSummary as SdkSceneAudioTrackSummary } from '@signalsandsorcery/plugin-sdk';
import { hasSceneAudioTracks } from '@signalsandsorcery/plugin-sdk/track-onsets';
import type * as App from '../plugin-sdk.types';

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

const TYPE_PARITY: [
  Equals<App.SceneAudioTrackSummary, SdkSceneAudioTrackSummary>,
  Equals<Pick<App.PluginHost, 'listSceneAudioTracks' | 'listSceneTracks'>, Pick<SdkPluginHost, 'listSceneAudioTracks' | 'listSceneTracks'>>,
] = [true, true];

describe('SDK 3.24.0 listSceneAudioTracks parity (S-413)', () => {
  it('the mirrored type and the optional PluginHost method equal the SDK\'s (compile-time)', () => {
    expect(TYPE_PARITY.every(Boolean)).toBe(true);
  });

  it('hasSceneAudioTracks recognises a host with the method', () => {
    expect(hasSceneAudioTracks({ listSceneAudioTracks: async () => [] })).toBe(true);
    expect(hasSceneAudioTracks({})).toBe(false);
  });
});
