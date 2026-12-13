/**
 * S-550 slice A2 (note §1 S11, §2.0): the PURE part of song-lyrics-store.ts (the song lyric document's constants and
 * its parser), so the copy converter's stage A can read and remap a `sas:lyrics` / `song` value with v1's own rules
 * and no DB access. song-lyrics-store.ts re-exports every name; behaviour is unchanged.
 */
import { SONG_LYRICS_VERSION } from '@signalsandsorcery/plugin-sdk/song-lyrics';
import type { SongLyrics, SongLyricsSection, SongLyricsSpareVerse } from '../../../shared/types/song-lyrics.types';
import type { PluginDataScope } from '../../../shared/types/plugin-data';

export const SONG_LYRICS_PLUGIN_ID = 'sas:lyrics';
export const SONG_LYRICS_KEY = 'song';
export const SONG_LYRICS_SCOPE: PluginDataScope = 'arrangement';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x: unknown) => typeof x === 'string');
const isIndexArray = (v: unknown): v is number[] => Array.isArray(v) && v.every((x: unknown) => typeof x === 'number' && Number.isInteger(x) && x >= 0);

function parseSection(v: unknown): SongLyricsSection | null {
  if (!isRecord(v) || typeof v.sceneId !== 'string' || !isStringArray(v.lines)) return null;
  const hints = Array.isArray(v.hints)
    ? v.hints.filter(
        (h: unknown): h is SongLyricsSection['hints'][number] =>
          isRecord(h) && (h.role === 'user' || h.role === 'model') && typeof h.text === 'string' && typeof h.at === 'number'
      )
    : [];
  const section: SongLyricsSection = {
    sceneId: v.sceneId,
    voiceTrackDbId: typeof v.voiceTrackDbId === 'string' && v.voiceTrackDbId ? v.voiceTrackDbId : null,
    lines: [...v.lines],
    locks: isIndexArray(v.locks) ? [...v.locks] : [],
    hints: hints.map((h) => ({ role: h.role, text: h.text, at: h.at })),
  };
  if (typeof v.role === 'string' && v.role) section.role = v.role;
  if (typeof v.sameAs === 'string' && v.sameAs) section.sameAs = v.sameAs;
  if (typeof v.take === 'number' && Number.isInteger(v.take) && v.take >= 0) section.take = v.take;
  if (typeof v.renderedSig === 'string' && v.renderedSig) section.renderedSig = v.renderedSig;
  if (typeof v.writtenAt === 'number' && Number.isFinite(v.writtenAt)) section.writtenAt = v.writtenAt;
  return section;
}

function parseSpare(v: unknown): SongLyricsSpareVerse | null {
  if (!isRecord(v) || typeof v.sceneId !== 'string' || !isStringArray(v.lines)) return null;
  return {
    sceneId: v.sceneId,
    voiceTrackDbId: typeof v.voiceTrackDbId === 'string' && v.voiceTrackDbId ? v.voiceTrackDbId : null,
    lines: [...v.lines],
    ...(typeof v.from === 'string' && v.from ? { from: v.from } : {}),
  };
}

/** A stored value as a document, or null when it is not one (a malformed section or spare verse is dropped). */
export function parseSongLyrics(raw: string): SongLyrics | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== SONG_LYRICS_VERSION || typeof parsed.arrangementId !== 'string') return null;
  const sections: Record<string, SongLyricsSection> = {};
  if (isRecord(parsed.sections)) {
    for (const [id, s] of Object.entries(parsed.sections)) {
      const section = parseSection(s);
      if (section) sections[id] = section;
    }
  }
  const spare = Array.isArray(parsed.spare) ? parsed.spare.map(parseSpare).filter((s): s is SongLyricsSpareVerse => s !== null) : [];
  return {
    version: SONG_LYRICS_VERSION,
    arrangementId: parsed.arrangementId,
    description: typeof parsed.description === 'string' ? parsed.description : '',
    sections,
    spare,
    updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
  };
}

