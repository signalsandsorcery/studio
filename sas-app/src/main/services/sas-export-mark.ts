/**
 * Recognising a WAV that Signals & Sorcery exported, so a re-import takes it as it was written.
 *
 * An export says who wrote it and how long it is with the industry's own chunks (D-1013), never a private format:
 * LIST/INFO/ISFT names the writer, and the ACID chunk carries the beat count, the meter and the tempo. Both sit
 * before the audio, so only the head of the file is read, whatever its length.
 *
 * Why it matters (#682): an export's last bar can be composed silence, and its meter need not be 4/4. A file from
 * elsewhere is still measured and trimmed as before.
 */

import * as fs from 'fs/promises';
import { readWavChunks } from '../../shared/audio/wav-chunk-reader';

/** The writer name an export carries in ISFT. A version may follow it. */
export const SAS_EXPORT_SOFTWARE = 'Signals & Sorcery';

/** The chunks sit before the audio; 64 KiB holds them (wav-chunk-reader.ts). */
const WAV_HEAD_BYTES = 64 * 1024;

export interface SasExportMark {
  /** Tempo, meter and length as the export stated them, or null when it stated none that can be used. */
  timing: {
    bpm: number;
    meter: { numerator: number; denominator: number };
    /** Whole bars for an export; a fraction only if the file's beat count is not a multiple of its meter. */
    bars: number;
  } | null;
}

/** What an export's chunks say, from the head of the file. `null` for any file that is not an S&S export. */
export function sasExportMark(head: Buffer): SasExportMark | null {
  const chunks = readWavChunks(head);
  if (!chunks.software?.startsWith(SAS_EXPORT_SOFTWARE)) return null;
  const timing = chunks.acid?.timing;
  if (!timing) return { timing: null };
  return {
    timing: {
      // The chunk holds the tempo as a 32-bit float; four decimals is the precision a tempo is shown and typed at.
      bpm: Math.round(timing.tempo * 10_000) / 10_000,
      meter: { numerator: timing.meterNumerator, denominator: timing.meterDenominator },
      bars: timing.beats / timing.meterNumerator,
    },
  };
}

/** Read the head of `filePath` and answer as `sasExportMark`. A file that cannot be read is not an S&S export. */
export async function readSasExportMark(filePath: string): Promise<SasExportMark | null> {
  if (!filePath.toLowerCase().endsWith('.wav')) return null;
  try {
    const handle = await fs.open(filePath, 'r');
    try {
      const head = Buffer.alloc(WAV_HEAD_BYTES);
      const { bytesRead } = await handle.read(head, 0, WAV_HEAD_BYTES, 0);
      return sasExportMark(head.subarray(0, bytesRead));
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}
