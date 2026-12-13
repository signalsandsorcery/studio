/**
 * Sample Pack Types
 *
 * Type definitions for the sample pack download and installation feature.
 */

/**
 * Status of a sample pack download/installation operation
 */
export type SamplePackStatus =
  | 'idle'
  | 'downloading'
  | 'mounting'
  | 'importing'
  | 'complete'
  | 'error';

/**
 * Progress information during sample pack download/installation
 */
export interface SamplePackProgress {
  status: SamplePackStatus;
  /** Progress percentage (0-100) */
  progress: number;
  /** Human-readable status message */
  message: string;
  /** Error message if status is 'error' */
  error?: string;
}

/**
 * Metadata about an available sample pack
 */
export interface SamplePackMetadata {
  /** Unique identifier for the pack */
  id: string;
  /** Display name of the pack */
  name: string;
  /** Version string (e.g., "1", "2") */
  version: string;
  /** Full URL to download the DMG */
  downloadUrl: string;
  /** Size of the download in bytes */
  sizeBytes: number;
  /** Optional description of pack contents */
  description?: string;
}

/**
 * Result of a deep installation check that verifies both
 * the electron-store flag AND actual database sample count.
 */
export interface SamplePackInstallCheck {
  /** Whether the electron-store flag says installed */
  flagInstalled: boolean;
  /** Actual number of samples in the database */
  dbSampleCount: number;
  /** True only if flag is set AND samples exist in DB */
  installed: boolean;
}

/**
 * Record of an installed sample pack (stored in electron-store)
 */
export interface SamplePackInstallInfo {
  /** Pack identifier */
  packId: string;
  /** Version that was installed */
  packVersion: string;
  /** ISO timestamp of installation */
  installedAt: string;
  /** Number of samples imported from the pack */
  samplesImported: number;
}
