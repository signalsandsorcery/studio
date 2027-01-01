/**
 * Ableton export bundle — the on-disk contract between the S&S exporter
 * (main-process `ableton-bundle.ts`, `ableton-core-export.ts`) and the `sas-ableton-extension`
 * (the `.ablx` that materializes the bundle as a Session-view scene in Live).
 *
 * A bundle is a folder:
 *
 *   <outputDir>/
 *     scene.json                         ← AbletonExportManifest (this file)
 *     <NN-sceneName>/
 *       audio/<track>.wav                ← rendered S&S audio (one per track)
 *       midi/<track>.mid                 ← Standard MIDI File (MIDI-bearing layers)
 *
 * All paths inside the manifest are POSIX-style and RELATIVE to <outputDir>.
 * The layout is identical for a single-scene and a whole-project export (the
 * single-scene case is just `scenes.length === 1`), so the extension reads both
 * with one code path.
 *
 * Layer → Ableton track mapping (per the approved plan):
 *  - drums / instruments / synths / bass / ensemble / arps / pads
 *                                  → one AUDIO track (rendered WAV) + one MIDI
 *    track (raw notes, NO instrument/device). An Ableton track can't hold both
 *    an audio and a MIDI clip, hence two tracks per MIDI layer.
 *  - loops / stems                 → one AUDIO track only.
 */

/** Which S&S panel/plugin authored a track. */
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

/**
 * A MIDI note, beats relative to the clip start. Carried inline so the
 * extension can populate a Session MIDI clip directly (no .mid parsing); the
 * `.mid` file is still emitted for manual drag-in.
 */
export interface AbletonNote {
  /** MIDI pitch 0-127. */
  pitch: number;
  /** Note start in beats from the clip start. */
  startBeat: number;
  /** Note duration in beats. */
  durationBeats: number;
  /** Velocity 0-127. */
  velocity: number;
}

/**
 * Per-track mixer state captured from the S&S mix. The extension applies these
 * to Ableton's track mixer knobs so the imported Session reflects the S&S mix.
 * The rendered WAV is mixer-pan-NEUTRAL (centered) and RMS-normalized, so these
 * knobs are the ONLY pan/relative-volume applied — they don't double up with the
 * audio. Volume is the S&S fader position (0-1); because stems are normalized it
 * reproduces fader settings (approximate balance), not the exact S&S master.
 */
export interface AbletonMix {
  /** S&S fader position, 0-1 (linear slider) → Ableton volume param. */
  volume: number;
  /** Pan, -1 (hard L) .. 0 (center) .. 1 (hard R) → Ableton panning. */
  pan: number;
}

export interface AbletonTrackEntry {
  /** Display name; also the Ableton track name. */
  name: string;
  /** S&S layer this track came from. */
  layer: AbletonLayer;
  /** Canonical-ish role token (`tracks.role`) for reference; null for loops/stems. */
  role: string | null;
  /**
   * Relative path to the rendered audio WAV (e.g. `01-verse/audio/drums.wav`).
   * Present for every layer. Omitted only if the track had no renderable audio
   * (then `warnings` explains why).
   */
  audio?: string;
  /**
   * Relative path to the Standard MIDI File (e.g. `01-verse/midi/drums.mid`).
   * Present only for drums/instruments/synths that contain MIDI notes. The
   * extension places this on a device-less MIDI track.
   */
  midi?: string;
  /**
   * Flattened MIDI notes (clip-relative beats), present alongside `midi` for the
   * 3 MIDI layers. The extension reads these directly to populate the MIDI clip.
   */
  notes?: AbletonNote[];
  /**
   * Per-track mixer state (pan + volume) from the S&S mix. Omitted for unbound
   * tracks whose mix couldn't be read. The extension applies it to the Ableton
   * track's mixer knobs; the audio is rendered pan-neutral so this is the only
   * pan/volume applied.
   */
  mix?: AbletonMix;
}

/**
 * A panel mix bus, exported as a RECIPE (docs/panel-bus.md §12). Stems are
 * always rendered DRY of the bus chain — a bus compressor reacts to the SUM,
 * so per-track stems can never carry it faithfully. `bakedIntoStems: false`
 * states that explicitly. v1 is informational: the extension does NOT
 * auto-build a Group/Return track from it; the recipe tells the user (or an
 * agent) "group these stems, add this chain at this state".
 */
