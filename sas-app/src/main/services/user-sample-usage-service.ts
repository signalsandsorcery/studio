/**
 * User Sample Usage Service — answers "what breaks if I remove this pack?".
 *
 * Before deleting an imported pack we warn the user how many tracks (across how
 * many projects) reference it, so a copy-on-import removal is never a silent
 * surprise. This is an APP-LEVEL query across ALL projects (it deliberately
 * bypasses the project-scoped PluginDataService) — the import library has no
 * project of its own.
 *
 * Source of truth: `plugin_data` rows the plugins write for each track's sound:
 *   track:<dbId>:samplePath    (drums — current sample)
 *   track:<dbId>:sound         (current sound snapshots, if present)
 *   track:<dbId>:soundHistory  (undo history — zone sample paths for instruments)
 * A row "references the pack" iff its value contains the pack's root path. Rows
 * keyed `:soundHistory` count as history-only (the pack is in the undo trail but
 * may not be the current sound); everything else counts as currently-armed.
 *
 * NOTE: this never touches the `tracks`/`audio_tracks`/`sample_tracks` tables,
 * so the project_id scoping rule does not apply; the only join is to `projects`
 * by its globally-unique `id` (the documented exception).
 */

import { UserSampleLibraryService } from './user-sample-library-service';
import type { UserSamplePackUsage } from '../../shared/types/user-samples.types';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

export class UserSampleUsageService {
  /** Escape SQLite LIKE metacharacters in a literal needle (ESCAPE '\'). */
  private static escapeLike(value: string): string {
    return value.replace(/[\\%_]/gu, (c) => `\\${c}`);
  }

  /**
   * Report which tracks / projects reference the imported pack `packId`.
   * Returns an all-zero report for an unknown pack.
   */
  static async checkUsage(packId: string): Promise<UserSamplePackUsage> {
    const empty: UserSamplePackUsage = {
      packId,
      referencingTrackCount: 0,
      currentlyArmedCount: 0,
      projectCount: 0,
      projects: [],
    };

    const pack = (await UserSampleLibraryService.listPacks()).find((p) => p.packId === packId);
    if (!pack) return empty;

    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('user-sample-usage-service: the music DB rows');
  }
}
