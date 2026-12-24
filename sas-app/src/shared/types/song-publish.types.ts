/** Publishing the arrangement to the music site, on Web. */
import type { TransitionType } from '../sasplay/song-bridge';
import type { ArrangementIpcReply } from './arrangement-editor.types';

export interface PublishedSong {
  id: string;
  title: string;
  link: string;
  /** ISO time. */
  publishedAt: string;
  /** Shown to everybody on the music site. Without: only who has the link. */
  listed: boolean;
}

/** What the music site takes. */
export const MOST_SONG_BYTES = 16 * 1024 ** 2;
/** What a second of a full mix takes, more or less. Quiet and sparse music takes less. */
export const USUAL_BYTES_PER_SECOND = 125_000;

/** `checking`: the song site still reads the whole file. The link plays after that. */
export type PublishedSongState = 'live' | 'checking' | 'refused' | 'gone';

export interface SongPublishRequest {
  title: string;
  listed: boolean;
}

export interface MadeTransition {
  id: string;
  type: TransitionType;
  bars: number;
  /** Two bars before, the transition, two bars after. */
  sound: Blob;
  /** Something to listen for. */
  note?: string;
}

/** The place between two sections that follow each other. */
export interface SongJoin {
  id: string;
  from: string;
  to: string;
  /** Why no transition can be made here. */
  blocked?: string;
  /** How many bars a transition here can have. */
  bars: number[];
  made: MadeTransition[];
  /** The one that goes into the song. Without: the song goes on as it is arranged. */
  chosen: string | null;
}

export interface TransitionWish { join: string; type: TransitionType; bars: number }

export interface SongPublishing {
  /** What was made stays until the page is closed. */
  joins(): Promise<ArrangementIpcReply<SongJoin[]>>;
  /** Asks the account's service for one transition: each counts against the day's. `left`: how many the day still has. */
  makeTransition(wish: TransitionWish, progress: (message: string) => void, signal: AbortSignal): Promise<ArrangementIpcReply<{ joins: SongJoin[]; made: string; left: number | null }>>;
  chooseTransition(join: string, made: string | null): Promise<ArrangementIpcReply<SongJoin[]>>;
  /** The name to begin with, and the songs that were published from this project in this browser. */
  context(): Promise<ArrangementIpcReply<{ title: string; seconds: number; signedIn: boolean; songs: PublishedSong[] }>>;
  /** `progress` hears how far it is, in percent. Nothing is sent before the song is whole. */
  publish(request: SongPublishRequest, progress: (percent: number, message: string) => void, signal: AbortSignal): Promise<ArrangementIpcReply<{ song: PublishedSong; again: boolean }>>;
  /** `retryAfter`: seconds the song site asks to wait before the next question. */
  state(id: string): Promise<ArrangementIpcReply<{ state: PublishedSongState; retryAfter: number }>>;
  takeDown(id: string): Promise<ArrangementIpcReply<true>>;
}