export interface AbletonBusRecipe {
  /** Which panel's summed output the bus processed. */
  layer: AbletonLayer;
  /**
   * Bus master fader in dB (0 = unity). NOTE: unlike `AbletonMix.volume`
   * (a 0-1 slider position), this is decibels.
   */
  volume: number;
  muted: boolean;
  soloed: boolean;
  /** The bus FX chain, top-to-bottom (master fader/meter excluded). */
  fx: Array<{
    name: string;
    pluginId: string;
    enabled: boolean;
    /** Raw plugin state (base64), when captured — enough to restore the FX in a host that has the plugin. */
    state?: string;
  }>;
  /** Always false: the bus chain is NOT in the stem WAVs. */
  bakedIntoStems: false;
}

export interface AbletonSceneEntry {
  /** Scene display name (folder + Ableton Scene name). */
  name: string;
  /** Loop length in bars — the clip length the extension creates. */
  bars: number;
  /** Effective tempo for this scene (BPM is project-global in S&S today). */
  tempoBpm: number;
  /** PROJECT-level time signature [numerator, denominator] (legacy pair). */
  timeSig: [number, number];
  /**
   * THIS scene's meter as a canonical "N/D" string
   * (`loop_sections.time_signature`, e.g. "6/8") — additive in schemaVersion 1;
   * may differ from the project-level `timeSig` pair. The scene's `.mid` files
   * carry the matching FF 58 meta event. LIMITATION: the sas-ableton-extension
   * applies only the Set-level meter today (Ableton's Extensions SDK exposes no
   * per-Session-clip meter), so a cross-meter scene imports with correct MIDI
   * files/notes but the Live Set keeps the project meter until the extension
   * learns arrangement meter changes.
   */
  timeSignature: string;
  /** Musical key, e.g. "G major"; null if unknown. Informational. */
  key: string | null;
  /** All exported tracks for this scene. */
  tracks: AbletonTrackEntry[];
  /**
   * Panel mix-bus recipes for this scene (one per panel that engaged a bus).
   * Omitted when no panel has a bus. Stems stay dry regardless.
   */
  bus?: AbletonBusRecipe[];
}

export interface AbletonExportManifest {
  /** Bumped on breaking changes to this shape. */
  schemaVersion: 1;
  /** e.g. "Signals & Sorcery 3.0.0". */
  generator: string;
  /** ISO timestamp of the export. */
  exportedAt: string;
  /** Project name. */
  project: string;
  /** Project-global tempo (BPM) the extension sets on the Live Set. */
  tempoBpm: number;
  /** One entry per exported scene → one Session-view row. */
  scenes: AbletonSceneEntry[];
}

export interface AbletonExportResult {
  success: boolean;
  /** Absolute path to the bundle folder that was written. */
  outputDir?: string;
  sceneCount?: number;
  /** Total track entries written across all scenes. */
  trackCount?: number;
  /** Non-fatal issues (skipped/unbound tracks, missing files, empty MIDI). */
  warnings: string[];
  error?: string;
  /** True when the user dismissed the destination-folder dialog. */
  canceled?: boolean;
}

// ---------------------------------------------------------------------------------------------------------------------
// The arrangement bundle (`arrangement.json`), written by main/services/ableton-arrangement-bundle.ts and read
// by the extension's plan-arrangement.ts. KEEP IN SYNC with sas-ableton-extension/src/bundle-types.ts (Arrangement*).
// ---------------------------------------------------------------------------------------------------------------------

export interface AbletonArrangementClip {
  /** The track's ref, or 'master'. */
  trackRef: string;
  /** Bundle-relative audio path. */
  fileRel: string;
  /** Arrangement position, in quarter notes. */
  startQn: number;
  durationQn: number;
  /** True → a warped looping clip (the SDK requires isWarped). */
  looped: boolean;
  startMarkerQn: number;
  endMarkerQn: number;
  loopStartQn: number;
  loopEndQn: number;
  label: string;
}

export interface AbletonArrangementTrack {
  ref: string;
  name: string;
  /** Intended mix trim (cloud bundles only; local bundles always 0). */
  gainDb: number;
  muted: boolean;
  /** Local bundles: a panel stem (sums to the mix), an editable pre-bus layer (muted), or the reference mix (muted). */
  kind?: 'stem' | 'editable' | 'reference';
  note?: string;
}

export interface AbletonArrangementCuePoint {
  timeQn: number;
  name: string;
}

export interface AbletonArrangementManifest {
  schemaVersion: 1;
  kind: 'arrangement';
  /** 'local': stems with faders, pans and bus effects baked in; imported at 0 dB, centred, no fader mapping. */
  source?: 'local' | 'cloud';
  sampleRate?: number;
  generator: string;
  exportedAt: string;
  project: string;
  draftId: string;
  contractHash: string;
  tempoBpm: number;
  tracks: AbletonArrangementTrack[];
  clips: AbletonArrangementClip[];
  cuePoints: AbletonArrangementCuePoint[];
  totalQn: number;
  warnings: string[];
}
