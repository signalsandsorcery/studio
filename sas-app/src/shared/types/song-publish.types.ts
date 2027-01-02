/** Publishing the arrangement to the music site. */
import type { LeftOut } from '../left-out';
import type { ArrangementIpcReply } from './arrangement-editor.types';

export interface PublishedSong {
  id: string;
  title: string;
  link: string;
  /** ISO time. */
  publishedAt: string;
  /** Shown to everybody on the music site; false: only who has the link; null: not known. */
  listed: boolean | null;
}

/** What the music site takes. */
export const MOST_SONG_BYTES = 64 * 1024 ** 2;
export const MOST_SONG_SECONDS = 30 * 60;
/** What a second of a full mix takes, more or less. Quiet and sparse music takes less. */
export const USUAL_BYTES_PER_SECOND = 125_000;

/** `checking`: the song site still reads the whole file. The link plays after that. */
export type PublishedSongState = 'live' | 'checking' | 'refused' | 'gone';

/** What is not named stays as it is for a song that the site has already. A new one gets the project's name, for the link only. */
export interface SongPublishRequest {
  title?: string;
  listed?: boolean;
}

export interface SongPublishing {
  /**
   * The name to begin with, how many ways between two scenes have a transition, and the songs that this account published from
   * this project here. `switchedTo`: who is signed in ('' without a name), when another account has songs of this project.
   * `songsUnread`: that list cannot be read just now, so nobody can say that there are none.
   * `leftOut`: what the song will not have, as it is not heard in the Arranger.
   */
  context(): Promise<ArrangementIpcReply<{ title: string; seconds: number; transitions: number; signedIn: boolean; songs: PublishedSong[]; songsUnread?: true; switchedTo?: string; leftOut?: LeftOut }>>;
  /** `progress` hears how far it is, in percent. Nothing is sent before the song is whole. */
  publish(request: SongPublishRequest, progress: (percent: number, message: string) => void, signal: AbortSignal): Promise<ArrangementIpcReply<{ song: PublishedSong; again: boolean }>>;
  /** `retryAfter`: seconds the song site asks to wait before the next question. `why`: a sentence on what it found in a refused song. */
  state(id: string): Promise<ArrangementIpcReply<{ state: PublishedSongState; retryAfter: number; why?: string }>>;
  takeDown(id: string): Promise<ArrangementIpcReply<true>>;
  /** Shows a published song with the Glyphs that its scenes have in the project now. Its sound, link and plays stay. `reset`: with the site's own ones. */
  updateGlyphs(id: string, reset?: boolean): Promise<ArrangementIpcReply<{ scenes: number }>>;
}

/** The same through Desktop's bridge, which carries no signal: `stop` ends the one that is being made. */
export interface SongPublishBridge extends Pick<SongPublishing, 'context' | 'state' | 'takeDown' | 'updateGlyphs'> {
  start(request: SongPublishRequest): ReturnType<SongPublishing['publish']>;
  stop(): Promise<void>;
  onProgress(callback: (progress: { percent: number; message: string }) => void): () => void;
}
