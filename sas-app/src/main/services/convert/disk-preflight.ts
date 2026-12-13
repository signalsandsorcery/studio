/**
 * S-550 slice A3 (note §0.3 G1 *Disk preflight*, R2-S7): before the snapshot, the run sums what it will write and
 * refuses, with the numbers, when free space on either volume is short.
 *
 *   need(temp volume) = the whole-DB snapshot (main + -wal sizes: an upper bound of page_count × page_size, read
 *                       without opening the DB) + the streamed copies of every file on another volume;
 *   need(dest volume) = the transcode estimate + the package's audio writes not cloned from the temp volume.
 *   On one volume the two add up. A volume is short when free < need + max(1 GiB, 10 % of need).
 *
 * Pure apart from the injected free-space read.
 */

import * as fs from 'fs';

export const GIB = 1024 ** 3;

/** Decoded-size factors for the D-453 formats (an estimate: decoded frames × channels × 4 bytes over file bytes). */
export const TRANSCODE_FACTOR: Readonly<Record<string, number>> = { mp3: 12, ogg: 12, flac: 2.5, caf: 3 };

export interface PreflightInput {
  dbBytes: number;
  /** Bytes of source files on another volume than the temp root (streamed, not cloned). */
  crossVolumeBytes: number;
  /** Source files to transcode: extension → total bytes. */
  transcodeBytesByExt: Record<string, number>;
  /** Package audio bytes that cannot be cloned from the temp copies (another volume). */
  packageCopyBytes: number;
  sameVolume: boolean;
}

export interface PreflightNumbers {
  needTemp: number;
  needDest: number;
  freeTemp: number;
  freeDest: number;
  marginTemp: number;
  marginDest: number;
  transcodeEstimate: number;
}

export type PreflightResult = { ok: true; numbers: PreflightNumbers } | { ok: false; error: string; numbers: PreflightNumbers };

function gib(n: number): string {
  return `${(n / GIB).toFixed(2)} GiB`;
}

export function margin(need: number): number {
  return Math.max(GIB, Math.ceil(need * 0.1));
}

export function preflight(input: PreflightInput, free: { temp: number; dest: number }): PreflightResult {
  const transcodeEstimate = Object.entries(input.transcodeBytesByExt).reduce((a, [ext, b]) => a + b * (TRANSCODE_FACTOR[ext] ?? 4), 0);
  let needTemp = input.dbBytes + input.crossVolumeBytes;
  let needDest = transcodeEstimate + input.packageCopyBytes;
  if (input.sameVolume) {
    needTemp += needDest;
    needDest = needTemp;
  }
  const numbers: PreflightNumbers = {
    needTemp,
    needDest,
    freeTemp: free.temp,
    freeDest: free.dest,
    marginTemp: margin(needTemp),
    marginDest: margin(needDest),
    transcodeEstimate,
  };
  if (free.temp < needTemp + numbers.marginTemp) {
    return { ok: false, numbers, error: `Not enough free space for the copy: ${gib(needTemp)} needed (+ ${gib(numbers.marginTemp)} spare), ${gib(free.temp)} free.` };
  }
  if (!input.sameVolume && free.dest < needDest + numbers.marginDest) {
    return { ok: false, numbers, error: `Not enough free space where the copy goes: ${gib(needDest)} needed (+ ${gib(numbers.marginDest)} spare), ${gib(free.dest)} free.` };
  }
  return { ok: true, numbers };
}

/** Free bytes on the volume holding `p` (statfs; available to this user). */
export function freeBytes(p: string): number {
  const s = fs.statfsSync(p);
  return Number(s.bavail) * Number(s.bsize);
}

/** The DB's snapshot bound without opening it: main + -wal sizes. */
export function dbSnapshotBound(dbPath: string): number {
  const size = (q: string): number => {
    try {
      return fs.statSync(q).size;
    } catch {
      return 0;
    }
  };
  return size(dbPath) + size(`${dbPath}-wal`);
}
