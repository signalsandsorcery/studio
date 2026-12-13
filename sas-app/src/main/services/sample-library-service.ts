import { librarySamples } from './loop-library';
import type { DbSample, DbSampleTrack, SampleCategory, SampleOrigin } from '../../shared/types/sample-library.types';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

/**
 * Filter criteria for samples
 * Compatible with existing Key and ChordSymbol types from LoopProject
 */
export interface SampleFilter {
  /** BPM to match (with tolerance) */
  bpm?: number;
  /** Key to match (tonic and optionally mode) */
  key?: {
    tonic: string;
    mode?: string;
  };
  /** Chords to match (at least one root in common) */
  chords?: string[]; // ChordSymbol format: 'C:maj7', 'F:min7'
  /** Category to match (accepts SampleCategory or string for IPC compatibility) */
  category?: SampleCategory | string;
  /** Search query for filename */
  searchQuery?: string;
}

/**
 * Parameters for creating a sample
 */
export interface CreateSampleParams {
  filename: string;
  storageFilename?: string; // GUID-based filename on disk (if different from filename)
  filePath: string;
  originalPath?: string;
  fileSizeBytes?: number;
  durationSeconds?: number;
  durationBars?: number;
  bpm?: number;
  keyTonic?: string;
  keyMode?: string;
  chords?: string[]; // Will be JSON stringified
  barsPerChord?: number;
  timeSignatureNum?: number;
  timeSignatureDen?: number;
  category?: SampleCategory;
  tags?: string[];
  md5Hash: string;
  /**
   * How the sample entered the library (Migration 085). Omitted → the
   * column default 'import'; pack/factory ingestion passes 'pack'.
   */
  origin?: SampleOrigin;
}

/**
 * Parameters for creating a sample track
 */
export interface CreateSampleTrackParams {
  projectId: string;
  sceneId?: string;
  transitionId?: string;
  sampleId: string;
  displayName: string;
  color?: string;
}

/**
 * Parameters for updating a sample track
 * Note: muted/soloed persist the user's explicit intent (Migration 070) and are
 * re-applied to the engine on load; the engine derives effective mute from them.
 */
export interface UpdateSampleTrackParams {
  displayName?: string;
  color?: string;
  volume?: number;
  pan?: number;
  muted?: boolean;
  soloed?: boolean;
  engineTrackId?: string | null;
  bindingStatus?: 'bound' | 'orphaned' | 'deleted';
}

/**
 * Check if a sample matches the filter criteria.
 *
 * Matching rules:
 * - BPM: STRICT - must match (always populated via MIR detection)
 * - Key: NULL-TOLERANT - match OR null (key detection not always available)
 * - Chords: NULL-TOLERANT - match OR null
 * - Category: NULL-TOLERANT - match OR null
 * - Search: STRICT - must contain query in filename
 */
function matchesSampleFilter(sample: DbSample, filter: SampleFilter): boolean {
  // BPM matching (STRICT - must match, always populated via MIR)
  if (filter.bpm !== undefined) {
    if (sample.bpm === null) {
      return false; // No BPM data, doesn't match
    }
    const tolerance = 2; // Allow ±2 BPM
    if (Math.abs(sample.bpm - filter.bpm) > tolerance) {
      return false; // BPM doesn't match
    }
  }

  // Key matching (NULL-TOLERANT - null key passes, non-null must match)
  if (filter.key) {
    if (sample.keyTonic !== null) {
      // Sample has key data - must match
      const tonicMatch = sample.keyTonic === filter.key.tonic;
      const modeMatch =
        filter.key.mode === undefined ||
        sample.keyMode === null ||
        sample.keyMode === filter.key.mode;
      if (!tonicMatch || !modeMatch) {
        return false; // Key doesn't match
      }
    }
    // null keyTonic passes (key not detected yet)
  }

  // Chord compatibility (NULL-TOLERANT - null chords pass)
  if (filter.chords && filter.chords.length > 0) {
    if (sample.chords !== null) {
      // Sample has chord data - must have at least one common root
      try {
        const sampleChords = JSON.parse(sample.chords) as string[];
        const filterRoots = filter.chords.map((c) => c.split(':')[0]);
        const sampleRoots = sampleChords.map((c) => c.split(':')[0]);
        const hasCommonRoot = filterRoots.some((r) => sampleRoots.includes(r));
        if (!hasCommonRoot) {
          return false; // No common chord roots
        }
      } catch {
        // Invalid JSON, let it pass
      }
    }
    // null chords passes (chords not detected yet)
  }

  // Category filter (NULL-TOLERANT - null category passes)
  if (filter.category) {
    if (sample.category !== null) {
      // Sample has category - must match
      if (sample.category !== filter.category) {
        return false; // Category doesn't match
      }
    }
    // null category passes
  }

  // Search query (STRICT - must contain query in filename)
  if (filter.searchQuery && filter.searchQuery.trim()) {
    const query = filter.searchQuery.toLowerCase().trim();
    if (!sample.filename.toLowerCase().includes(query)) {
      return false; // Search query doesn't match
    }
  }

  // All applicable checks passed
  return true;
}

