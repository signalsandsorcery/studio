/**
 * Restore a track (S-181, D-076): every lane of one row back to what a fresh
 * seed gives it — the row's deletions, clips, gain, fades, envelope,
 * treatments and phase all cleared, so its stem plays again wherever its home
 * scene does. Built from the existing clear_layer / put_layer ops: ONE batch
 * whose inverse is exactly the previous lanes (one undo step), no new op and
 * no schema change. Mute / solo (trackStates) and the stems are untouched;
 * sections are not brought back (that's the section's undo, not the track's).
 */
import { canonicalJson } from './canonical';
import type { ArrangementDoc, LayerLane, Op, SceneCatalog, TrackId, VariantId } from './types';

export interface RestoreTrackOptions {
  /**
   * Keep the row's MIX (S-197): its lane gain and gain envelope stay exactly as
   * they are; only the arrangement (play, clips, fades, treatments, phase) is
   * reset. The web, which never edits mix fields (D-081), restores this way.
   */
  keepMix?: boolean;
}

/**
 * The batch that restores `trackId` in every variant (library ones included),
 * in variant-id order; [] when the row is already at its default or the
 * catalog doesn't know the track. A fresh seed's lane is NO entry (a home
 * layer follows the variant's new layers — 'on' in a seed — a guest is off),
 * so each lane is cleared; where the home scene's new layers are 'off' (only an
 * explicit set_variant_new_layers does that) the track is put back plain 'on'.
 * The catalog is needed for that one case: only it knows the track's home.
 * With `keepMix`, a lane that has gain or an envelope is put back to just those.
 */
export function restoreTrackOps(doc: ArrangementDoc, catalog: SceneCatalog, trackId: TrackId, opts: RestoreTrackOptions = {}): Op[] {
  const track = catalog.tracks.find((t) => t.id === trackId);
  if (!track) return [];
  const ops: Op[] = [];
  for (const id of Object.keys(doc.variants).sort()) {
    const variant = doc.variants[id as VariantId];
    const lane = variant.layers[trackId];
    const target: LayerLane = {};
    if (variant.sceneId === track.homeSceneId && variant.newLayers === 'off') target.play = 'on';
    if (opts.keepMix && lane?.gainDb !== undefined) target.gainDb = lane.gainDb;
    if (opts.keepMix && lane?.gainEnvelope !== undefined) target.gainEnvelope = lane.gainEnvelope;
    if (Object.keys(target).length === 0) {
      if (lane) ops.push({ op: 'clear_layer', variantId: variant.id, trackId });
    } else if (!lane || canonicalJson(lane) !== canonicalJson(target)) {
      ops.push({ op: 'put_layer', variantId: variant.id, trackId, lane: target });
    }
  }
  return ops;
}
