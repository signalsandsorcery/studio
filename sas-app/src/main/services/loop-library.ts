/**
 * #608 PR 2: the core-era Loop & Sample Library at run time. Every installed library pack (a folder pack whose config
 * sets `libraryIndex`) is served as library rows from its `_library-index.json` (loop-library-index.ts), which is what
 * SampleLibraryService's reads answer (getSamples, search_samples, the core createSampleTrack's import on use,
 * fitSampleToScene). The key pass runs in the background after an install and resumes at the next launch.
 */
import * as fs from 'fs';
import type { DbSample } from '../../shared/types/sample-library.types';
import { ALL_PACKS, type PackConfig } from '../../shared/constants/sample-packs';
import {
  analyzeKeys,
  buildInitialIndex,
  libraryEntryToDbSample,
  LIBRARY_INDEX_FILE,
  readLibraryIndex,
  writeLibraryIndex,
} from './loop-library-index';

const VERSION_MARKER = '_pack-version.json';

function libraryPacks(): PackConfig[] {
  return ALL_PACKS.filter((p) => p.libraryIndex === true);
}

/** The installed root of a library pack (its version marker present), or null. */
function installedRoot(pack: PackConfig): string | null {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { PackDownloadService } = require('./pack-download-service') as typeof import('./pack-download-service');
  const root = PackDownloadService.getSampleRoot(pack.packId);
  return root && fs.existsSync(`${root}/${VERSION_MARKER}`) ? root : null;
}

interface CachedPack {
  mtimeMs: number;
  samples: DbSample[];
}
const cache = new Map<string, CachedPack>();

/** Every installed library pack's rows. A missing or unreadable index is rebuilt (metadata only) and the key pass started. */
export function librarySamples(): DbSample[] {
  const out: DbSample[] = [];
  for (const pack of libraryPacks()) {
    const root = installedRoot(pack);
    if (!root) {
      cache.delete(pack.packId);
      continue;
    }
    const file = `${root}/${LIBRARY_INDEX_FILE}`;
    let mtimeMs = fs.existsSync(file) ? fs.statSync(file).mtimeMs : -1;
    const hit = cache.get(pack.packId);
    if (hit && hit.mtimeMs === mtimeMs) {
      out.push(...hit.samples);
      continue;
    }
    let index = readLibraryIndex(root);
    if (!index) {
      console.warn(`[LoopLibrary] ${pack.packId}: the library index is missing or unreadable; rebuilding it`);
      index = buildInitialIndex(root, pack.packId, pack.expectedVersion);
      writeLibraryIndex(root, index);
      mtimeMs = fs.statSync(file).mtimeMs;
      void startLibraryKeyAnalysis(pack.packId);
    }
    const built = index.builtAt;
    const samples = index.entries.map((e) => libraryEntryToDbSample(root, e, built));
    cache.set(pack.packId, { mtimeMs, samples });
    out.push(...samples);
  }
  return out;
}

const running = new Map<string, { controller: AbortController; done: number; total: number }>();

function broadcast(packId: string, done: number, total: number): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { BrowserWindow } = require('electron') as typeof import('electron');
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('pack:index-progress', { packId, done, total });
    }
  } catch {
    // no window (headless, tests): the status call still answers
  }
}

/** Analyse the keys a library pack's index lacks, in the background. One pass per pack; a second call joins none. */
export async function startLibraryKeyAnalysis(packId: string): Promise<number> {
  const pack = libraryPacks().find((p) => p.packId === packId);
  const root = pack ? installedRoot(pack) : null;
  if (!pack || !root || running.has(packId)) return 0;
  const controller = new AbortController();
  const state = { controller, done: 0, total: 0 };
  running.set(packId, state);
  try {
    const { detectKey } = await import('./audio-feature-service');
    return await analyzeKeys(root, {
      detect: (abs) => detectKey(abs, 60_000),
      signal: controller.signal,
      onProgress: (done, total) => {
        state.done = done;
        state.total = total;
        broadcast(packId, done, total);
      },
    });
  } catch (err: unknown) {
    console.warn(`[LoopLibrary] ${packId}: the key pass stopped (resumes at the next launch):`, err);
    return 0;
  } finally {
    running.delete(packId);
  }
}

/** Stop a running key pass; what finished is already saved, the rest resumes later. */
export function cancelLibraryKeyAnalysis(packId: string): boolean {
  const r = running.get(packId);
  if (!r) return false;
  r.controller.abort();
  return true;
}

/** At launch: resume the key pass of every installed library pack with rows not analysed yet. */
export async function resumeLibraryKeyAnalysis(): Promise<void> {
  for (const pack of libraryPacks()) {
    const root = installedRoot(pack);
    const index = root ? readLibraryIndex(root) : null;
    if (index?.entries.some((e) => !e.keyAnalyzed)) await startLibraryKeyAnalysis(pack.packId);
  }
}

export interface LibraryIndexStatus {
  total: number;
  keysAnalysed: number;
  running: boolean;
}

/** A library pack's key-pass status (pack_get_status), or null when it is no library pack or not installed. */
export function libraryIndexStatus(packId: string): LibraryIndexStatus | null {
  const pack = libraryPacks().find((p) => p.packId === packId);
  const root = pack ? installedRoot(pack) : null;
  const index = root ? readLibraryIndex(root) : null;
  if (!index) return null;
  return {
    total: index.entries.length,
    keysAnalysed: index.entries.filter((e) => e.keyAnalyzed).length,
    running: running.has(packId),
  };
}

/** Test-only: forget the cached rows. */
export function __resetLoopLibraryCacheForTesting(): void {
  cache.clear();
}
