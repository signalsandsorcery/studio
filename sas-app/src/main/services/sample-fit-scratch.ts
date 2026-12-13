/**
 * S-577 AMEND (mgmt review, D-452): the bar fit (sample-bars-fit-service.ts) and the time stretch
 * (time-stretch-service.ts) normally keep what they make as NEW rows of the music database's sample library, with the
 * file copied into `<userData>/samples`. On a project of the engine core nothing may write that database (it holds
 * Steve's v1 album). Run inside `runWithFitScratch`, both keep their result in a scratch directory instead and hand
 * back an in-memory sample (`id` = `core-fit:<uuid>`, never a row); the core then imports the file into the project
 * package itself (audio.addClip), and the caller deletes the scratch directory.
 *
 * Reads of the library (an existing fit or stretch found by name or md5, the root master) are unchanged: they write
 * nothing, and a library file they return is only read by the core's import.
 */

import { AsyncLocalStorage } from 'async_hooks';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';

import type { DbSample } from '../../shared/types/sample-library.types';
import type { CreateSampleParams } from './sample-library-service';

export const SCRATCH_SAMPLE_PREFIX = 'core-fit:';

export interface FitScratchScope {
  /** Where the scratch files go (the caller made it and removes it). */
  dir: string;
  /** What was kept here, by in-memory id. */
  made: Map<string, DbSample>;
  /**
   * S-871 P3a (D-488: no music DB on a new-engine project): the fit's source is not a library row (a file imported into
   * the project package), so the fit and the stretch read nothing of the library either: no root-master walk, no
   * filename cache of earlier fits or stretches, no md5 lookup of an existing row. Every result is made fresh here.
   */
  noLibrary?: boolean;
}

const als = new AsyncLocalStorage<FitScratchScope>();

/** The scratch scope of the running fit, or undefined (the library path, as on a legacy-engine project). */
export function currentFitScratch(): FitScratchScope | undefined {
  return als.getStore();
}

export function runWithFitScratch<T>(scope: FitScratchScope, fn: () => Promise<T>): Promise<T> {
  return als.run(scope, fn);
}

/** False inside a no-library scope (S-871 P3a): the fit and the stretch must not read the sample library. */
export function fitLibraryReadsAllowed(): boolean {
  return currentFitScratch()?.noLibrary !== true;
}

export function isScratchSampleId(id: string): boolean {
  return id.startsWith(SCRATCH_SAMPLE_PREFIX);
}

/**
 * Keep `sourcePath` as a scratch sample with the row the library would have made (`params`): the file is copied into
 * the scope's directory; nothing touches the database.
 */
export async function keepInScratch(scope: FitScratchScope, sourcePath: string, params: CreateSampleParams): Promise<DbSample> {
  const dest = path.join(scope.dir, `${randomUUID()}${path.extname(params.filePath) || '.wav'}`);
  await fsp.copyFile(sourcePath, dest);
  const stat = await fsp.stat(dest);
  const now = new Date().toISOString();
  const s: DbSample = {
    id: `${SCRATCH_SAMPLE_PREFIX}${randomUUID()}`,
    filename: params.filename,
    storageFilename: null,
    filePath: dest,
    originalPath: params.originalPath ?? null,
    fileSizeBytes: stat.size,
    durationSeconds: params.durationSeconds ?? null,
    durationBars: params.durationBars ?? null,
    bpm: params.bpm ?? null,
    keyTonic: params.keyTonic ?? null,
    keyMode: params.keyMode ?? null,
    chords: params.chords ? JSON.stringify(params.chords) : null,
    barsPerChord: params.barsPerChord ?? null,
    timeSignature: { numerator: params.timeSignatureNum ?? 4, denominator: params.timeSignatureDen ?? 4 },
    category: params.category ?? null,
    tags: params.tags ?? null,
    md5Hash: params.md5Hash,
    createdAt: now,
    updatedAt: now,
  };
  scope.made.set(s.id, s);
  return s;
}

/**
 * S-577 (mgmt re-read, defense in depth, D-452 / D-488): the refusal of a library ingest on a project of the new
 * engine OUTSIDE a fit-scratch scope. The fit's and the stretch's ingest call it before they write anything, so no
 * future caller can add a library row or a file in <userData>/samples while a core project is open.
 */
export const LIBRARY_INGEST_REFUSED =
  "Importing your own samples into the sample library isn't available yet; add the file to a track directly (drag it onto a track, or use the import button)";

export class LibraryIngestRefusedError extends Error {
  readonly code = 'library_import_not_on_new_engine';
  constructor(what: string) {
    super(`${LIBRARY_INGEST_REFUSED} (${what} was not written to the library)`);
    this.name = 'LibraryIngestRefusedError';
  }
}

/** Throws when a core project is open and no fit-scratch scope is running (`coreOpen` is the caller's check). */
export function assertLibraryIngestAllowed(coreOpen: boolean, what: string): void {
  if (coreOpen && !currentFitScratch()) throw new LibraryIngestRefusedError(what);
}
