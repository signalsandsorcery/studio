import { promises as fs, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { retryOnBusy } from '../../shared/retry-fs';

/** A file that was written to this lately may still be on its way: a download, a copy from a slow stick. */
const FRESH_MS = 60_000;
/** Some programs count a few bytes more than they write. */
const SLACK = 1024;

/** The bytes that the sound's own chunk says it has beyond the end of the file, and the size of that chunk. Null: it says none. */
async function missingSound(handle: FileHandle, fileSize: number): Promise<{ missing: number; of: number } | null> {
  const head = Buffer.alloc(12);
  const read = async (at: number, length: number): Promise<boolean> => (await handle.read(head, 0, length, at)).bytesRead === length;
  if (!(await read(0, 12))) return null;
  const [form, kind] = [head.toString('latin1', 0, 4), head.toString('latin1', 8, 12)];
  const wav = form === 'RIFF' && kind === 'WAVE';
  if (!wav && !(form === 'FORM' && (kind === 'AIFF' || kind === 'AIFC'))) return null;
  for (let at = 12, n = 0; n < 1000 && (await read(at, 8)); n += 1) {
    const size = wav ? head.readUInt32LE(4) : head.readUInt32BE(4);
    if (head.toString('latin1', 0, 4) === (wav ? 'data' : 'SSND')) {
      // A program that writes as it goes cannot say how long the sound is. It puts all ones here, or just under 2 GiB.
      return size === 0xffffffff || (size >= 0x7ffff000 && fileSize < size / 2) ? null : { missing: at + 8 + size - fileSize, of: size };
    }
    at += 8 + size + (size % 2);
  }
  return null;
}

/**
 * Waits a moment for a sound file that another program holds, and throws, in words for the person who chose it, when a WAV
 * or AIFF is new and shorter than it says: taken now, the song would keep the half for good. An old file of that kind is all
 * there is, and is used as it is. What else is wrong with a file is for its reader to say.
 */
export async function assertSoundIsWhole(file: string): Promise<void> {
  let at: Stats;
  let short: { missing: number; of: number } | null;
  try {
    const handle = await retryOnBusy(() => fs.open(file, 'r'));
    try {
      at = await handle.stat();
      short = Math.abs(Date.now() - at.mtimeMs) < FRESH_MS ? await missingSound(handle, at.size) : null;
    } finally {
      await handle.close();
    }
  } catch {
    return;
  }
  if (!short || short.missing <= SLACK) return;
  const there = Math.max(0, Math.floor((100 * (short.of - short.missing)) / short.of));
  throw new Error(`"${path.basename(file)}" is not whole yet: ${there} percent of its sound is there. If it is still being copied or downloaded, wait until that is done and try again. If this is all there is of it, try again in a minute: it is then used as it is.`);
}
