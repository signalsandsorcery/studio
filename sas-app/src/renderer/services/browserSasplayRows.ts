/** The rows of the open project, as a .sasplay file holds them, and back. What a file may say is in shared/sasplay/rows.ts. */
import { readRowFields, readVoice, VOICE_FAMILIES, type SasplayRowFields } from '../../shared/sasplay/rows';
import { PANEL_TRACK_ORDER_KEY, type BrowserPluginStateStore, type BrowserPluginTrack } from './browserPluginState';

export { readRowFields, type SasplayRowFields, type SasplayVoice } from '../../shared/sasplay/rows';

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
