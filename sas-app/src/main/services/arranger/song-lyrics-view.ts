/**
 * The song's words as they are shown and pinned: what `lyrics_get` answers, and the edits that pin each section to the
 * take that sings it. Pure, so Desktop's tools and the Web page share it.
 */
import { altGroupUnits, type ArrangementDoc, type Op, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { isSectionTakeStale, resolveSectionLines } from '@signalsandsorcery/plugin-sdk/song-lyrics';
import type { SectionLyricsStatus, SongLyrics, SongLyricsSectionView, SongLyricsView } from '../../../shared/types/song-lyrics.types';
import type { ChorusPlacement } from '../../../shared/song-lyrics/chorus-rule';
import type { ArrangementSummaryView } from './arrangement-editing';
import { placementsOf } from './song-lyrics-store';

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

// ─── take pinning ────────────────────────────────────────────────────────────────────────────────────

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
