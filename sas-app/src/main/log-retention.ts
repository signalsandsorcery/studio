/**
 * Log retention — age-based pruning of accumulated log files.
 *
 * Several log sinks write ONE file per session or per generation and never
 * clean up after themselves:
 *   - CrashLogger          → `<userData>/logs/session-<ts>.log` (one per launch)
 *   - LLMRequestLogger     → `<userData>/llm-logs/*.md`          (one per MIDI gen)
 *
 * Left alone these accumulate without bound — observed 1000+ files on a
 * long-lived dev install. This module prunes files older than a retention
 * window (default one week) on startup so we respect the end user's disk.
 *
 * The high-churn renderer log (`renderer-logs.ndjson`) is NOT handled here —
 * it is size-bounded by RollingFileLogger's rotation instead, since a week of
 * renderer console output can be enormous regardless of age.
 *
 * DEFENSIVE: nothing in here throws. A retention failure must never block
 * application launch.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { getConsistentUserDataPath, getLogsPath, llmLogsDirUnder } from '../shared/paths';

/** Default retention window: end users don't need logs older than a week. */
export const LOG_RETENTION_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface PruneSpec {
  /** Absolute directory to sweep. A missing directory is a no-op. */
  dir: string;
  /** Only files whose basename matches are eligible for deletion. */
  match: RegExp;
  /** Delete files whose mtime is older than this many milliseconds. */
  maxAgeMs: number;
  /** Basenames that must never be deleted even when old (e.g. live files). */
  keep?: string[];
}

export interface PruneResult {
  dir: string;
  /** Files that matched `match` (candidates considered). */
  scanned: number;
  deleted: number;
  freedBytes: number;
  errors: number;
}

/**
 * Prune a single directory. Pure aside from the filesystem: `now` is injectable
 * so tests can age files deterministically.
 */
export function pruneDirectory(spec: PruneSpec, now: number = Date.now()): PruneResult {
  const result: PruneResult = { dir: spec.dir, scanned: 0, deleted: 0, freedBytes: 0, errors: 0 };

  let entries: string[];
  try {
    entries = fs.readdirSync(spec.dir);
  } catch {
    // Directory doesn't exist yet (fresh install) — nothing to prune.
    return result;
  }

  const keep = new Set(spec.keep ?? []);

  for (const name of entries) {
    if (!spec.match.test(name)) continue;
    if (keep.has(name)) continue;

    const full = path.join(spec.dir, name);
    result.scanned++;

    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      if (now - st.mtimeMs > spec.maxAgeMs) {
        const size = st.size;
        fs.unlinkSync(full);
        result.deleted++;
        result.freedBytes += size;
      }
    } catch {
      // File may have been removed concurrently, or be locked — skip it.
      result.errors++;
    }
  }

  return result;
}

/**
 * Sweep every known file-per-event log sink, deleting anything older than the
 * retention window. Returns one result per directory for diagnostics. Never
 * throws.
 */
export function runStartupLogRetention(opts?: {
  retentionDays?: number;
  now?: number;
  /** Override the userData root (tests point this at a temp dir). */
  userDataPath?: string;
}): PruneResult[] {
  const days = opts?.retentionDays ?? LOG_RETENTION_DAYS;
  const maxAgeMs = days * DAY_MS;
  const now = opts?.now ?? Date.now();

  let base: string;
  try {
    base = opts?.userDataPath ?? getConsistentUserDataPath();
  } catch {
    return [];
  }

  const specs: PruneSpec[] = [
    {
      // CrashLogger: one `session-<timestamp>.log` per launch. Keep the live
      // files (electron-log's main.log + the always-current latest.log).
      dir: opts?.userDataPath ? path.join(base, 'logs') : getLogsPath(),
      match: /^session-.*\.log$/,
      maxAgeMs,
      keep: ['latest.log', 'main.log', 'main.old.log'],
    },
    {
      // LLMRequestLogger: one markdown file per MIDI generation attempt.
      dir: opts?.userDataPath ? path.join(base, 'llm-logs') : llmLogsDirUnder(os.homedir(), base),
      match: /\.md$/,
      maxAgeMs,
    },
  ];

  const results: PruneResult[] = [];
  for (const spec of specs) {
    try {
      results.push(pruneDirectory(spec, now));
    } catch {
      results.push({ dir: spec.dir, scanned: 0, deleted: 0, freedBytes: 0, errors: 1 });
    }
  }
  return results;
}
