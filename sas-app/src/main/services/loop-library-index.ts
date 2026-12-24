/**
 * #608 PR 2: the core-era Loop & Sample Library index. The loop pack installs as a folder pack (like drums); this file
 * is its `_library-index.json`: one row per WAV with what the loops panel browses by. It replaces the rows the retired
 * music database held (D-672), and nothing here reads or writes the v1 sample paths (D-452).
 *
 * - The initial index is metadata only (tempo from the BPM folder, duration from the WAV header, category from the
 *   path, the key unknown) and is written into the pack's staging dir before the install swaps it in, so the library
 *   is browsable the moment the files are in place.
 * - Keys are filled in afterwards by `analyzeKeys`: bounded parallel workers, the index saved every batch (atomic
 *   rename), cancellable by an AbortSignal, and resumable: a row whose key was analysed is never analysed again.
 */
import * as crypto from 'crypto';
import { retryOnBusySync } from '../../shared/retry-fs';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DbSample, SampleCategory } from '../../shared/types/sample-library.types';
import { parseFolderBpm } from '../../shared/audio/loop-bpm-label';
import { guessCategoryFromPath } from './sample-category';
import { parseWavHeader } from './wav-loop-trim';

export const LIBRARY_INDEX_FILE = '_library-index.json';
export const LIBRARY_INDEX_SCHEMA = 1;
/** Below this the analyser itself says the key is "unknown" rather than a guess (audio-feature-service). */
export const KEY_MIN_CONFIDENCE = 0.4;
const HEADER_BYTES = 256 * 1024;

export interface LibraryIndexEntry {
  /** Stable across machines: the pack and the file's path inside it. */
  id: string;
  /** POSIX path relative to the pack root. */
  relPath: string;
  filename: string;
  bpm: number | null;
  keyTonic: string | null;
  keyMode: string | null;
  /** True once the key pass has looked at this file (its key may still be null: unknown). */
  keyAnalyzed: boolean;
  durationSeconds: number | null;
  durationBars: number | null;
  category: SampleCategory | null;
  sizeBytes: number;
}

export interface LibraryIndex {
  schema: number;
  packId: string;
  packVersion: string;
  builtAt: string;
  entries: LibraryIndexEntry[];
}

const LIBRARY_ENTRY_PREFIX = 'lib:';

/** Whether a sample is one of the installed library's; a loop fitted to a scene keeps the id of the one it was made from. */
export const isLibraryEntryId = (id: string): boolean => id.startsWith(LIBRARY_ENTRY_PREFIX);

export function libraryEntryId(packId: string, relPath: string): string {
  return `${LIBRARY_ENTRY_PREFIX}${packId}:${crypto.createHash('sha1').update(relPath).digest('hex').slice(0, 16)}`;
}

function walkWavs(root: string, dir = root): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkWavs(root, abs));
    else if (e.isFile() && e.name.toLowerCase().endsWith('.wav')) out.push(abs);
  }
  return out.sort();
}

/** Seconds of audio from the WAV header (the first 256 KB), or null when the header is unreadable. */
export function wavDurationSeconds(file: string): number | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(HEADER_BYTES);
    const n = fs.readSync(fd, buf, 0, HEADER_BYTES, 0);
    const fmt = parseWavHeader(buf.subarray(0, n));
    return fmt.byteRate > 0 ? fmt.dataSize / fmt.byteRate : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** Whole bars only when the length is within 2% of one (a loop); anything else (a one-shot, a tail) is null. */
export function wholeBars(durationSeconds: number | null, bpm: number | null): number | null {
  if (durationSeconds === null || bpm === null || durationSeconds <= 0) return null;
  const bars = (durationSeconds * bpm) / 240;
  const whole = Math.round(bars);
  return whole >= 1 && Math.abs(bars - whole) <= 0.02 * whole ? whole : null;
}

