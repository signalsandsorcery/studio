/**
 * S-406 (D-206) — the song lyric document's storage: ONE `plugin_data` row per arrangement, in a host namespace
 * (`plugin_id 'sas:lyrics'`, `scope 'arrangement'`, `scope_id <arrangementId>`, `key 'song'`), the precedent being
 * the compose-mute-split marker (`compose-mute-split-marker.ts`). No migration; the `.sas` already carries every
 * `plugin_data` row of the project and `remapArrangementScopedEntry` (arrangement-remap.ts) remaps this one.
 *
 * NEVER in the arrangement document: the doc is CAS-synced to the cloud and shown by the web app; the words stay
 * desktop state until the export carries them (no contract bump, no sync payload change).
 *
 * Every query is project-scoped (`project_id = ?`). The value is the SDK's `SongLyrics` JSON as the SDK rules
 * (`@signalsandsorcery/plugin-sdk/song-lyrics`) return it. S-591C: the music-DB writer is gone (the core document
 * is written by core-song-lyrics.ts); the reader stays for its remaining callers.
 *
 * Also here, pure: the placements of an arrangement document (`{ instanceId, sceneId }` in song order) and the
 * lifecycle that follows arrangement edits (§3.1): an instance added → an empty section (or its spare words back,
 * for an undo of a delete); an instance removed → its words move to `spare` (never lost); a reorder, link, unlink or
 * relabel → nothing.
 */
import type Database from 'better-sqlite3';
import { orderedInstances, type ArrangementDoc, type Instance } from '@signalsandsorcery/arranger-contract';
import { emptySongLyricsSection } from '@signalsandsorcery/plugin-sdk/song-lyrics';
import type { SongLyrics, SongLyricsSection, SongLyricsSpareVerse } from '../../../shared/types/song-lyrics.types';
import type { ChorusPlacement } from '../../../shared/song-lyrics/chorus-rule';

// S-550 A2: the constants and the parser live in song-lyrics-parse.ts (pure); re-exported here unchanged.
import { parseSongLyrics, SONG_LYRICS_KEY, SONG_LYRICS_PLUGIN_ID, SONG_LYRICS_SCOPE } from './song-lyrics-parse';
export { parseSongLyrics, SONG_LYRICS_KEY, SONG_LYRICS_PLUGIN_ID, SONG_LYRICS_SCOPE } from './song-lyrics-parse';

/** The arrangement's document, or null (none written yet, or plugin_data absent in a minimal DB). */
export function readSongLyrics(db: Database.Database, projectId: string, arrangementId: string): SongLyrics | null {
  try {
    const row = db
      .prepare(`SELECT value FROM plugin_data WHERE plugin_id = ? AND project_id = ? AND scope = ? AND scope_id = ? AND key = ?`)
      .get(SONG_LYRICS_PLUGIN_ID, projectId, SONG_LYRICS_SCOPE, arrangementId, SONG_LYRICS_KEY) as { value?: unknown } | undefined;
    if (typeof row?.value !== 'string') return null;
    const doc = parseSongLyrics(row.value);
    // The row's scope id is the truth (an imported row is re-keyed by scope id first).
    return doc ? { ...doc, arrangementId } : null;
  } catch {
    return null;
  }
}

/** An arrangement document's placements in song order (instances whose variant is gone are skipped). */
export function placementsOf(doc: ArrangementDoc): ChorusPlacement[] {
  const out: ChorusPlacement[] = [];
  for (const inst of orderedInstances(doc) as Instance[]) {
    const variant = doc.variants[inst.variantId];
    if (!variant) continue;
    out.push({ instanceId: String(inst.id), sceneId: String(variant.sceneId) });
  }
  return out;
}

/** What the lifecycle did to a document. */
export interface SongLyricsReconcile {
  doc: SongLyrics;
  /** Sections added, restored, moved to spare or unlinked. */
  instanceIds: string[];
}

/**
 * Follow an arrangement edit (pure). Null when nothing changes (a reorder, link, unlink, relabel).
 * - A section whose placement is gone moves to `spare` (`from` = its id) when it has words; any section repeating it
 *   (`sameAs`) keeps the words as its own.
 * - A new placement gets an empty section, or, when `spare` holds words that came FROM that instance id (an undo of
 *   the delete), those words back. Its `voiceTrackDbId` is the reading another section of its scene names (song
 *   order), else null: the placement's scene already sings with it there.
 */
export function reconcileSongLyrics(doc: SongLyrics, placements: readonly ChorusPlacement[], now: number): SongLyricsReconcile | null {
  const placed = new Map(placements.map((p: ChorusPlacement) => [p.instanceId, p.sceneId]));
  const sections: Record<string, SongLyricsSection> = { ...doc.sections };
  let spare: SongLyricsSpareVerse[] = [...doc.spare];
  const changed: string[] = [];

  for (const [id, s] of Object.entries(doc.sections)) {
    if (placed.has(id)) continue;
    delete sections[id];
    changed.push(id);
    if (s.lines.some((l: string) => l.trim() !== '')) spare.push({ sceneId: s.sceneId, voiceTrackDbId: s.voiceTrackDbId, lines: [...s.lines], from: id });
  }
  for (const [id, s] of Object.entries(sections)) {
    if (s.sameAs && !sections[s.sameAs]) {
      const { sameAs: _gone, ...rest } = s;
      void _gone;
      sections[id] = rest;
      if (!changed.includes(id)) changed.push(id);
    }
  }
  for (const p of placements) {
    if (sections[p.instanceId]) continue;
    const back = spare.findIndex((v: SongLyricsSpareVerse) => v.from === p.instanceId && v.sceneId === p.sceneId);
    if (back >= 0) {
      const verse = spare[back];
      spare = spare.filter((_v: SongLyricsSpareVerse, i: number) => i !== back);
      sections[p.instanceId] = { ...emptySongLyricsSection(p.sceneId), voiceTrackDbId: verse.voiceTrackDbId, lines: [...verse.lines], writtenAt: now };
    } else {
      const sibling = placements.find((q: ChorusPlacement) => q.sceneId === p.sceneId && q.instanceId !== p.instanceId && sections[q.instanceId]?.voiceTrackDbId);
      sections[p.instanceId] = { ...emptySongLyricsSection(p.sceneId), voiceTrackDbId: sibling ? sections[sibling.instanceId].voiceTrackDbId : null };
    }
    changed.push(p.instanceId);
  }
  if (changed.length === 0) return null;
  return { doc: { ...doc, sections, spare, updatedAt: now }, instanceIds: changed };
}
