/**
 * Portable Project Save/Export Types
 *
 * Defines the structure of the portable `.sas` archive — a self-contained
 * ZIP file that bundles everything needed to open a project on any
 * Signals and Sorcery instance. (Named `.sasproj` before migration 067, which
 * gave that extension to the engine's hidden working file.)
 */

// ────────────────────────────────────────────────────
// MIDI Clip Data (extracted from engine via midi.getTrackNotes)
// ────────────────────────────────────────────────────

export interface MidiNoteData {
  pitch: number;
  startBeat: number;
  durationBeats: number;
  velocity: number;
  channel: number;
}

export interface MidiClipData {
  startTime: number;
  endTime: number;
  notes: MidiNoteData[];
}

// ────────────────────────────────────────────────────
// Manifest (manifest.json inside archive)
// ────────────────────────────────────────────────────

export interface SasProjSampleAsset {
  originalId: string;
  displayName: string;
  archivePath: string | null; // null if file was missing on export
  md5: string;
  category: string | null;
  bpm: number | null;
  keyTonic: string | null;
  keyMode: string | null;
  durationSeconds: number | null;
  fileSizeBytes: number | null;
}

export interface SasProjAudioTrackAsset {
  originalId: string;
  rawArchivePath: string | null;
  processedArchivePath: string | null;
}

/** Manifest headline for one bundled freeze (its project-data.json row went with the legacy .sas export, #591). */
export interface SasProjFreezeTrack {
  trackId: string;
  sceneId: string;
  archivePath: string;
  freezeHash: string;
  /** Stems are always fader-neutral (§4.2) — recorded for out-of-app consumers. */
  faderNeutral: true;
  pluginDeps: unknown[];
}

/**
 * One audio file referenced ONLY from a plugin_data blob (drum-kit restore
 * keys, sampler zones), bundled content-addressed under assets/ (F4 —
 * previously these existed as bare path strings and never traveled, so a
 * fresh machine imported silent drums). Additive, optional — formatVersion
 * stays 2; old importers ignore the field and the assets/ entries.
 */
export interface SasProjReferencedFile {
  md5: string;
  /** assets/<md5><ext> */
  archivePath: string;
  /** The path string exactly as it appears in plugin_data. */
  originalPath: string;
  /** Original basename, for human browsing of the archive. */
  fileName: string;
}

export interface SasProjPluginDependency {
  pluginId: string;
  displayName: string;
  version: string;
  sourceUrl: string | null;
  generatorType: string;
}

/**
 * Build provenance — what produced this bundle. Added in the format-v2 line as
 * an OPTIONAL block, so older apps (which ignore unknown manifest keys) still
 * import v2 bundles that carry it, and older bundles without it import here.
 * Recorded on export; surfaced as an informational note on import. Only
 * `schemaHead` participates in a (soft, non-blocking) compatibility check.
 */
export interface SasProjProvenance {
  /** the audio engine version (engine `system.version` RPC); null if the engine predates the RPC */
  audioEngineVersion: string | null;
  /** Plugin SDK version the exporting app was built against (PLUGIN_SDK_VERSION) */
  pluginSdkVersion: string;
  /** Latest DB migration id applied in the exporting DB (e.g. '072_track_import_provenance') */
  schemaHead: string | null;
  /** Host OS platform (process.platform: 'darwin' | 'win32' | 'linux') */
  os: string;
  /** Host CPU architecture (process.arch: 'arm64' | 'x64') */
  arch: string;
  /** Electron runtime version (process.versions.electron); null if unavailable */
  electronVersion: string | null;
}

export interface SasProjManifest {
  formatVersion: number;       // 1 = original, 2 = adds pluginDependencies + track pluginId + optional provenance
  appVersion: string;
  exportedAt: string;

  project: {
    name: string;
    originalId: string;
    tempo: number;
    timeSignatureNum: number;
    timeSignatureDen: number;
  };

  assets: {
    /**
     * Deprecated (format v2+ no longer writes it): the engine `.sas` backup
     * was dead weight — import rebuilds the engine from project-data.json and
     * never read it. Kept optional so pre-067 archives that still contain it
     * import without complaint.
     */
    engineProjectBackup?: 'project.sas';
    samples: SasProjSampleAsset[];
    audioTracks: SasProjAudioTrackAsset[];
    /** Plugin-referenced audio files (kit/sampler WAVs) — additive v2 field. */
    referencedFiles?: SasProjReferencedFile[];
  };

  pluginDependencies?: SasProjPluginDependency[];

  /** Build provenance (optional; see {@link SasProjProvenance}). */
  provenance?: SasProjProvenance;

  /**
   * Per-file integrity checksums (md5), keyed by archive-relative path
   * (e.g. 'project-data.json', 'samples/x.wav'). Optional — older bundles
   * have none and import without verification. See bundle-integrity.ts.
   */
  checksums?: Record<string, string>;

  /**
   * "Freeze to audio" renders (optional; present only when exported with
   * freeze mode). Each scene's full mix is bundled as frozen/<sceneId>.wav so
   * the project is playable as audio even with ZERO plugins installed. The
   * editable project is always present too — frozen audio is a fallback.
   */
  frozenAudio?: Array<{ sceneId: string; archivePath: string }>;

  /** Per-track freeze headlines (deep-freeze P2) — the stems under frozen/tracks/. */
  freeze?: { tracks: SasProjFreezeTrack[] };
}
