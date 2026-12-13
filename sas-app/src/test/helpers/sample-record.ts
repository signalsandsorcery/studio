/**
 * A library sample record built in memory, for suites that fit or read a sample file: the library's rows were the
 * retired music DB's (D-672), so `createSample` refuses. Fields follow `CreateSampleParams`.
 */
import { v4 as uuidv4 } from 'uuid';
import type { CreateSampleParams } from '../../main/services/sample-library-service';
import type { DbSample } from '../../shared/types/sample-library.types';

export function sampleRecord(p: CreateSampleParams): DbSample {
  const now = new Date().toISOString();
  return {
    id: uuidv4(),
    filename: p.filename,
    storageFilename: p.storageFilename ?? null,
    filePath: p.filePath,
    originalPath: p.originalPath ?? null,
    fileSizeBytes: p.fileSizeBytes ?? null,
    durationSeconds: p.durationSeconds ?? null,
    durationBars: p.durationBars ?? null,
    bpm: p.bpm ?? null,
    keyTonic: p.keyTonic ?? null,
    keyMode: p.keyMode ?? null,
    chords: p.chords ? JSON.stringify(p.chords) : null,
    barsPerChord: p.barsPerChord ?? null,
    timeSignature: { numerator: p.timeSignatureNum ?? 4, denominator: p.timeSignatureDen ?? 4 },
    category: p.category ?? null,
    tags: p.tags ?? null,
    md5Hash: p.md5Hash,
    createdAt: now,
    updatedAt: now,
  };
}
