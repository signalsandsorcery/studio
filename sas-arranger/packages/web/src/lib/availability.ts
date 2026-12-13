/**
 * What the web can't use yet (S-197, D-081 point 10): the gateway's
 * `availability` on GET /drafts/{id}/doc says which scenes the head's bundle
 * knows and which tracks have stems; a scene the bundle lacks, or one whose
 * home tracks lack stems, is greyed in the palette with the reason (the
 * gateway would refuse it: 422 unknown_scene / stems_missing). Absent (an
 * older gateway): nothing is greyed. Pure, tested.
 */
import type { SceneCatalog, SceneId, TrackId } from '@signalsandsorcery/arranger-contract';

export interface DocAvailability {
  bundle_id?: string;
  scene_ids?: string[];
  track_ids_with_stems?: string[];
  sealed_at?: string;
}

export interface Unavailable {
  scenes: Partial<Record<SceneId, string>>;
  tracks: Partial<Record<TrackId, string>>;
}

export const NOT_UPLOADED = 'not uploaded from the desktop yet';

export function unavailableFrom(availability: DocAvailability | null | undefined, catalog: SceneCatalog): Unavailable | undefined {
  if (!availability || !Array.isArray(availability.scene_ids) || !Array.isArray(availability.track_ids_with_stems)) return undefined;
  const scenes = new Set(availability.scene_ids);
  const stems = new Set(availability.track_ids_with_stems);
  const out: Unavailable = { scenes: {}, tracks: {} };
  for (const track of catalog.tracks) if (!stems.has(track.id)) out.tracks[track.id] = 'not uploaded yet';
  for (const scene of catalog.scenes) {
    if (!scenes.has(scene.id)) {
      out.scenes[scene.id] = NOT_UPLOADED;
      continue;
    }
    const missing = catalog.tracks.filter((t) => t.homeSceneId === scene.id && !stems.has(t.id) && !t.assetKind);
    if (missing.length > 0) out.scenes[scene.id] = `${missing.map((t) => t.name ?? t.id).join(', ')} not uploaded yet`;
  }
  return out;
}
