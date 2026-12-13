/**
 * The sample library's record shapes (the library rows and their in-app form), shared by main and the renderer.
 * Moved from the retired music DB's type module (#591); the shapes are unchanged.
 */

/**
 * Sample category type
 */
export type SampleCategory =
  | 'drums'
  | 'bass'
  | 'synth'
  | 'vocal'
  | 'fx'
  | 'perc'
  | 'keys'
  | 'guitar'
  | 'other';

/**
 * How a sample ENTERED the library (Migration 085, SDK 3.18.0
 * `PluginSampleInfo.origin`): 'import' = the user brought it in (dialog,
 * tool, drag, folder import); 'pack' = it arrived with a downloaded sample
 * pack / factory library.
 */
export type SampleOrigin = 'import' | 'pack';

/**
 * Sample table row
 * Migration 026: Sample library (library-level, not project-specific)
 * Migration 027: Added storage_filename for GUID-based disk filenames
 */
export interface SampleRow {
  id: string;
  filename: string;
  storage_filename: string | null; // Migration 027: GUID-based filename on disk
  file_path: string;
  original_path: string | null;
  file_size_bytes: number | null;
  duration_seconds: number | null;
  duration_bars: number | null;
  // Musical attributes
  bpm: number | null;
  key_tonic: string | null;
  key_mode: string | null;
  chords: string | null; // JSON array of ChordSymbol
  bars_per_chord: number | null;
  time_signature_num: number;
  time_signature_den: number;
  // Categorization
  category: string | null;
  tags: string | null; // JSON array of strings
  // Integrity
  md5_hash: string;
  created_at: string;
  updated_at: string;
  /** Migration 085: how the sample entered the library ('import' | 'pack'); absent pre-085. */
  origin?: string | null;
  /** Migration 085: last user (re-)import time; NULL until a duplicate re-import refreshes it. */
  imported_at?: string | null;
}

/**
 * Sample track table row
 * Migration 026: Scene-level sample instances
 */
export interface SampleTrackRow {
  id: string;
  project_id: string;
  scene_id: string | null;
  transition_id: string | null;
  sample_id: string;
  engine_track_id: string | null;
  display_name: string;
  color: string | null;
  volume: number; // Actively used for sample track persistence
  pan: number; // Actively used for sample track persistence
  // Migration 070: user-mute intent + solo state (optional; see TrackRow note).
  muted?: number; // SQLite boolean (0 or 1)
  soloed?: number; // SQLite boolean (0 or 1)
  binding_status: 'bound' | 'orphaned' | 'deleted';
  created_at: string;
  updated_at: string;
}

/**
 * Helper type for database sample with parsed fields
 * Migration 026: Sample library
 * Migration 027: Added storageFilename for GUID-based disk filenames
 */
export interface DbSample {
  id: string;
  filename: string;
  storageFilename: string | null; // Migration 027: GUID-based filename on disk
  filePath: string;
  originalPath: string | null;
  fileSizeBytes: number | null;
  durationSeconds: number | null;
  durationBars: number | null;
  // Musical attributes
  bpm: number | null;
  keyTonic: string | null;
  keyMode: string | null;
  chords: string | null; // JSON array of ChordSymbol
  barsPerChord: number | null;
  timeSignature: {
    numerator: number;
    denominator: number;
  };
  // Categorization
  category: SampleCategory | null;
  tags: string[] | null;
  // Integrity
  md5Hash: string;
  createdAt: string;
  updatedAt: string;
  /** Migration 085: how the sample entered the library. Absent on pre-085 rows. */
  origin?: SampleOrigin;
  /**
   * Migration 085: the last time the user re-imported this exact file (md5
   * match). Absent until then — the import time is `importedAt ?? createdAt`.
   */
  importedAt?: string;
}

/**
 * Helper type for database sample track with parsed fields
 * Migration 026: Sample library
 */
export interface DbSampleTrack {
  id: string;
  projectId: string;
  sceneId: string | null;
  transitionId: string | null;
  sampleId: string;
  engineTrackId: string | null;
  displayName: string;
  color: string | null;
  volume: number; // Actively used for sample track persistence
  pan: number; // Actively used for sample track persistence
  bindingStatus: 'bound' | 'orphaned' | 'deleted';
  createdAt: string;
  updatedAt: string;
}
