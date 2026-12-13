/**
 * Generational .sasproj backups.
 *
 * Every `engine.projectSave` overwrites the project file in place — which is
 * the ONLY store of live plugin state (third-party synth patches especially).
 * The 2026-07-03 riff-daddy incident: a load applied 13-day-stale DB preset
 * blobs to two Diva tracks, the next save overwrote the .sasproj, and no
 * other copy of the user's patches existed anywhere. This module keeps a
 * rotated history of the file so a bad save is a five-minute restore instead
 * of a permanent loss.
 *
 * Policy:
 *  - Backups live in `<projectDir>/.sasproj-backups/<projectBasename>/`
 *    (hidden sibling dir — never inside the app bundle, never in /tmp).
 *  - A new generation is taken at most once per `minSpacingMs` (default
 *    10 min), so debounced save storms cannot flush the history window.
 *    The first save of a session therefore always snapshots the pre-session
 *    file — exactly the copy the riff-daddy recovery needed.
 *  - At most `maxGenerations` (default 12) are kept; oldest pruned first.
 *  - Failures NEVER propagate: a backup problem must not block a save.
 */

import * as fs from 'fs';
import * as path from 'path';

export const SASPROJ_BACKUP_DIRNAME = '.sasproj-backups';
export const DEFAULT_MAX_GENERATIONS = 12;
export const DEFAULT_MIN_SPACING_MS = 10 * 60 * 1000;

export interface RotateBackupOptions {
  maxGenerations?: number;
  minSpacingMs?: number;
  /** Injectable clock for tests. */
  now?: number;
}

export interface RotateBackupResult {
  ok: boolean;
  /** Set when a new generation was written. */
  backupPath?: string;
  /** Set when no backup was needed (not an error). */
  skipped?: 'missing-source' | 'too-soon';
  error?: string;
}

interface BackupEntry {
  path: string;
  mtimeMs: number;
}

/** Directory that holds the rotated generations for one project file. */
export function backupDirFor(projectFilePath: string): string {
  const base = path.basename(projectFilePath, path.extname(projectFilePath));
  return path.join(path.dirname(projectFilePath), SASPROJ_BACKUP_DIRNAME, base);
}

function listBackupsNewestFirst(dir: string): BackupEntry[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const entries: BackupEntry[] = [];
  for (const name of names) {
    if (!name.endsWith('.bak')) continue;
    const fullPath = path.join(dir, name);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.isFile()) {
        entries.push({ path: fullPath, mtimeMs: stat.mtimeMs });
      }
    } catch {
      // Race with an external delete — ignore this entry.
    }
  }
  // mtime descending; same-millisecond copies tie-break on the filename,
  // whose embedded stamp preserves creation order.
  return entries.sort(
    (a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path)
  );
}

function formatStamp(epochMs: number): string {
  const d = new Date(epochMs);
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0');
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}` +
    `-${pad(d.getMilliseconds(), 3)}`
  );
}

/**
 * Take a rotated backup of `projectFilePath` if one is due.
 * Call BEFORE the save that overwrites the file. Never throws.
 */
export function rotateProjectBackup(
  projectFilePath: string,
  options: RotateBackupOptions = {}
): RotateBackupResult {
  const {
    maxGenerations = DEFAULT_MAX_GENERATIONS,
    minSpacingMs = DEFAULT_MIN_SPACING_MS,
    now = Date.now(),
  } = options;

  try {
    if (!fs.existsSync(projectFilePath)) {
      // First-ever save of this project — nothing to preserve yet.
      return { ok: true, skipped: 'missing-source' };
    }

    const dir = backupDirFor(projectFilePath);
    fs.mkdirSync(dir, { recursive: true });

    const existing = listBackupsNewestFirst(dir);
    if (existing.length > 0 && now - existing[0].mtimeMs < minSpacingMs) {
      return { ok: true, skipped: 'too-soon' };
    }

    let backupPath = path.join(
      dir,
      `${path.basename(projectFilePath)}.${formatStamp(now)}.bak`
    );
    // Same-millisecond collision (spacing disabled): suffix instead of overwrite.
    for (let n = 1; fs.existsSync(backupPath); n++) {
      backupPath = path.join(
        dir,
        `${path.basename(projectFilePath)}.${formatStamp(now)}-${n}.bak`
      );
    }
    fs.copyFileSync(projectFilePath, backupPath);

    // Prune beyond maxGenerations (the copy above is the newest entry).
    for (const old of listBackupsNewestFirst(dir).slice(maxGenerations)) {
      try {
        fs.unlinkSync(old.path);
      } catch {
        // Best effort — a stuck old generation is harmless.
      }
    }

    return { ok: true, backupPath };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
