/**
 * Lightweight zip helpers (yauzl + fs only — no heavy app deps), so the
 * verify-backup tool can extract a .sasproj archive without dragging in an
 * electron-store dependency chain (which crashes under Jest).
 */
import * as path from 'path';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import yauzl from 'yauzl';
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Where a zip entry lands on THIS machine's disk, relative to the extract
 * root. On POSIX hosts the entry name passes through unchanged (bar traversal
 * segments); on Windows, characters NTFS forbids (`<>:"\|?*` + control
 * chars), reserved device names (CON, AUX, NUL, COM1…), and trailing
 * dots/spaces are replaced per segment — a mac-authored .sasproj may legally
 * contain e.g. `3:04 mix.wav`, and without this the single bad entry failed
 * the ENTIRE import. Import/verify resolve manifest `archivePath`s through
 * this SAME function, so renamed entries stay reachable. (Distinct names can
 * in principle collide after sanitization; both sides colliding identically
 * keeps lookups consistent.)
 */
export function zipEntryDiskRelPath(
  entryFileName: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const segments = entryFileName
    .split('/')
    .filter((seg) => seg !== '' && seg !== '.' && seg !== '..'); // zip-slip guard
  if (platform !== 'win32') return segments.join('/');
  return segments
    .map((seg) => {
      // eslint-disable-next-line no-control-regex -- control chars are part of the NTFS-illegal set
      let s = seg.replace(/[<>:"\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '');
      if (s === '') s = '_';
      if (WINDOWS_RESERVED_NAME.test(s)) s = `_${s}`;
      return s;
    })
    .join('/');
}

/**
 * Where a recording whose disk name is already taken lands, relative to the extract root: one file per ZIP entry,
 * named by the entry's index, so no two entries ever share a disk file. An archive entry under this folder is
 * refused (no export writes one).
 */
export const COLLIDING_AUDIO_DIR = '.sasproj-colliding-audio';

const AUDIO_ENTRY = /^audio-tracks\/(?:raw|processed)\//i;

/** What an extraction produced: the root, and every recording entry's disk file(s), keyed by the entry's exact name. */
export interface ExtractedArchive {
  root: string;
  /**
   * Exact ZIP entry name -> the disk file of each entry with that name, in archive order. One file for an ordinary
   * recording; more for an older archive that lists the same name twice with different bytes. A name whose disk path
   * was already taken (a case-only or NFC/NFD twin on a case- or normalization-insensitive disk) gets its own file
   * under {@link COLLIDING_AUDIO_DIR}.
   */
  audio: Map<string, string[]>;
}

async function md5Of(file: string): Promise<string> {
  const hash = createHash('md5');
  for await (const bytes of fsSync.createReadStream(file)) hash.update(bytes as Buffer);
  return hash.digest('hex');
}

async function writeAudioEntry(
  stream: Readable,
  root: string,
  relative: string,
  index: number,
): Promise<string> {
  const preferred = path.join(root, relative);
  try {
    const file = await fs.open(preferred, 'wx');
    await pipeline(stream, file.createWriteStream());
    return preferred;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  // The name is taken (a repeated name, or a twin that differs only by case or Unicode form on this disk): this
  // entry keeps its own bytes under its index.
  // Named by the entry's index, keeping its extension, so the file still says what it is.
  const overflow = path.join(root, COLLIDING_AUDIO_DIR, `${index}${path.posix.extname(relative)}`);
  await fs.mkdir(path.dirname(overflow), { recursive: true });
  const file = await fs.open(overflow, 'wx');
  await pipeline(stream, file.createWriteStream());
  return overflow;
}

/** A recording name the archive lists more than once with different bytes, and which entry was kept. */
export interface AudioConflict {
  archivePath: string;
  entries: number;
  /** `checksum`: the entry matching the manifest's checksum; `last`: no checksum matched (the old import kept the last). */
  kept: 'checksum' | 'last';
}

/**
 * Resolves manifest archive paths to disk files after {@link extractZip}. A recording name the archive lists once maps
 * to its own file; one listed more than once maps to the entry whose MD5 is `checksums[archivePath]`, or to the last
 * such entry when none matches (the old import's last-wins), and is reported in `conflicts`. Identical repeats are no
 * conflict. Every other path resolves where extraction put it.
 */
export async function locateArchive(
  archive: ExtractedArchive,
  checksums: Record<string, string> | undefined,
): Promise<{ locate: (archivePath: string) => string; conflicts: AudioConflict[]; extraEntries: number }> {
  const chosen = new Map<string, string>();
  const conflicts: AudioConflict[] = [];
  let extraEntries = 0;
  for (const [name, files] of archive.audio) {
    const last = files[files.length - 1];
    if (files.length === 1) {
      chosen.set(name, last);
      continue;
    }
    const digests = await Promise.all(files.map(md5Of));
    if (digests.every(digest => digest === digests[0])) {
      chosen.set(name, files[0]);
      continue;
    }
    extraEntries += files.length - 1;
    const expected = checksums?.[name];
    const match = expected === undefined ? -1 : digests.indexOf(expected);
    chosen.set(name, match >= 0 ? files[match] : last);
    conflicts.push({ archivePath: name, entries: files.length, kept: match >= 0 ? 'checksum' : 'last' });
  }
  // A manifest may spell a name in another Unicode form than the ZIP entry; resolve it when that form is unique.
  const byForm = new Map<string, string | null>();
  for (const [name, file] of chosen) {
    const form = name.normalize('NFC');
    byForm.set(form, byForm.has(form) ? null : file);
  }
  const locate = (archivePath: string): string =>
    chosen.get(archivePath) ??
    byForm.get(archivePath.normalize('NFC')) ??
    path.join(archive.root, zipEntryDiskRelPath(archivePath));
  return { locate, conflicts, extraEntries };
}

/**
 * Extract every entry of a ZIP into targetDir, creating subdirectories. Recordings (`audio-tracks/raw|processed/`)
 * never overwrite or merge: see {@link ExtractedArchive.audio}.
 */
export function extractZip(zipPath: string, targetDir: string): Promise<ExtractedArchive> {
  const audio = new Map<string, string[]>();
  let index = 0;
  return new Promise<ExtractedArchive>((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipFile) => {
      if (err || !zipFile) {
        reject(err || new Error('Failed to open ZIP file'));
        return;
      }

      // Single settle-once failure path. yauzl surfaces inflate / CRC /
      // size-validation errors on the per-entry READ stream — with no handler
      // there, a corrupt archive emitted an uncaught 'error' and this promise
      // stayed pending forever (import/verify hung, temp dir leaked, and the
      // checksum layer never even ran).
      let settled = false;
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        try { zipFile.close(); } catch { /* already closed */ }
        reject(error);
      };

      zipFile.readEntry();

      zipFile.on('entry', (entry) => {
        const entryIndex = index++;
        const relative = zipEntryDiskRelPath(entry.fileName);
        const entryPath = path.join(targetDir, relative);
        // Compared as a case- or normalization-insensitive disk would see it.
        const top = (relative.split('/')[0] ?? '').normalize('NFC').toLowerCase();
        if (top === COLLIDING_AUDIO_DIR.toLowerCase()) {
          fail(new Error(`Unexpected archive entry "${entry.fileName}"`));
          return;
        }

        // Directory entry
        if (entry.fileName.endsWith('/')) {
          fs.mkdir(entryPath, { recursive: true })
            .then(() => zipFile.readEntry())
            .catch(fail);
          return;
        }

        // File entry - ensure parent directory exists
        fs.mkdir(path.dirname(entryPath), { recursive: true })
          .then(() => {
            zipFile.openReadStream(entry, (streamErr, readStream) => {
              if (streamErr || !readStream) {
                fail(streamErr || new Error(`Failed to read entry: ${entry.fileName}`));
                return;
              }

              readStream.on('error', (readErr: Error) => {
                fail(new Error(`Corrupt entry "${entry.fileName}": ${readErr.message}`));
              });
              const write: Promise<unknown> = AUDIO_ENTRY.test(relative)
                ? writeAudioEntry(readStream, targetDir, relative, entryIndex).then(file => {
                  audio.set(entry.fileName, [...(audio.get(entry.fileName) ?? []), file]);
                })
                : pipeline(readStream, fsSync.createWriteStream(entryPath));
              write.then(() => {
                if (!settled) zipFile.readEntry();
              }).catch((writeErr: Error) => {
                readStream.destroy();
                fail(writeErr);
              });
            });
          })
          .catch(fail);
      });

      zipFile.on('end', () => {
        if (!settled) {
          settled = true;
          resolve({ root: targetDir, audio });
        }
      });
      zipFile.on('error', fail);
    });
  });
}