/** The metadata-only index of a pack folder (no key analysis): fast, so the install can write it before the swap. */
export function buildInitialIndex(packRoot: string, packId: string, packVersion: string): LibraryIndex {
  const entries = walkWavs(packRoot).map((abs): LibraryIndexEntry => {
    const relPath = path.relative(packRoot, abs).split(path.sep).join('/');
    const bpm = parseFolderBpm(abs);
    const durationSeconds = wavDurationSeconds(abs);
    return {
      id: libraryEntryId(packId, relPath),
      relPath,
      filename: path.basename(abs),
      bpm,
      keyTonic: null,
      keyMode: null,
      keyAnalyzed: false,
      durationSeconds,
      durationBars: wholeBars(durationSeconds, bpm),
      category: guessCategoryFromPath(abs),
      sizeBytes: fs.statSync(abs).size,
    };
  });
  return { schema: LIBRARY_INDEX_SCHEMA, packId, packVersion, builtAt: new Date().toISOString(), entries };
}

/** Write the index atomically (a temp file, fsync, rename): a crash leaves the old index or the new one, never half. */
export function writeLibraryIndex(packRoot: string, index: LibraryIndex): void {
  const target = path.join(packRoot, LIBRARY_INDEX_FILE);
  const tmp = `${target}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify(index));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  retryOnBusySync(() => fs.renameSync(tmp, target));
}

/** The pack's index, or null when it is missing, unreadable or of another schema (the caller rebuilds it). */
export function readLibraryIndex(packRoot: string): LibraryIndex | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(packRoot, LIBRARY_INDEX_FILE), 'utf8')) as LibraryIndex;
    if (parsed?.schema !== LIBRARY_INDEX_SCHEMA || !Array.isArray(parsed.entries)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface KeyEstimateLike {
  success: boolean;
  estimate?: { key: string; mode: string; confidence: number };
}

export interface AnalyzeKeysOptions {
  /** One file's key (the bundled audio tool's detect-key in production). */
  detect: (absPath: string) => Promise<KeyEstimateLike>;
  signal?: AbortSignal;
  workers?: number;
  /** Rows between index saves. */
  saveEvery?: number;
  onProgress?: (done: number, total: number) => void;
}

/**
 * Fill in the keys of the rows not analysed yet. Resumable (analysed rows are skipped) and cancellable (the signal
 * stops new work; what finished is saved). Answers the rows analysed by this call.
 */
export async function analyzeKeys(packRoot: string, opts: AnalyzeKeysOptions): Promise<number> {
  const index = readLibraryIndex(packRoot);
  if (!index) return 0;
  const todo = index.entries.filter((e) => !e.keyAnalyzed);
  const total = index.entries.length;
  let done = total - todo.length;
  let sinceSave = 0;
  let analysed = 0;
  const saveEvery = opts.saveEvery ?? 25;
  const workers = Math.max(1, opts.workers ?? Math.min(4, Math.max(1, os.cpus().length - 1)));
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < todo.length && !opts.signal?.aborted) {
      const entry = todo[next++];
      let r: KeyEstimateLike;
      try {
        r = await opts.detect(path.join(packRoot, ...entry.relPath.split('/')));
      } catch {
        r = { success: false };
      }
      const e = r.success ? r.estimate : undefined;
      const sure = e !== undefined && Number.isFinite(e.confidence) && e.confidence >= KEY_MIN_CONFIDENCE;
      entry.keyTonic = sure ? e.key : null;
      entry.keyMode = sure ? e.mode : null;
      entry.keyAnalyzed = true;
      analysed++;
      done++;
      opts.onProgress?.(done, total);
      if (++sinceSave >= saveEvery) {
        sinceSave = 0;
        writeLibraryIndex(packRoot, index);
      }
    }
  };
  await Promise.all(Array.from({ length: workers }, worker));
  writeLibraryIndex(packRoot, index);
  return analysed;
}

/** A library row in the in-app shape the loops panel, getSamples and createSampleTrack read. */
export function libraryEntryToDbSample(packRoot: string, entry: LibraryIndexEntry, builtAt: string): DbSample {
  return {
    id: entry.id,
    filename: entry.filename,
    storageFilename: null,
    filePath: path.join(packRoot, ...entry.relPath.split('/')),
    originalPath: null,
    fileSizeBytes: entry.sizeBytes,
    durationSeconds: entry.durationSeconds,
    durationBars: entry.durationBars,
    bpm: entry.bpm,
    keyTonic: entry.keyTonic,
    keyMode: entry.keyMode,
    chords: null,
    barsPerChord: null,
    timeSignature: { numerator: 4, denominator: 4 },
    category: entry.category,
    tags: null,
    md5Hash: '',
    createdAt: builtAt,
    updatedAt: builtAt,
    origin: 'pack',
  };
}
