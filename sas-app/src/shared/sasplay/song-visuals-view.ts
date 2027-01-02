/**
 * What the Video tab shows and sends: the song's scenes as they will be published, each with the stretch of the
 * film that lies under it and the clip it has now. The same words on both sides of the window's boundary.
 */
import type { JoinStyle, Storyboard, StoryboardClip } from './song-visuals';

/** One scene of the published song. */
export interface SongVisualsRow {
  readonly sceneId: string;
  readonly name: string;
  readonly bars: number;
  /** Where this scene first plays in the song, and for how long: the stretch a film cut to the song has for it. */
  readonly startMs: number;
  readonly lengthMs: number;
  /** The clip this scene will be published with, if any. */
  readonly clip: StoryboardClip | null;
}

export interface SongVisualsView {
  readonly projectId: string;
  readonly storyboard: Storyboard;
  readonly baseAddress: string;
  /** The folder with the ready files: what the artist puts at the base address. */
  readonly packFolder: string;
  readonly rows: readonly SongVisualsRow[];
  /** Clips the song will be published without: their part of the arrangement moved or is gone. */
  readonly strayClips: readonly string[];
  /** Said once, when a damaged record was set aside on this read. */
  readonly note?: string;
}

/** What the window may change of a clip. */
export interface SongVisualsClipChange {
  readonly film: string;
  readonly inMs: number;
  readonly outMs: number;
  readonly tailHandleMs: number;
  readonly overflow: StoryboardClip['overflow'];
  readonly focalPoint: readonly [number, number];
}

export interface SongVisualsChange {
  readonly joinStyle: JoinStyle;
  readonly clips: Readonly<Record<string, SongVisualsClipChange>>;
  readonly baseAddress: string;
}

export interface SongVisualsProgress {
  readonly projectId: string;
  readonly what: 'film' | 'pictures';
  readonly done: number;
  readonly of: number;
}

export type SongVisualsReply<T = SongVisualsView> = { ok: true; data: T } | { ok: false; errorCode: string; error: string };

/** What asking the address for the song's picture files found: `words` says it; `ok` when nothing is wrong. */
export interface SongVisualsAddressCheck {
  ok: boolean;
  words: string;
  files: number;
  missing: { file: string; status: number }[];
  unshared: string[];
  unreachable: { file: string; why: string }[];
}

export const SONG_VISUALS_PROGRESS_CHANNEL = 'songVisuals:progress';
