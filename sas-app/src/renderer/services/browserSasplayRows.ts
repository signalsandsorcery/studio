/**
 * What a .sasplay track says about its row in the panel: its place, its part in a group of voices, and its fade. All
 * optional, so a reader that does not know a field leaves it out. Only the fields named here enter or leave a file: the
 * rest of what a panel keeps (prompts, sound history, settings) is never written.
 */

import { asCrossfadeMeta, type CrossfadeMeta } from '../../shared/transition/crossfade-meta';
import { asFadeMeta, type FadeMeta } from '../../shared/transition/fade-meta';
import { PANEL_TRACK_ORDER_KEY, type BrowserPluginStateStore, type BrowserPluginTrack } from './browserPluginState';

/** The panels' families of voices, each kept under `track:<id>:<family>`. */
const VOICE_FAMILIES = ['bassVoice', 'padVoice', 'arpVoice', 'ensembleVoice', 'text2voiceVoice'] as const;
type VoiceFamily = (typeof VOICE_FAMILIES)[number];
const MAX_TEXT = 200;

export interface SasplayVoice {
  family: VoiceFamily;
  /** Shared by the voices of one group. */
  groupId: string;
  voiceIndex: number;
  label: string;
  /** Bass: which part of the line this voice plays. */
  partition?: string;
  /** Ensemble: the voice's part. */
  role?: string;
}

export interface SasplayRowFields {
  /** The row's place among its panel's rows in the scene, from 0. Absent when the panel's order was never changed. */
  rowOrder?: number;
  voice?: SasplayVoice;
  fade?: FadeMeta;
  crossfade?: CrossfadeMeta;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isIndex = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isText = (value: unknown): value is string => typeof value === 'string' && value.length <= MAX_TEXT;

function readVoice(family: unknown, raw: unknown): SasplayVoice | null {
  if (!isRecord(raw) || !VOICE_FAMILIES.includes(family as VoiceFamily)) return null;
  if (!isText(raw.groupId) || !raw.groupId.trim() || !isIndex(raw.voiceIndex)) return null;
  return {
    family: family as VoiceFamily,
    groupId: raw.groupId,
    voiceIndex: raw.voiceIndex,
    label: isText(raw.label) ? raw.label : '',
    ...(isText(raw.partition) ? { partition: raw.partition } : {}),
    ...(isText(raw.role) ? { role: raw.role } : {}),
  };
}

/** A fade's settings, or null when a text is too long or a number is out of range to be one. */
function bounded<T extends { sliderPos: number }>(meta: T | null): T | null {
  if (!meta || !(meta.sliderPos >= 0 && meta.sliderPos <= 1)) return null;
  if (Object.values(meta).some((value) => typeof value === 'string' && !isText(value))) return null;
  return Object.fromEntries(Object.entries(meta).filter(([, value]) => value !== undefined)) as T;
}

/** The row fields a file holds for a track. Whatever is not well formed is left out; the track still opens. */
export function readRowFields(raw: Record<string, unknown>): SasplayRowFields {
  const voice = isRecord(raw.voice) ? readVoice(raw.voice.family, raw.voice) : null;
  const fade = bounded(asFadeMeta(raw.fade));
  const crossfade = bounded(asCrossfadeMeta(raw.crossfade));
  return {
    ...(isIndex(raw.rowOrder) ? { rowOrder: raw.rowOrder } : {}),
    ...(voice ? { voice } : {}),
    ...(fade ? { fade } : {}),
    ...(crossfade ? { crossfade } : {}),
  };
}

/** The row fields to write for a track of the open project. */
export function rowFieldsOf(track: BrowserPluginTrack, store: BrowserPluginStateStore): SasplayRowFields {
  const id = track.dbId ?? track.id;
  const saved = (key: string): unknown => store.get(track.pluginId, `track:${id}:${key}`, track.sceneId);
  const order = store.get(track.pluginId, PANEL_TRACK_ORDER_KEY, track.sceneId);
  const place = Array.isArray(order) ? order.indexOf(id) : -1;
  const voice = VOICE_FAMILIES.map((family) => readVoice(family, saved(family))).find((found) => found !== null);
  return readRowFields({ rowOrder: place, voice, fade: saved('fade'), crossfade: saved('crossfade') });
}

/** The panel values that put the opened rows back as they were, by the store's keys. */
export function rowValues(
  tracks: ReadonlyArray<SasplayRowFields & { id: string; pluginId: string; sceneId: string }>,
  kvKey: BrowserPluginStateStore['kvKey'],
): Record<string, unknown> {
  const values: Record<string, unknown> = Object.create(null);
  const placed = new Map<string, Array<{ id: string; place: number }>>();
  for (const track of tracks) {
    // Such an id could name another track's values.
    if ([track.pluginId, track.sceneId, track.id].some((id) => id.includes('::'))) continue;
    const put = (key: string, value: unknown): void => { values[kvKey(track.pluginId, track.sceneId, `track:${track.id}:${key}`)] = value; };
    if (track.voice) {
      const { family, ...voice } = track.voice;
      put(family, voice);
    }
    if (track.fade) put('fade', track.fade);
    if (track.crossfade) put('crossfade', track.crossfade);
    if (track.rowOrder !== undefined) {
      const key = kvKey(track.pluginId, track.sceneId, PANEL_TRACK_ORDER_KEY);
      placed.set(key, [...(placed.get(key) ?? []), { id: track.id, place: track.rowOrder }]);
    }
  }
  for (const [key, rows] of placed) values[key] = rows.sort((a, b) => a.place - b.place).map((row) => row.id);
  return values;
}
