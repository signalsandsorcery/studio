/**
 * #585: a track no composer panel shows, as `track_list_unowned` answers it and the composer's "Other tracks" section
 * lists it. The composer lists a track only inside the panel named by its owner (`meta['app.owner']`), so a track with
 * no owner, or owned by a panel that is not installed (a retired built-in such as Synth V, an uninstalled external
 * panel) or that is installed but disabled, plays and is shown nowhere.
 */

/** Why no panel shows the track. */
export type UnownedReason = 'no_owner' | 'not_installed' | 'disabled';

export interface UnownedTrack {
  /** The core track id: what dsl_track_mute / _solo / _volume / _delete take. */
  trackId: string;
  name: string;
  sceneId: string;
  /** The owner the document names, or null. */
  ownerPluginId: string | null;
  reason: UnownedReason;
  muted: boolean;
  soloed: boolean;
  /** The app's fader position (0..1, 0.75 = 0 dB): what dsl_track_volume takes. */
  volume: number;
  volumeDb: number;
}

/**
 * The list and the document it was read from. A caller that acts on a row later (a click, a confirmed delete) acts
 * only while the open project and its open epoch are still these: a project switch, a reopen or a Save As changes them
 * (`projectId` is the package path, `openEpoch` the core's open).
 */
export interface UnownedTrackList {
  projectId: string;
  openEpoch: string | null;
  sceneId: string | null;
  tracks: UnownedTrack[];
}
