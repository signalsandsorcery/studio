/**
 * What export.json says of an export's audio: each file's SHA-256 and length, whether the stems add up to the Mix, and
 * whether the Mix is mono. It reads every file whole, so it runs in the thread of song-files.ts.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import { CHUNK_FRAMES, WavReader, nullTest, openWav, type NullTestResult } from './wav-stream';

export interface ExportAudioFactsInput {
  /** The files the export keeps. */
  files: string[];
  /** The rendered Mix, when there is one (it need not be kept). */
  mix: string | null;
  /** The stems that should add up to the Mix; none: not compared. */
  stems: string[];
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}

type Level = 'residualPeakDbfs' | 'residualRelativeDb' | 'mixPeakDbfs';
export type NullTestFacts = Omit<NullTestResult, Level> & Record<Level, number | null>;

export interface ExportAudioFacts {
  /** In the order of `files`. */
  files: Array<{ sha256: string; frames: number }>;
  /** In dBFS and dB; null where nothing is heard at all. */
  nullTest: NullTestFacts | null;
  monoContent: boolean;
}

const level = (db: number): number | null => (Number.isFinite(db) ? db : null);

function stemsAgainst(mix: string, stems: string[]): NullTestFacts {
  const r = nullTest(stems, mix);
  return { ...r, residualPeakDbfs: level(r.residualPeakDbfs), residualRelativeDb: level(r.residualRelativeDb), mixPeakDbfs: level(r.mixPeakDbfs) };
}

/** The Mix's two channels are the same, and not silent. */
function isMono(mix: string): boolean {
  const reader = new WavReader(mix);
  try {
    const { channels, frames } = reader.info;
    let heard = false;
    for (let start = 0; start < frames; start += CHUNK_FRAMES) {
      const x = reader.read(start, CHUNK_FRAMES);
      for (let i = 0; i < x.length; i += 1) {
        if (x[i] !== x[i - (i % channels)]) return false;
        if (x[i] !== 0) heard = true;
      }
    }
    return heard;
  } finally {
    reader.close();
  }
}

export async function exportAudioFacts(input: ExportAudioFactsInput): Promise<ExportAudioFacts> {
  const files: ExportAudioFacts['files'] = [];
  for (const [i, file] of input.files.entries()) {
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file, { signal: input.signal })) hash.update(chunk as Buffer);
    files.push({ sha256: hash.digest('hex'), frames: openWav(file).frames });
    input.onProgress?.((i + 1) / (input.files.length + 1));
  }
  input.signal?.throwIfAborted();
  return {
    files,
    nullTest: input.mix !== null && input.stems.length > 0 ? stemsAgainst(input.mix, input.stems) : null,
    monoContent: input.mix !== null && isMono(input.mix),
  };
}
