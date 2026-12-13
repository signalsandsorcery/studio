/**
 * Track keys of the arrangement plan (S-063b): a layer's placed treatments
 * play on its COMPANION track, `<layer trackKey>#treatments` — the layer's
 * fader, pan, mute and home bus without its lane curve. Exports group a
 * companion with its layer; the mix sync moves both together.
 */
export const COMPANION_SUFFIX = '#treatments';

/** The companion track of a layer's treatment clips. */
export function companionTrackKey(trackKey: string): string {
  return `${trackKey}${COMPANION_SUFFIX}`;
}

/** The layer a (companion) track key belongs to. */
export function layerTrackKey(trackKey: string): string {
  return trackKey.endsWith(COMPANION_SUFFIX) ? trackKey.slice(0, -COMPANION_SUFFIX.length) : trackKey;
}

/**
 * S-310: the layer id (the catalog track id = DB track uuid) a plan track key carries — the inverse of
 * `trackKeyOf(sceneId, trackId)` (`${sceneId}|${trackId}`), a treatment companion folded into its layer.
 */
export function layerIdOfTrackKey(trackKey: string): string {
  const key = layerTrackKey(trackKey);
  const bar = key.indexOf('|');
  return bar >= 0 ? key.slice(bar + 1) : key;
}
