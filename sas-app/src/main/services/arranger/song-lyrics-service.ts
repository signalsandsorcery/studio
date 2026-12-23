/**
 * S-406 (D-206) — the song lyric document's host logic, shared by the `lyrics_*` tools (core-lyrics-handlers), the
 * plugin host mixin (`plugin-host-mixins/song-lyrics.ts`, SDK 3.24.0) and the arrangement lifecycle's
 * `lyrics:changed` event. The writes themselves run on the core document (core-lyrics-handlers, core-song-lyrics).
 *
 * Plugin writes reach the registry tool like every other writer (so the intent log carries the plugin actor); the
 * plugin's identity rides an AsyncLocalStorage the mixin sets (`runAsSongLyricsPluginWriter`), never a tool param:
 * an HTTP / MCP caller cannot claim to be a plugin, skip the ownership check or stamp `byPluginId`.
 *
 * Take pinning (D-206 #5): `planSongLyricsTakePins` turns every section whose `take` is set into ONE batch of
 * `set_instance_alt_pick { instanceId, groupId, order }` — groupId from the section's `voiceTrackDbId` through the
 * alt-group state the arrangement plays (`tracks.alt_group_id` in the catalog), order = that group's take unit.
 *
 * S-591C: the music-DB writers (writeSectionLyrics, writeSongDescription, followArrangementChange, the DB target and
 * ownership reads) are gone with their last callers.
 */
import { AsyncLocalStorage } from 'async_hooks';
import type { SongLyricsChange } from '../../../shared/types/song-lyrics.types';
import { makeDomainEvent, type DomainEvent } from '../../../shared/types/domain-events';

export * from './song-lyrics-view';

// ─── who is writing ─────────────────────────────────────────────────────────────────────────────────────────────

export interface SongLyricsPluginWriter {
  pluginId: string;
  /** The host's own bound project (never the renderer's). */
  projectId: string | null;
}

const pluginWriterStorage = new AsyncLocalStorage<SongLyricsPluginWriter>();

/** Run `fn` as a plugin's song-lyrics write (the mixin's path): the tool checks ownership and stamps `byPluginId`. */
export function runAsSongLyricsPluginWriter<T>(writer: SongLyricsPluginWriter, fn: () => Promise<T>): Promise<T> {
  return pluginWriterStorage.run(writer, fn);
}

/** The plugin writing, when the current call came through the plugin host; undefined for host writers. */
export function currentSongLyricsPluginWriter(): SongLyricsPluginWriter | undefined {
  return pluginWriterStorage.getStore();
}

/** The `lyrics:changed` event of a write (the registry stamps seq / actor / intent; the bus stamps direct emits). */
export function songLyricsChangedEvent(projectId: string, arrangementId: string, change: SongLyricsChange, cause: 'write' | 'arrangement'): DomainEvent {
  return makeDomainEvent('lyrics:changed', {
    projectId,
    arrangementId,
    ...(change.instanceIds && change.instanceIds.length > 0 ? { instanceIds: [...change.instanceIds] } : {}),
    ...(change.description ? { description: true } : {}),
    ...(change.byPluginId ? { byPluginId: change.byPluginId } : {}),
    cause,
  });
}
