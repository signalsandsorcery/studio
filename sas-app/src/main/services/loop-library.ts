/**
 * #608 PR 2: the core-era Loop & Sample Library at run time. Every installed library pack (a folder pack whose config
 * sets `libraryIndex`) is served as library rows from its `_library-index.json` (loop-library-index.ts), which is what
 * SampleLibraryService's reads answer (getSamples, search_samples, the core createSampleTrack's import on use,
 * fitSampleToScene). The key pass runs in the background after an install and resumes at the next launch.
 */
import * as fs from 'fs';
import type { DbSample } from '../../shared/types/sample-library.types';
import { ALL_PACKS } from '../../shared/constants/sample-packs';
import {
  analyzeKeys,
  buildInitialIndex,
  libraryEntryId,
  libraryEntryToDbSample,
  LIBRARY_INDEX_FILE,
  readLibraryIndex,
  writeLibraryIndex,
} from './loop-library-index';

const VERSION_MARKER = '_pack-version.json';

/** A library on disk: the factory one, or a folder of loops the musician imported. */
interface Library {
  packId: string;
  version: string;
  root: string;
}

/** Every installed library (its version marker present). */
function libraries(): Library[] {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { PackDownloadService } = require('./pack-download-service') as typeof import('./pack-download-service');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { UserSampleLibraryService } = require('./user-sample-library-service') as typeof import('./user-sample-library-service');
  const out = ALL_PACKS.filter((p) => p.libraryIndex === true)
    .map((p) => ({ packId: p.packId as string, version: p.expectedVersion, root: PackDownloadService.getSampleRoot(p.packId) }));
  const own = UserSampleLibraryService.getKindRoot('loops');
  const names = fs.existsSync(own) ? fs.readdirSync(own).filter((name) => !/^[._]/.test(name)).sort() : [];
  out.push(...names.map((name) => ({ packId: `user-loops-${name}`, version: '1', root: `${own}/${name}` })));
  return out.filter((l): l is Library => !!l.root && fs.existsSync(`${l.root}/${VERSION_MARKER}`));
}

const libraryOf = (packId: string): Library | undefined => libraries().find((l) => l.packId === packId);

interface CachedPack {
  mtimeMs: number;
  samples: DbSample[];
}
const cache = new Map<string, CachedPack>();

/** Every installed library pack's rows. A missing or unreadable index is rebuilt (metadata only) and the key pass started. */
export function librarySamples(): DbSample[] {
  const out: DbSample[] = [];
  for (const { packId, version, root } of libraries()) {
    const file = `${root}/${LIBRARY_INDEX_FILE}`;
    let mtimeMs = fs.existsSync(file) ? fs.statSync(file).mtimeMs : -1;
    const hit = cache.get(packId);
    if (hit && hit.mtimeMs === mtimeMs) {
      out.push(...hit.samples);
      continue;
    }
    let index = readLibraryIndex(root);
    if (!index) {
      console.warn(`[LoopLibrary] ${packId}: the library index is missing or unreadable; rebuilding it`);
      index = buildInitialIndex(root, packId, version);
      writeLibraryIndex(root, index);
      mtimeMs = fs.statSync(file).mtimeMs;
      void startLibraryKeyAnalysis(packId);
    } else if (index.packId !== packId) {
      // A restored library got another name: the ids are made from it, what was read from the files stays.
      index = { ...index, packId, entries: index.entries.map((e) => ({ ...e, id: libraryEntryId(packId, e.relPath) })) };
      writeLibraryIndex(root, index);
      mtimeMs = fs.statSync(file).mtimeMs;
    }
    const built = index.builtAt;
    const samples = index.entries.map((e) => libraryEntryToDbSample(root, e, built));
    cache.set(packId, { mtimeMs, samples });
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
  const root = libraryOf(packId)?.root;
  if (!root || running.has(packId)) return 0;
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
  for (const { packId, root } of libraries()) {
    if (readLibraryIndex(root)?.entries.some((e) => !e.keyAnalyzed)) await startLibraryKeyAnalysis(packId);
  }
}

export interface LibraryIndexStatus {
  total: number;
  keysAnalysed: number;
  running: boolean;
}

/** A library pack's key-pass status (pack_get_status), or null when it is no library pack or not installed. */
export function libraryIndexStatus(packId: string): LibraryIndexStatus | null {
  const root = libraryOf(packId)?.root;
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
