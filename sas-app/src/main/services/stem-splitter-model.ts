/**
 * Which stem-splitting model runs here, and on how many threads.
 *
 * Every platform runs `htdemucs` (one model for all four stems, about 3.3x less work than the four fine-tuned
 * `htdemucs_ft` models) with `--threads N`: Steve's D-871 ("Fast model now") for Linux and Windows, and D-884 ("Fast
 * model, like Linux/Win") for macOS, where it split 60 s of audio in 86 s on 4 threads against 680 s for htdemucs_ft
 * in one pass (#267, M1 4P+4E, 16 GB). A best-quality option comes later (#578).
 *
 * N is the physical cores (macOS: the performance cores only; efficiency cores added nothing in #267), capped by
 * available memory: a thread needs about 2 GiB, and at least one always runs. Under one thread's memory the split is
 * refused with the reason (D-872), on every platform.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';

export type SplitterModel = 'htdemucs';

/** Measured peak per separating thread at 44.1 kHz (#267: about 1.7 GB for htdemucs). */
export const SPLITTER_BYTES_PER_THREAD = 2 * 1024 ** 3;

/** The splitter's own limit for `--threads`. */
export const SPLITTER_MAX_THREADS = 64;

/** macOS: the share of installed memory taken as available when `vm_stat` cannot be read or parsed. */
export const DARWIN_FALLBACK_AVAILABLE_FRACTION = 0.5;

export function splitterModelFor(_platform: NodeJS.Platform = process.platform): SplitterModel {
  return 'htdemucs';
}

/** The logical-count guess where nothing better is known: half an even count above 1 (SMT), else the count. */
function logicalGuess(logical: number): number {
  return Math.max(1, logical > 1 && logical % 2 === 0 ? logical / 2 : logical);
}

