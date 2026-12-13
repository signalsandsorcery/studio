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
import { altGroupUnits, type ArrangementDoc, type Op, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { isSectionTakeStale, resolveSectionLines } from '@signalsandsorcery/plugin-sdk/song-lyrics';
import type {
  SectionLyricsStatus,
  SongLyrics,
  SongLyricsChange,
  SongLyricsSectionView,
  SongLyricsView,
} from '../../../shared/types/song-lyrics.types';
import type { ChorusPlacement } from '../../../shared/song-lyrics/chorus-rule';
import { makeDomainEvent, type DomainEvent } from '../../../shared/types/domain-events';
import type { ArrangementSummaryView } from './arrangement-editing';
import { placementsOf } from './song-lyrics-store';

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

// ─── the bound arrangement ──────────────────────────────────────────────────────────────────────────────────────

export interface SongLyricsTarget {
  projectId: string;
  arrangementId: string;
  arrangement: ArrangementDoc;
  catalog: SceneCatalog;
  summary: ArrangementSummaryView;
  /** Song order, as `getArrangementOutline` has it (instances whose scene is gone are not placements). */
  placements: ChorusPlacement[];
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

// ─── the view (lyrics_get, the Lyrics tab) ───────────────────────────────────────────────────────────────────────

export function sectionStatus(doc: SongLyrics | null, instanceId: string): SectionLyricsStatus {
  const lines = resolveSectionLines(doc, instanceId);
  if (!lines.some((l: string) => l.trim() !== '')) return 'empty';
  if (isSectionTakeStale(doc, instanceId)) return 'take-stale';
  return doc?.sections[instanceId]?.renderedSig !== undefined ? 'rendered' : 'written';
}

/** The song in play order with its words (pure over a target and its document). */
export function songLyricsView(target: SongLyricsTarget, doc: SongLyrics | null, songWriters: readonly string[]): SongLyricsView {
  const placed = new Set(target.placements.map((p: ChorusPlacement) => p.instanceId));
  const seen = new Map<string, number>();
  const sections: SongLyricsSectionView[] = [];
  for (const inst of target.summary.instances) {
    if (!placed.has(inst.instanceId)) continue;
    const occurrence = (seen.get(inst.sceneId) ?? 0) + 1;
    seen.set(inst.sceneId, occurrence);
    const s = doc?.sections[inst.instanceId];
    sections.push({
      instanceId: inst.instanceId,
      sceneId: inst.sceneId,
      sceneName: inst.sceneName,
      label: inst.label,
      index: sections.length,
      occurrence,
      startBar: inst.startBar,
      bars: inst.lengthBars,
      lines: resolveSectionLines(doc, inst.instanceId),
      locks: s ? [...s.locks] : [],
      hints: s ? s.hints.map((h) => ({ ...h })) : [],
      role: s?.role ?? null,
      sameAs: s?.sameAs ?? null,
      take: s?.take ?? null,
      renderedSig: s?.renderedSig ?? null,
      voiceTrackDbId: s?.voiceTrackDbId ?? null,
      status: sectionStatus(doc, inst.instanceId),
      inDocument: !!s,
    });
  }
  return {
    projectId: target.projectId,
    arrangementId: target.arrangementId,
    description: doc?.description ?? '',
    sections,
    spare: doc ? doc.spare.map((v) => ({ ...v, lines: [...v.lines] })) : [],
    updatedAt: doc?.updatedAt ?? null,
    songWriters: [...songWriters].sort(),
  };
}

/** The registered whole-song writers: plugin skill tools named `plugin:<pluginId>:write_song_lyrics` (any plugin). */
export function songWriterTools(toolNames: readonly string[]): string[] {
  return toolNames.filter((n: string) => n.startsWith('plugin:') && n.endsWith(':write_song_lyrics')).sort();
}

// ─── take pinning (D-206 #5) ────────────────────────────────────────────────────────────────────────────────────

export interface TakePin {
  instanceId: string;
  groupId: string;
  /** 0-based take (the section's `take`). */
  take: number;
  /** The group's unit for that take: the `order` of `set_instance_alt_pick`. */
  order: number;
  /** Whether the instance already picked it. */
  unchanged: boolean;
}

export type TakePinSkip = 'no-voice-track' | 'not-a-takes-group' | 'take-out-of-range';

export interface TakePinPlan {
  ops: Op[];
  pins: TakePin[];
  skipped: Array<{ instanceId: string; reason: TakePinSkip }>;
}

/** The batch that pins every section whose `take` is set to that take (pure; only differences become ops). */
export function planSongLyricsTakePins(doc: SongLyrics | null, arrangement: ArrangementDoc, catalog: SceneCatalog): TakePinPlan {
  const out: TakePinPlan = { ops: [], pins: [], skipped: [] };
  if (!doc) return out;
  const units = altGroupUnits(catalog);
  for (const p of placementsOf(arrangement)) {
    const s = doc.sections[p.instanceId];
    if (!s || s.take === undefined) continue;
    if (!s.voiceTrackDbId) {
      out.skipped.push({ instanceId: p.instanceId, reason: 'no-voice-track' });
      continue;
    }
    const groupId = catalog.tracks.find((t) => String(t.id) === s.voiceTrackDbId)?.altGroupId;
    const groupUnits = groupId ? units.get(groupId) ?? [] : [];
    if (!groupId || groupUnits.length < 2) {
      out.skipped.push({ instanceId: p.instanceId, reason: 'not-a-takes-group' });
      continue;
    }
    const order = groupUnits[s.take];
    if (order === undefined) {
      out.skipped.push({ instanceId: p.instanceId, reason: 'take-out-of-range' });
      continue;
    }
    const inst = arrangement.instances[p.instanceId as keyof typeof arrangement.instances];
    const unchanged = inst?.altPicks?.[groupId] === order;
    out.pins.push({ instanceId: p.instanceId, groupId, take: s.take, order, unchanged });
    if (!unchanged && inst) out.ops.push({ op: 'set_instance_alt_pick', instanceId: inst.id, groupId, order });
  }
  return out;
}

export const SONG_LYRICS_TAKES_LABEL = 'Song lyrics: takes';
