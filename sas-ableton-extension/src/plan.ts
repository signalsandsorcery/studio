/**
 * Pure, SDK-independent materialization planner.
 *
 * Turns a bundle manifest into a flat list of Live operations (create tracks,
 * create scenes, place clips). Having this as a pure function keeps all the
 * mapping logic — the part that's easy to get wrong — testable WITHOUT the
 * Ableton SDK. `applyPlan` in index.ts is the thin, SDK-specific executor.
 *
 * Track model (Session view): an audio clip and a MIDI clip can't share a
 * track, so each MIDI layer that has both becomes TWO Ableton tracks — an audio
 * track named `<name>` and a device-less MIDI track named `<name> MIDI`. Tracks
 * are created once and hold a clip per scene (row); a track absent from a scene
 * simply has an empty slot in that row.
 */

import type { AbletonExportManifest, AbletonMix, AbletonNote } from './bundle-types';

export type ClipKind = 'audio' | 'midi';

export interface PlannedTrack {
  name: string;
  kind: ClipKind;
  /** Per-track mixer state (pan + volume) to apply to the Ableton track. Only the
   *  audio track of a layer carries it (the device-less MIDI track is silent). */
  mix?: AbletonMix;
}

export interface PlannedClip {
  sceneIndex: number;   // Session row
  trackIndex: number;   // index into plan.tracks
  kind: ClipKind;
  name: string;         // clip name (the scene name)
  lengthBeats: number;  // clip length
  audioPath?: string;   // absolute WAV path (audio clips)
  notes?: AbletonNote[];// midi clips
}

export interface MaterializationPlan {
  tempoBpm: number;
  scenes: string[];       // Session row names, in order
  tracks: PlannedTrack[]; // tracks to create, in column order
  clips: PlannedClip[];
}

/** Quarter-note beats per bar for a [num, den] time signature (4/4 → 4, 6/8 → 3). */
export function beatsPerBar(timeSig: [number, number]): number {
  const [num, den] = timeSig;
  if (!num || !den) return 4;
  return num * (4 / den);
}

const MIDI_TRACK_SUFFIX = ' MIDI';

/**
 * Build the materialization plan.
 *
 * @param manifest    parsed scene.json
 * @param resolvePath maps a manifest-relative path to an absolute path
 *                    (typically `(rel) => path.join(bundleDir, rel)`)
 */
export function planMaterialization(
  manifest: AbletonExportManifest,
  resolvePath: (relPath: string) => string
): MaterializationPlan {
  const trackIndexByKey = new Map<string, number>();
  const tracks: PlannedTrack[] = [];

  const ensureTrack = (name: string, kind: ClipKind, mix?: AbletonMix): number => {
    const key = `${kind}:${name}`;
    const existing = trackIndexByKey.get(key);
    if (existing !== undefined) return existing;
    const index = tracks.length;
    // First occurrence of a (deduped) track column captures the mix; subsequent
    // same-named tracks across scenes reuse the column (one Ableton mixer per column).
    tracks.push({ name, kind, mix });
    trackIndexByKey.set(key, index);
    return index;
  };

  const clips: PlannedClip[] = [];
  const scenes: string[] = [];

  manifest.scenes.forEach((scene, sceneIndex) => {
    scenes.push(scene.name);
    const lengthBeats = scene.bars * beatsPerBar(scene.timeSig);

    for (const track of scene.tracks) {
      if (track.audio) {
        const trackIndex = ensureTrack(track.name, 'audio', track.mix);
        clips.push({
          sceneIndex,
          trackIndex,
          kind: 'audio',
          name: scene.name,
          lengthBeats,
          audioPath: resolvePath(track.audio),
        });
      }
      // Prefer inline notes; fall back to an empty MIDI clip if only the .mid
      // path is present (the executor may import the file instead).
      const hasMidi = (track.notes && track.notes.length > 0) || !!track.midi;
      if (hasMidi) {
        const trackIndex = ensureTrack(`${track.name}${MIDI_TRACK_SUFFIX}`, 'midi');
        clips.push({
          sceneIndex,
          trackIndex,
          kind: 'midi',
          name: scene.name,
          lengthBeats,
          notes: track.notes ?? [],
        });
      }
    }
  });

  return { tempoBpm: manifest.tempoBpm, scenes, tracks, clips };
}