/** `sysctl -n <name>`, or null when it fails (an unknown name exits non-zero). */
function sysctlValue(name: string): string | null {
  try {
    return execFileSync('/usr/sbin/sysctl', ['-n', name], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

/**
 * macOS cores to split on (D-884): the performance cores (`hw.perflevel0.physicalcpu`, Apple silicon); where there is
 * no perflevel0 (Intel Macs) the physical cores (`hw.physicalcpu`); failing both, the logical-count guess.
 */
export function darwinCores(sysctl: (name: string) => string | null = sysctlValue, logical: number = os.cpus().length): number {
  for (const name of ['hw.perflevel0.physicalcpu', 'hw.physicalcpu']) {
    const text = sysctl(name)?.trim() ?? '';
    if (/^\d+$/.test(text) && Number(text) > 0) return Number(text);
  }
  return logicalGuess(logical);
}

let darwinCoresCache: number | undefined;

/** {@link darwinCores}, read once per process (the core count does not change while the app runs). */
export function cachedDarwinCores(read: () => number = darwinCores): number {
  if (darwinCoresCache === undefined) darwinCoresCache = read();
  return darwinCoresCache;
}

/** Tests only: forget the cached macOS core count. */
export function resetDarwinCoresCache(): void {
  darwinCoresCache = undefined;
}

/**
 * Physical cores: hyper-threads add no separation speed (#267: 8 threads ≈ 4 on a 4-core/8-thread CPU) but each
 * costs a thread's memory. Linux counts distinct (physical id, core id) pairs in /proc/cpuinfo; macOS asks sysctl
 * ({@link darwinCores}, cached); where those are absent (some VMs) or elsewhere, the logical count is halved when it
 * is even and above 1, a conservative guess for SMT.
 */
export function physicalCores(
  platform: NodeJS.Platform = process.platform,
  logical: number = os.cpus().length,
  readCpuinfo: () => string = () => fs.readFileSync('/proc/cpuinfo', 'utf8'),
  darwin: () => number = () => cachedDarwinCores()
): number {
  if (platform === 'darwin') return darwin();
  if (platform === 'linux') {
    try {
      const cores = new Set<string>();
      for (const block of readCpuinfo().split(/\n\s*\n/)) {
        const phys = /^physical id\s*:\s*(\d+)/m.exec(block)?.[1];
        const core = /^core id\s*:\s*(\d+)/m.exec(block)?.[1];
        if (phys !== undefined && core !== undefined) cores.add(`${phys}:${core}`);
      }
      if (cores.size > 0) return cores.size;
    } catch {
      // Fall through to the logical-count guess.
    }
  }
  return logicalGuess(logical);
}

/**
 * Available memory from `vm_stat` output: (free + inactive + speculative + purgeable) pages × the page size its
 * header names. Null unless the header and all four counts are found (a changed format falls back, never guesses).
 */
export function parseVmStat(text: string): number | null {
  const page = /page size of (\d+) bytes/.exec(text)?.[1];
  if (!page || Number(page) <= 0) return null;
  let pages = 0;
  for (const label of ['free', 'inactive', 'speculative', 'purgeable']) {
    const count = new RegExp(`^Pages ${label}:\\s*(\\d+)\\.?\\s*$`, 'm').exec(text)?.[1];
    if (count === undefined) return null;
    pages += Number(count);
  }
  const bytes = pages * Number(page);
  return Number.isSafeInteger(bytes) ? bytes : null;
}

/**
 * macOS available memory (D-884). `os.freemem()` there is only the free pages, leaving out the inactive, speculative
 * and purgeable memory the system hands back on demand, so a Mac that is mostly page cache would look full. This
 * reads `vm_stat` instead ({@link parseVmStat}), at most the installed memory; when that fails, a fixed share of the
 * installed memory ({@link DARWIN_FALLBACK_AVAILABLE_FRACTION}).
 */
export function darwinAvailableBytes(
  readVmStat: () => string = () => execFileSync('/usr/bin/vm_stat', { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }),
  total: number = os.totalmem()
): number {
  let parsed: number | null = null;
  try {
    parsed = parseVmStat(readVmStat());
  } catch {
    // Fall back below.
  }
  return parsed !== null ? Math.min(parsed, total) : Math.floor(total * DARWIN_FALLBACK_AVAILABLE_FRACTION);
}

/** Available memory for the split: macOS from `vm_stat`; elsewhere `os.freemem()` (MemAvailable on Linux). */
export function availableMemoryBytes(platform: NodeJS.Platform = process.platform): number {
  return platform === 'darwin' ? darwinAvailableBytes() : os.freemem();
}

/** Threads for a split: physical cores, no more than available memory allows at 2 GiB each, at least 1. */
export function splitterThreads(cores: number, availableBytes: number): number {
  const byMemory = Math.floor(availableBytes / SPLITTER_BYTES_PER_THREAD);
  return Math.max(1, Math.min(cores, byMemory, SPLITTER_MAX_THREADS));
}

const gb = (bytes: number): string => (bytes / 1024 ** 3).toFixed(1);

/** D-872: the refusal when not even one thread's memory is available (names the requirement and the remedy). */
export function memoryRefusal(availableBytes: number): string {
  return (
    `Stem splitting needs about ${gb(SPLITTER_BYTES_PER_THREAD)} GB of free memory, and this computer has ` +
    `${gb(availableBytes)} GB free right now. Close other apps (a web browser with many tabs uses a lot) and try again.`
  );
}

export interface SplitterPlan {
  model: SplitterModel;
  /** Extra splitter arguments (`--threads N`). */
  threadArgs: string[];
  threads: number;
  /** Physical cores (macOS: performance cores). */
  cores: number;
  /** Fewer threads than cores because available memory is short (D-872: the expected-time notice says so). */
  memoryLimited: boolean;
  /** Why the split cannot run here at all (D-872), or null. */
  problem: string | null;
}

/** The model and the extra arguments for this machine's split (the same rule on every platform, D-884). */
export function splitterPlan(
  platform: NodeJS.Platform = process.platform,
  cores: () => number = () => physicalCores(platform),
  availableBytes: () => number = () => availableMemoryBytes(platform)
): SplitterPlan {
  const physical = cores();
  const available = availableBytes();
  const threads = splitterThreads(physical, available);
  return {
    model: splitterModelFor(platform),
    threadArgs: ['--threads', String(threads)],
    threads,
    cores: physical,
    memoryLimited: threads < Math.min(physical, SPLITTER_MAX_THREADS),
    problem: available < SPLITTER_BYTES_PER_THREAD ? memoryRefusal(available) : null,
  };
}
