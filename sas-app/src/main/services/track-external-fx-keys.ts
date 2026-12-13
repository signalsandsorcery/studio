/**
 * Leaf module for the track-external-FX plugin_data addressing scheme —
 * extracted from track-external-fx-service.ts so DB-only consumers (the
 * freeze hash in track-freeze-service.ts) can import the namespace + key
 * WITHOUT dragging in the engine-dependent service chain (engine-client →
 * analytics → electron), which breaks jest suites that never mock electron.
 * The service re-exports both, so existing importers are unaffected.
 */

/** Neutral plugin_data namespace — track FX inserts belong to the track, not
 *  to whichever panel happens to render it. */
export const TRACK_EXTERNAL_FX_NS = 'sas.track-fx';

/** plugin_data key for a track's blob (dbId = the track row's DB UUID). */
export function trackExternalFxKey(dbTrackId: string): string {
  return `track:${dbTrackId}:externalFx`;
}
