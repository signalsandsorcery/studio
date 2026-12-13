/**
 * S-496 (L5 slice S6, ADR 0006 D28; doc 12 §8.1): the song lyric document of an arrangement on a project of the
 * engine core. The legacy row (`plugin_data ('sas:lyrics', 'arrangement', <arrangementId>, 'song')`,
 * arranger/song-lyrics-store.ts) becomes an arrangement-scope side file: `pluginData.put {pluginId: 'sas:lyrics',
 * scope: 'arrangement', scopeId: <arrangementId>, key: 'song', value}`.
 *
 *   - Not undoable, never replayed; a plan rollback does not restore it (D28 *Plan rollback*: a regression from the
 *     legacy checkpoints, reported to mgmt for Steve with doc 12 Q5).
 *   - Answered at acceptance; durable at `event.sideFileChanged {committed: true}` (the returned `durable`).
 *   - `ifSha` is the read's sha, so a concurrent writer is refused `SIDE_CONFLICT` rather than overwritten; a read
 *     that found no file sends `ifSha: null` (the core's "must not exist"), so two creates never both land.
 *   - The core never deletes or remaps a side file: when an arrangement is removed (or imported under a new id), the
 *     app deletes (or re-puts) its lyrics itself ({@link deleteCoreSongLyrics}).
 * The arrangement is not served by the core yet (doc 12 §2.6), so S7 is this module's first caller; the lyric tools
 * stay `unsupported` on core projects until then.
 */

import { coreAppDataClient, pluginDataPath, sideWriteTracker, type SideWriteFate } from './core-app-data';
import type { CoreWriteResult } from './core-intents';
import { coreWriteOptions } from './core-write-context';
import { parseSongLyrics, SONG_LYRICS_KEY, SONG_LYRICS_PLUGIN_ID } from './arranger/song-lyrics-store';
import type { SongLyrics } from '../../shared/types/song-lyrics.types';

export interface CoreLyricsRead {
  doc: SongLyrics | null;
  sha: string | null;
}

/** The lyrics' package path (what `event.sideFileChanged` names). */
export function coreSongLyricsPath(arrangementId: string): string {
  return pluginDataPath(SONG_LYRICS_PLUGIN_ID, arrangementId, SONG_LYRICS_KEY);
}

export async function readCoreSongLyrics(arrangementId: string): Promise<CoreWriteResult<CoreLyricsRead>> {
  const r = await coreAppDataClient().pluginDataGet(SONG_LYRICS_PLUGIN_ID, arrangementId, [SONG_LYRICS_KEY]);
  if (!r.ok) return r;
  const hit = r.data[SONG_LYRICS_KEY] ?? null;
  if (!hit) return { ok: true, data: { doc: null, sha: null } };
  return { ok: true, data: { doc: parseSongLyrics(JSON.stringify(hit.value)), sha: hit.sha } };
}

export async function writeCoreSongLyrics(
  arrangementId: string,
  doc: SongLyrics,
  ifSha: string | null
): Promise<CoreWriteResult<{ sha: string | null; staged: boolean; durable: Promise<SideWriteFate> }>> {
  const r = await coreAppDataClient().pluginDataPut(SONG_LYRICS_PLUGIN_ID, arrangementId, SONG_LYRICS_KEY, doc, { actor: coreWriteOptions().actor, ifSha });
  if (!r.ok) return r;
  const durable = sideWriteTracker().track(coreSongLyricsPath(arrangementId), r.data.sha);
  return { ok: true, data: { sha: r.data.sha, staged: r.data.staged, durable } };
}

/** The arrangement was removed: its lyrics go too (the core never collects a listed side file). */
export async function deleteCoreSongLyrics(arrangementId: string): Promise<CoreWriteResult<{ durable: Promise<SideWriteFate> }>> {
  const r = await coreAppDataClient().pluginDataPut(SONG_LYRICS_PLUGIN_ID, arrangementId, SONG_LYRICS_KEY, null, { actor: coreWriteOptions().actor, delete: true });
  if (!r.ok) return r;
  // A delete is durable when the commit announces the path with `sha: null` (rework S3).
  return { ok: true, data: { durable: sideWriteTracker().track(coreSongLyricsPath(arrangementId), null) } };
}
