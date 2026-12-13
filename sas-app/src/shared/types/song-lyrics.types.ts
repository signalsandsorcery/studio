/**
 * S-406 (D-206): the song lyric document — one per arrangement, host-owned, keyed by placement (`instanceId`).
 *
 * The shapes ARE the SDK 3.24.0 ones (`SongLyrics*` in `plugin-sdk.types.ts`, mirrored verbatim from
 * `@signalsandsorcery/plugin-sdk`; the parity test `song-lyrics-sdk-parity.s406.test.ts` fails on any drift). This
 * module gives them the design's names (§3.1: `SectionLyrics`, `SpareVerse`) and adds the app-only views the
 * Lyrics tab and the `lyrics_*` tools share.
 *
 * Storage: one `plugin_data` row, `plugin_id 'sas:lyrics'`, `scope 'arrangement'`, `scope_id <arrangementId>`,
 * `key 'song'` (`main/services/arranger/song-lyrics-store.ts`). Never in the arrangement document, never synced.
 */
import type {
  SongLyrics,
  SongLyricsChange,
  SongLyricsHint,
  SongLyricsSection,
  SongLyricsSectionPatch,
  SongLyricsSpareVerse,
  SongLyricsWriteFailure,
  SongRole,
} from './plugin-sdk.types';

export type {
  SongLyrics,
  SongLyricsChange,
  SongLyricsHint,
  SongLyricsSection,
  SongLyricsSectionPatch,
  SongLyricsSpareVerse,
  SongLyricsWriteFailure,
  SongRole,
};

/** Design §3.1 name for one placement's words. */
export type SectionLyrics = SongLyricsSection;
/** Design §3.1 name for words without a placement. */
export type SpareVerse = SongLyricsSpareVerse;

/** A section's status in the Lyrics tab and `lyrics_get` (design §3.2). */
export type SectionLyricsStatus = 'empty' | 'written' | 'take-stale' | 'rendered';

/** One section of the song, in play order, with its words (what `lyrics_get` returns per section). */
export interface SongLyricsSectionView {
  instanceId: string;
  sceneId: string;
  sceneName: string;
  /** The label as the arrangement shows it ("Chorus (2)", or the scene name). */
  label: string;
  /** 0-based position in the song. */
  index: number;
  /** 1-based: which time its scene plays. */
  occurrence: number;
  startBar: number;
  bars: number;
  /** The words sung here (`sameAs` followed). */
  lines: string[];
  locks: number[];
  hints: SongLyricsHint[];
  role: string | null;
  sameAs: string | null;
  take: number | null;
  renderedSig: string | null;
  voiceTrackDbId: string | null;
  status: SectionLyricsStatus;
  /** Whether the document holds this section yet (an unwritten placement reads as empty). */
  inDocument: boolean;
}

/** What `lyrics_get` answers (`changes`). */
export interface SongLyricsView {
  projectId: string;
  arrangementId: string;
  description: string;
  sections: SongLyricsSectionView[];
  spare: SongLyricsSpareVerse[];
  updatedAt: number | null;
  /** Registered agent tools that write the whole song (plugin skills named `write_song_lyrics`), in name order. */
  songWriters: string[];
}
