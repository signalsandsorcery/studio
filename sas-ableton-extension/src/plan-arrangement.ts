/**
 * Pure planner for arrangement (mix) bundles: ArrangementManifest → the exact
 * SDK calls materializeArrangement will make. SDK-free and unit-tested — the
 * load-bearing mapping rules live here:
 *
 *  - A LOOPING clip must be warped (SDK 1.0.0: "when isWarped is false,
 *    looping must be false"). Stems are rendered at exactly the manifest
 *    tempo and Song.tempo is set first, so Beats-warp at 1:1 is transparent.
 *  - One-shot clips stay unwarped; source-region markers ride loopSettings
 *    with looping:false, and are omitted entirely for plain full-file clips.
 *  - Live's loop brace has a 0.25-beat minimum — shorter clips are dropped
 *    with a warning rather than thrown at the API.
 *  - There is NO clip gain in the SDK: per-track gainDb maps onto the track
 *    fader via {@link dbToLiveVolumeParam} (exact at 0 dB → 0.85 and
 *    +6 dB → 1.0, approximate elsewhere — the fader curve is undocumented).
 */

import type { ArrangementManifest } from "./bundle-types";

export interface PlannedArrangementClip {
  trackIndex: number;
  audioPath: string; // resolved absolute path
  args: {
    filePath: string; // filled by the materializer AFTER importIntoProject
    startTime: number;
    duration: number;
    isWarped: boolean;
    loopSettings?: {
      looping: boolean;
      startMarker: number;
      endMarker: number;
      loopStart: number;
      loopEnd: number;
    };
  };
  name: string;
}

export interface PlannedArrangementTrack {
  name: string;
  muted: boolean;
  /** Live volume param value 0..1, or null to leave the fader untouched. */
  volumeParam: number | null;
}

export interface ArrangementImportPlan {
  tempoBpm: number;
  tracks: PlannedArrangementTrack[];
  clips: PlannedArrangementClip[];
  cuePoints: Array<{ time: number; name: string }>;
  warnings: string[];
}

const MIN_CLIP_QN = 0.25;

/**
 * dB → Live volume DeviceParameter value (0..1). Anchored on the two known
 * points of Live's fader (0 dB = 0.85, +6 dB = 1.0); exponential through
 * them: value = 0.85 * (1/0.85)^(dB/6). Approximate below 0 dB.
 */
export function dbToLiveVolumeParam(db: number): number {
  const value = 0.85 * Math.pow(1 / 0.85, db / 6);
  return Math.max(0, Math.min(1, value));
}

export function planArrangementImport(
  manifest: ArrangementManifest,
  resolvePath: (rel: string) => string
): ArrangementImportPlan {
  const warnings = [...manifest.warnings];
  const trackIndexByRef = new Map<string, number>();
  // A local (desktop) bundle's stems carry the whole mix (faders, pans, bus FX
  // baked in): every track stays at 0 dB and centred. The fader-scale mapping
  // only ever applies to cloud drafts.
  const local = manifest.source === 'local';
  const tracks: PlannedArrangementTrack[] = manifest.tracks.map((t, i) => {
    trackIndexByRef.set(t.ref, i);
    if (local && t.gainDb !== 0) warnings.push(`track "${t.name}": gain ${t.gainDb} dB ignored (local stems are pre-mixed)`);
    return {
      name: t.name,
      muted: t.muted,
      volumeParam: local || t.gainDb === 0 ? null : dbToLiveVolumeParam(t.gainDb),
    };
  });

  const clips: PlannedArrangementClip[] = [];
  for (const clip of manifest.clips) {
    const trackIndex = trackIndexByRef.get(clip.trackRef);
    if (trackIndex === undefined) {
      warnings.push(`clip "${clip.label}" references unknown track ${clip.trackRef} — skipped`);
      continue;
    }
    if (clip.durationQn < MIN_CLIP_QN) {
      warnings.push(`clip "${clip.label}" is shorter than Live's 0.25-beat minimum — skipped`);
      continue;
    }
    const needsMarkers = clip.looped || clip.startMarkerQn > 0;
    clips.push({
      trackIndex,
      audioPath: resolvePath(clip.fileRel),
      name: clip.label,
      args: {
        filePath: "", // materializer fills after importIntoProject
        startTime: clip.startQn,
        duration: clip.durationQn,
        // SDK invariant: looping requires warping.
        isWarped: clip.looped,
        ...(needsMarkers
          ? {
              loopSettings: {
                looping: clip.looped,
                startMarker: clip.startMarkerQn,
                endMarker: clip.endMarkerQn,
                loopStart: clip.looped ? clip.loopStartQn : clip.startMarkerQn,
                loopEnd: clip.looped ? clip.loopEndQn : clip.endMarkerQn,
              },
            }
          : {}),
      },
    });
  }

  return {
    tempoBpm: manifest.tempoBpm,
    tracks,
    clips,
    cuePoints: manifest.cuePoints.map((c) => ({ time: c.timeQn, name: c.name })),
    warnings,
  };
}
