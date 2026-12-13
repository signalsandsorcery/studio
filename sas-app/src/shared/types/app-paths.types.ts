/**
 * Types for the read-only "File Locations" surface in Settings.
 *
 * The app scatters content across a handful of on-disk locations (Ableton export
 * handoff, downloaded sample packs, the SurgeXT preset map, the user's own
 * samples, app data / logs). Settings surfaces them so users can find — and open
 * in Finder — where everything lives, without making any of it editable.
 */

/** A single named path shown in Settings. */
export interface AppPathEntry {
  /** Human label, e.g. "Ableton Export Folder". */
  label: string;
  /** Absolute filesystem path (already ~-expanded). */
  path: string;
  /** Whether it currently exists on disk (some are created lazily on first use). */
  exists: boolean;
  /** One-line description of what lives here. */
  description?: string;
}

/** A logical grouping of related paths (e.g. "Ableton", "Samples & Loops"). */
export interface AppPathGroup {
  group: string;
  entries: AppPathEntry[];
}

/** Result of clearing the staged Ableton export bundles. */
export interface ClearExportsResult {
  success: boolean;
  /** Number of bundle folders removed. */
  removed: number;
  error?: string;
}

/** Result of revealing a path in the OS file manager. */
export interface RevealPathResult {
  success: boolean;
  error?: string;
}
