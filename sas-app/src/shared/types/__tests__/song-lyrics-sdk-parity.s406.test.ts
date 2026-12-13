/**
 * @jest-environment node
 *
 * S-406: the app's mirror of the SDK 3.24.0 song-lyrics surface is the SDK's, exactly. The type checks are
 * compile-time (tsc runs over this file): `Equals` is mutual and exact, so a field added, renamed, loosened or
 * tightened on either side fails the build; the PluginHost methods are compared by signature. At runtime: the host
 * advertises the SDK minor it mirrors.
 */
import type * as Sdk from '@signalsandsorcery/plugin-sdk/song-lyrics';
import type { PluginHost as SdkPluginHost } from '@signalsandsorcery/plugin-sdk';
import { PLUGIN_SDK_VERSION as SDK_PACKAGE_VERSION } from '@signalsandsorcery/plugin-sdk';
import type * as App from '../plugin-sdk.types';
import type { SectionLyrics, SpareVerse } from '../song-lyrics.types';
import { PLUGIN_SDK_VERSION } from '../../constants/sdk-version';

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

type Methods = 'getSongLyrics' | 'setSectionLyrics' | 'setSongDescription' | 'onSongLyricsChanged';

const TYPE_PARITY: [
  Equals<App.SongLyrics, Sdk.SongLyrics>,
  Equals<App.SongLyricsSection, Sdk.SongLyricsSection>,
  Equals<App.SongLyricsSpareVerse, Sdk.SongLyricsSpareVerse>,
  Equals<App.SongLyricsHint, Sdk.SongLyricsHint>,
  Equals<App.SongLyricsSectionPatch, Sdk.SongLyricsSectionPatch>,
  Equals<App.SongLyricsChange, Sdk.SongLyricsChange>,
  Equals<App.SongLyricsWriteFailure, Sdk.SongLyricsWriteFailure>,
  Equals<App.SongRole, Sdk.SongRole>,
  Equals<SectionLyrics, Sdk.SongLyricsSection>,
  Equals<SpareVerse, Sdk.SongLyricsSpareVerse>,
  Equals<Pick<App.PluginHost, Methods>, Pick<SdkPluginHost, Methods>>,
] = [true, true, true, true, true, true, true, true, true, true, true];

describe('SDK 3.24.0 song-lyrics parity (S-406)', () => {
  it('the mirrored types and the four optional PluginHost methods equal the SDK\'s (compile-time)', () => {
    expect(TYPE_PARITY.every(Boolean)).toBe(true);
  });

  it('the host advertises 3.24 (major.minor of the SDK it mirrors)', () => {
    expect(PLUGIN_SDK_VERSION).toBe('3.24.0');
    expect(PLUGIN_SDK_VERSION.split('.').slice(0, 2)).toEqual(SDK_PACKAGE_VERSION.split('.').slice(0, 2));
  });
});
