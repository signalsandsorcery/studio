/**
 * Bundle manifest shape — the on-disk contract written by the S&S exporter
 * (`sas-app/src/shared/types/ableton-export.types.ts`). Kept as a standalone
 * copy because this extension is a separate package and cannot import from
 * sas-app/src. KEEP IN SYNC with that file (schemaVersion guards mismatches).
 */

export type AbletonLayer =
  | 'drums'
  | 'instruments'
  | 'synths'
  | 'bass'
  | 'ensemble'
  | 'arps'
  | 'pads'
  | 'loops'
  | 'stems';

export interface AbletonNote {
  pitch: number;          // 0-127
  startBeat: number;      // beats from clip start
  durationBeats: number;  // beats
  velocity: number;       // 0-127
}

/**
 * Per-track mixer state from the S&S mix. The extension applies these to the
 * Ableton track's mixer knobs. The WAV is rendered pan-neutral + normalized, so
 * these are the ONLY pan/volume applied (no double-pan). KEEP IN SYNC with
 * `AbletonMix` in sas-app/src/shared/types/ableton-export.types.ts.
 */
export interface AbletonMix {
  volume: number;         // S&S fader position 0-1 → Ableton volume param
  pan: number;            // -1 (L) .. 0 (center) .. 1 (R) → Ableton panning
}

export interface AbletonTrackEntry {
  name: string;
  layer: AbletonLayer;
  role: string | null;
  audio?: string;         // relative path to WAV
  midi?: string;          // relative path to .mid (for manual drag-in)
  notes?: AbletonNote[];  // inline notes (extension uses these)
  mix?: AbletonMix;       // per-track pan + volume (applied to Ableton mixer knobs)
}

export interface AbletonSceneEntry {
  name: string;
  bars: number;
  tempoBpm: number;
  timeSig: [number, number];
  key: string | null;
  tracks: AbletonTrackEntry[];
}

export interface AbletonExportManifest {
  schemaVersion: 1;
  generator: string;
  exportedAt: string;
  project: string;
  tempoBpm: number;
  scenes: AbletonSceneEntry[];
}

export const SUPPORTED_SCHEMA_VERSION = 1;

// ---------------------------------------------------------------------------
// Arrangement (mix) bundles — written by the S&S arrangement export
// (sas-app/src/main/services/ableton-arrangement-bundle.ts). A different
// manifest FILENAME (arrangement.json) keeps old extension versions safely
// blind to these bundles. KEEP IN SYNC with sas-app's
// shared/types/ableton-export.types.ts (AbletonArrangement*).
// ---------------------------------------------------------------------------

export interface ArrangementClipEntry {
  trackRef: string;       // stem ref key, or 'master'
  fileRel: string;        // bundle-relative audio path
  startQn: number;        // arrangement position in beats (qn)
  durationQn: number;
  looped: boolean;        // true → warped looping clip (SDK requires isWarped)
  startMarkerQn: number;  // source region offset
  endMarkerQn: number;
  loopStartQn: number;
  loopEndQn: number;
  label: string;
}

export interface ArrangementTrackEntry {
  ref: string;            // stem ref key, or 'master'
  name: string;
  gainDb: number;         // intended mix trim; approximated on Live's fader (cloud bundles only)
  muted: boolean;
  /** Local bundles: a bus/layer stem (sums to the mix), an editable pre-bus layer (muted), or a reference. */
  kind?: 'stem' | 'editable' | 'reference';
  /** Human note (e.g. the bus chain an editable layer bypasses). */
  note?: string;
}

export interface ArrangementCuePoint {
  timeQn: number;
  name: string;
}

export interface ArrangementManifest {
  schemaVersion: 1;
  kind: 'arrangement';
  /**
   * 'local' (S-062): the desktop's offline render — full-length stems with
   * faders, pans and bus FX baked in; they import at 0 dB, centred, and sum
   * to the mix, so NO fader mapping is ever applied. Absent = a cloud draft
   * (gains approximated on Live's fader).
   */
  source?: 'local' | 'cloud';
  /** Local bundles: the stems' sample rate. */
  sampleRate?: number;
  generator: string;
  exportedAt: string;
  project: string;
  draftId: string;
  contractHash: string;
  tempoBpm: number;
  tracks: ArrangementTrackEntry[];
  clips: ArrangementClipEntry[];
  cuePoints: ArrangementCuePoint[];
  totalQn: number;
  warnings: string[];
}

export const SUPPORTED_ARRANGEMENT_SCHEMA_VERSION = 1;
