/**
 * Types for user-imported sample packs (see constants/user-sample-import.ts
 * for the on-disk layout rationale).
 *
 * `_import-manifest.json` (one per imported pack, at the pack root) IS the
 * pack registry — there is deliberately no DB table. Deleting a pack folder
 * removes the pack; backups of `user-samples/` are fully self-contained.
 */

import type { UserSampleKind } from '../constants/user-sample-import';

/**
 * `_pack-version.json` at the root of every imported pack. Same marker file
 * the stock packs use (it is the instrument-resolver's per-root cache key),
 * plus a `userPack` discriminator. `version` is a monotonically incremented
 * integer-as-string, bumped on EVERY mutation of the pack so resolver caches
 * invalidate.
 */
export interface UserPackVersionMarker {
  version: string;
  userPack: true;
  packId: string;
}

/** How a pitched import's root note was determined (debuggability + UI). */
export type RootNoteSource = 'smpl' | 'inst' | 'acid' | 'filename' | 'detect-key' | 'default' | 'user';

export interface UserImportManifestFile {
  /** Forward-slash path relative to the pack root, e.g. "kick/VB_Kick_01.wav". */
  relPath: string;
  /** Forward-slash path relative to the import source root (provenance). */
  originalPath: string;
  md5: string;
  sizeBytes: number;
  /** The drum role or instrument category folder this file landed in. */
  target: string;
  /** Set when the source was transcoded to wav (e.g. "aiff", "mp3"). */
  convertedFrom?: string;
  /** Instruments only — root MIDI note of the single zone. */
  rootMidi?: number;
  rootSource?: RootNoteSource;
  /** WAV smpl-chunk loop points, recorded for a future loop-aware sampler. */
  smplLoop?: { start: number; end: number };
}

export interface UserImportManifest {
  schemaVersion: 1;
  /** `user-<kind>-<slug>` — stable, never collides with stock `sas-*` ids. */
  packId: string;
  kind: UserSampleKind;
  displayName: string;
  slug: string;
  createdAt: string;
  updatedAt: string;
  appVersion: string;
  /** Absolute path the user imported from (informational only). */
  sourcePath: string;
  /** Source folder (relative, forward-slash) → target role/category. */
  mapping: Record<string, string>;
  files: UserImportManifestFile[];
  stats: { fileCount: number; totalBytes: number };
}

/**
 * One source folder discovered during a scan, with its suggested target role.
 * Display-only payload sent to the wizard — the per-file detail (md5, abs path)
 * stays main-side, keyed by `scanId`, so the IPC payload stays small for huge
 * packs.
 */
export interface ScanFolderGroup {
  /** Forward-slash path of the folder relative to the import source root. */
  sourceFolder: string;
  /** Basename shown in the wizard ("Boom Bap Kicks"). */
  folderName: string;
  /** Canonical role the classifier suggests (a dropdown default), or null. */
  suggestedRole: string | null;
  /** Where the suggestion came from (`learned`/`alias`/`substring`/`none`). */
  suggestionSource: string;
  fileCount: number;
  totalBytes: number;
  /** Files whose md5 already exists in an imported pack of this kind. */
  duplicateCount: number;
  /** A few example filenames for the review table. */
  exampleFilenames: string[];
}

/** What the scan skipped, so the wizard can tell the user (no silent drops). */
export interface ScanSkipReport {
  /** Audio files in a format that cannot be imported (neither WAV nor FLAC). */
  nonWavAudio: number;
  /** Their distinct extensions ("aiff", "mp3", …). */
  nonWavFormats: string[];
  /** Everything else ignored (.DS_Store, .asd, images, …). */
  other: number;
}

/** Result of `scanSource` — drives the wizard review step. */
export interface UserSampleScanResult {
  scanId: string;
  kind: UserSampleKind;
  sourcePath: string;
  groups: ScanFolderGroup[];
  /** Valid target roles/categories for the dropdowns (canonical, v1). */
  validTargets: string[];
  totalImportableFiles: number;
  totalImportableBytes: number;
  skipped: ScanSkipReport;
  /** Pre-filled pack name (source folder basename). */
  suggestedPackName: string;
}

/** Wizard → main commit payload. */
export interface UserSampleImportCommit {
  scanId: string;
  packName: string;
  /** sourceFolder (from ScanFolderGroup) → chosen role. Absent/empty = skip. */
  folderRoles: Record<string, string>;
  /** Drop files whose md5 already exists in an imported pack. */
  skipDuplicates: boolean;
  /**
   * Instruments only — when the WAV chunks + filename don't reveal a root note,
   * run `sas-audio-tool detect-key` (bounded) to estimate one. Off by default
   * (it spawns the tool per unresolved file); falls back to middle C (60).
   */
  analyzePitch?: boolean;
}

/** Result of `commitImport`. */
export interface UserSampleImportResult {
  success: boolean;
  packId?: string;
  slug?: string;
  displayName?: string;
  importedFiles?: number;
  skippedDuplicates?: number;
  /** One sentence for each file that could not be read; the others are in the pack. */
  unreadable?: string[];
  /** One sentence for each file that is in the pack although something is wrong with it: it is cut short. */
  notes?: string[];
  error?: string;
}

/** One project affected by removing a pack. */
export interface UserSamplePackUsageProject {
  projectId: string;
  projectName: string;
  /** Distinct tracks in this project that reference the pack. */
  trackCount: number;
}

/**
 * Where an imported pack is currently used — surfaced in the remove-confirm
 * dialog so the user knows "N tracks across M projects will fall silent".
 */
export interface UserSamplePackUsage {
  packId: string;
  /** Distinct tracks referencing the pack (current sound OR undo history). */
  referencingTrackCount: number;
  /** Subset whose CURRENT sound comes from the pack (will go silent now). */
  currentlyArmedCount: number;
  projectCount: number;
  projects: UserSamplePackUsageProject[];
}

/** Lightweight listing entry for the Manage Imported Packs UI. */
export interface UserSamplePackSummary {
  packId: string;
  kind: UserSampleKind;
  displayName: string;
  slug: string;
  /** Absolute root of the pack on disk (a resolver root). */
  rootPath: string;
  createdAt: string;
  updatedAt: string;
  fileCount: number;
  totalBytes: number;
  sourcePath: string;
}

/** A pack the user removed. It lies aside until it is put back or deleted for good. */
export interface RemovedUserPack extends UserSamplePackSummary {
  removedAt: string;
}
