/**
 * One write of the song's words, planned on the document as it is: the patch's rules, the chorus rule for host writers and
 * who may write a section. Pure, so Desktop's tools and the Web page share it; each saves the result its own way.
 */
import { applySongLyricsPatch, SONG_LYRICS_PATCH_KEYS } from '@signalsandsorcery/plugin-sdk/song-lyrics';
import { chorusRepeatPatches, type RepeatPatch } from '../../../shared/song-lyrics/chorus-rule';
import type { SongLyrics, SongLyricsSectionPatch, SongLyricsWriteFailure } from '../../../shared/types/song-lyrics.types';
import type { SongLyricsTarget } from './song-lyrics-view';

export type LyricsFailure = { ok: false; reason: SongLyricsWriteFailure; detail: string };

/** The patch of a call: `patch` verbatim (the plugin path: unknown fields reach the SDK rules and are refused), or the known flat fields. */
export function patchOfParams(params: Record<string, unknown>): unknown {
  if (params.patch !== undefined) return params.patch;
  const out: Record<string, unknown> = {};
  for (const key of SONG_LYRICS_PATCH_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
    const value = params[key];
    // The CLI / the tab may pass the lines as one text: one phrase per line.
    out[key] = key === 'lines' && typeof value === 'string' ? value.split(/\r?\n/) : value;
  }
  return out;
}

/** Who may write a section: not a plugin while another plugin's track sings it. `ownerOf` answers undefined for a track that is gone. */
export function lyricsOwnershipFailure(
  pluginId: string,
  doc: SongLyrics | null,
  instanceId: string,
  patch: SongLyricsSectionPatch,
  ownerOf: (trackId: string) => string | null | undefined
): LyricsFailure | null {
  const current = doc?.sections[instanceId]?.voiceTrackDbId;
  if (current) {
    const owner = ownerOf(current);
    if (owner !== undefined && owner !== pluginId) return { ok: false, reason: 'not-owned', detail: `Section "${instanceId}" is sung by another plugin's track` };
  }
  const claim = patch !== null && typeof patch === 'object' ? patch.voiceTrackDbId : undefined;
  if (typeof claim === 'string' && ownerOf(claim) !== pluginId) {
    return { ok: false, reason: 'not-owned', detail: `Track "${claim}" is not owned by plugin "${pluginId}"` };
  }
  return null;
}

export interface PlannedLyrics {
  doc: SongLyrics;
  changed: boolean;
  instanceIds: string[];
  description?: boolean;
  repeats: RepeatPatch[];
}

/** One section's write planned on `before`. */
export function planSection(before: SongLyrics | null, t: Pick<SongLyricsTarget, 'arrangementId' | 'placements'>, instanceId: string, patch: SongLyricsSectionPatch, chorusRule: boolean, now: number): PlannedLyrics | LyricsFailure {
  const ctx = { arrangementId: t.arrangementId, placements: t.placements, now };
  const r = applySongLyricsPatch(before, ctx, instanceId, patch);
  if (!r.ok) return { ok: false, reason: r.reason, detail: r.detail };
  let doc = r.doc;
  let changed = r.changed;
  const ids = [...(r.change.instanceIds ?? [])];
  const repeats: RepeatPatch[] = [];
  if (chorusRule && patch !== null && typeof patch === 'object' && typeof patch.role === 'string') {
    for (const link of chorusRepeatPatches(t.placements, doc, [instanceId])) {
      const linked = applySongLyricsPatch(doc, ctx, link.instanceId, { sameAs: link.sameAs });
      if (!linked.ok || !linked.changed) continue;
      doc = linked.doc;
      changed = true;
      for (const id of linked.change.instanceIds ?? []) if (!ids.includes(id)) ids.push(id);
      repeats.push(link);
    }
  }
  return { doc, changed, instanceIds: ids, repeats };
}

export function isLyricsFailure(v: PlannedLyrics | LyricsFailure): v is LyricsFailure {
  return (v as LyricsFailure).ok === false;
}