/**
 * Sample Library Service
 */
export class SampleLibraryService {
  /**
   * Get all samples in the library
   */
  getAllSamples(): DbSample[] {
    // #608: the library is the installed library packs' indexes (loop-library.ts), not the retired music DB.
    return librarySamples();
  }

  /**
   * Get a sample by ID
   */
  getSampleById(id: string): DbSample | null {
    return librarySamples().find((s) => s.id === id) ?? null;
  }

  /**
   * Get a sample by its on-disk `file_path`. Used to walk a derived sample's
   * `original_path` chain back to the master (see `resolveRootSample`).
   */
  getSampleByFilePath(filePath: string): DbSample | null {
    return librarySamples().find((s) => s.filePath === filePath) ?? null;
  }

  /**
   * Get a sample by MD5 hash (for deduplication)
   */
  getSampleByMd5Hash(_md5Hash: string): DbSample | null {
    // #608: the library packs' rows carry no content hash; nothing is deduplicated into them (the writers are refused).
    return null;
  }

  /**
   * Get filtered samples using null-tolerant matching
   */
  getFilteredSamples(filter: SampleFilter): DbSample[] {
    const allSamples = this.getAllSamples();
    return allSamples.filter((sample) => matchesSampleFilter(sample, filter));
  }

  /**
   * Create a new sample in the library
   */
  createSample(_params: CreateSampleParams): DbSample {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('sample-library-service: the music DB rows');
  }

  /**
   * Record that the user brought this exact file in AGAIN (a re-import that
   * md5-matched an existing row): stamps `imported_at` (Migration 085) so it
   * floats back to the top of "Recently imported". `created_at` is never
   * rewritten.
   */
  markReimported(id: string, _at: string = new Date().toISOString()): void {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('sample-library-service: the music DB rows');
  }

  /**
   * Update a sample's metadata
   */
  updateSample(
    _id: string,
    _updates: Partial<Omit<CreateSampleParams, 'md5Hash' | 'filename' | 'filePath'>>
  ): DbSample | null {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('sample-library-service: the music DB rows');
  }

  /**
   * Delete a sample from the library
   * Note: This will cascade delete all sample_tracks referencing this sample
   */
  deleteSample(_id: string): boolean {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('sample-library-service: the music DB rows');
  }

  // --- Sample Track Operations ---

  /**
   * Get all sample tracks for a scene, scoped to the project.
   *
   * `scene_id` is NOT globally unique across projects (CLAUDE.md "Database
   * Query Scoping Rule"), so the `project_id = ?` predicate is mandatory.
   */
  getSampleTracksForScene(_sceneId: string, _projectId: string): DbSampleTrack[] {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('sample-library-service: the music DB rows');
  }

  /**
   * Get all sample tracks for a transition
   */
  getSampleTracksForTransition(_transitionId: string): DbSampleTrack[] {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('sample-library-service: the music DB rows');
  }

  /**
   * Get all sample tracks for a project
   */
  getSampleTracksForProject(_projectId: string): DbSampleTrack[] {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('sample-library-service: the music DB rows');
  }

  /**
   * Get a sample track by ID
   */
  getSampleTrackById(_id: string): DbSampleTrack | null {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('sample-library-service: the music DB rows');
  }

  /**
   * Create a new sample track in a scene or transition
   */
  createSampleTrack(_params: CreateSampleTrackParams): DbSampleTrack {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('sample-library-service: the music DB rows');
  }

  /**
   * Update a sample track
   */
  updateSampleTrack(_id: string, _updates: UpdateSampleTrackParams): DbSampleTrack | null {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('sample-library-service: the music DB rows');
  }

  /**
   * Delete a sample track
   */
  deleteSampleTrack(_id: string): boolean {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('sample-library-service: the music DB rows');
  }

  /**
   * Get sample with its track instance (joined data for UI)
   */
  getSampleWithTrack(sampleTrackId: string): { sample: DbSample; track: DbSampleTrack } | null {
    const track = this.getSampleTrackById(sampleTrackId);
    if (!track) {
      return null;
    }

    const sample = this.getSampleById(track.sampleId);
    if (!sample) {
      return null;
    }

    return { sample, track };
  }
}

// Singleton instance
let sampleLibraryService: SampleLibraryService | null = null;

/**
 * Get the singleton SampleLibraryService instance
 */
export function getSampleLibraryService(): SampleLibraryService {
  if (!sampleLibraryService) {
    sampleLibraryService = new SampleLibraryService();
  }
  return sampleLibraryService;
}

/**
 * Reset the singleton (for testing)
 */
export function resetSampleLibraryService(): void {
  sampleLibraryService = null;
}

export default SampleLibraryService;
