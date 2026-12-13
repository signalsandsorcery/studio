/**
 * Audio file cleanup — remove per-track audio files whose owning DB row has
 * just been deleted, so an explicit delete doesn't leak files on disk.
 *
 * IMPORTANT: only pass files that are OWNED by a single track (an
 * `audio_tracks` row's `raw_file_path` / `processed_file_path`, or a recording).
 * Do NOT pass shared library assets here — a `samples` file can be referenced by
 * many `sample_tracks` across scenes/projects, so it must only be removed when
 * the library `samples` row itself is deleted and unreferenced.
 *
 * Mirrors the best-effort, non-throwing discipline of transition-orphan-cleanup.
 */

import * as fs from 'fs/promises';
import { unlinkSync } from 'fs';

/**
 * Best-effort unlink of owned per-track files. Never throws:
 *   - ENOENT (already gone) is the desired end state — silent.
 *   - other errors (permission, etc.) are logged but not rethrown, so cleanup
 *     never turns a successful row delete into a user-visible failure.
 * Returns the number of files actually removed.
 */
export async function unlinkOwnedAudioFiles(
  paths: Array<string | null | undefined>
): Promise<number> {
  let removed = 0;
  for (const p of paths) {
    if (!p) continue;
    try {
      await fs.unlink(p);
      removed++;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') continue; // already gone — that's fine
      console.warn(`[audio-file-cleanup] failed to unlink ${p}:`, err);
    }
  }
  return removed;
}

/**
 * Synchronous best-effort unlink, for sync callers that are deleting a file
 * deliberately — e.g. a library `samples` file whose row (and, via FK cascade,
 * all referencing sample_tracks) is being deleted, leaving the unique,
 * md5-deduped file unreferenced. Never throws (ENOENT is the desired end
 * state). Returns the count actually removed.
 */
export function unlinkFilesSyncBestEffort(paths: Array<string | null | undefined>): number {
  let removed = 0;
  for (const p of paths) {
    if (!p) continue;
    try {
      unlinkSync(p);
      removed++;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') continue; // already gone — that's fine
      console.warn(`[audio-file-cleanup] failed to unlink ${p}:`, err);
    }
  }
  return removed;
}
