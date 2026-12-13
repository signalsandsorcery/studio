/** S-406: runtime guards for song-lyrics values crossing IPC (the renderer never trusts an untyped payload). */
import type { SongLyrics, SongLyricsChange } from '../types/song-lyrics.types';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A song lyric document's envelope (version 1, its arrangement, sections and spare). Fields are the host's. */
export function isSongLyricsDoc(v: unknown): v is SongLyrics {
  return (
    isRecord(v) &&
    v.version === 1 &&
    typeof v.arrangementId === 'string' &&
    typeof v.description === 'string' &&
    isRecord(v.sections) &&
    Array.isArray(v.spare) &&
    typeof v.updatedAt === 'number'
  );
}

/** An `onSongLyricsChanged` change: every field optional, each of its type when present. */
export function isSongLyricsChange(v: unknown): v is SongLyricsChange {
  if (!isRecord(v)) return false;
  if (v.instanceIds !== undefined && !(Array.isArray(v.instanceIds) && v.instanceIds.every((x: unknown) => typeof x === 'string'))) return false;
  if (v.description !== undefined && typeof v.description !== 'boolean') return false;
  if (v.byPluginId !== undefined && typeof v.byPluginId !== 'string') return false;
  return true;
}
