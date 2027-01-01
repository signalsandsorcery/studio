/**
 * Unpacking, in one place: one entry of a zip to one file, and a whole zip to a folder.
 *
 * Two things yauzl leaves to its caller. It compares sizes only, so a changed byte in a stored sound passes unseen: the
 * zip's own checksum is compared here. And its unpacking stream never says that it closed when the other end fails (the
 * disk is full, the name is taken), so `pipeline` would wait for ever: the streams are joined by hand here.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Transform, type Readable } from 'node:stream';
import yauzl from 'yauzl';

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  // eslint-disable-next-line no-bitwise -- CRC-32, the checksum of the zip format
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

/**
 * Write one entry to the file `to`. `intact` false: the file is there, but its bytes are not the ones that were zipped.
 * Rejects when it cannot be read or written. Flag `wx` refuses a name that is taken (`EEXIST`).
 */
export async function writeZipEntry(zip: yauzl.ZipFile, entry: yauzl.Entry, to: string, flags: 'w' | 'wx' = 'w'): Promise<{ intact: boolean }> {
  const stream = await new Promise<Readable>((resolve, reject) => {
    zip.openReadStream(entry, (err, s) => (err || !s ? reject(err ?? new Error(`Failed to read entry: ${entry.fileName}`)) : resolve(s as Readable)));
  });
  let crc = 0xffffffff;
  const counted = new Transform({
    transform(chunk: Buffer, _encoding, done): void {
      // eslint-disable-next-line no-bitwise -- CRC-32
      for (let i = 0; i < chunk.length; i++) crc = CRC_TABLE[(crc ^ chunk[i]) & 0xff] ^ (crc >>> 8);
      done(null, chunk);
    },
  });
  const file = fs.createWriteStream(to, { flags });
  try {
    await new Promise<void>((resolve, reject) => {
      stream.on('error', reject);
      counted.on('error', reject);
      file.on('error', reject);
      file.on('close', resolve);
      stream.pipe(counted).pipe(file);
    });
  } catch (err) {
    stream.destroy();
    counted.destroy();
    // Windows removes no file that is open.
    if (!file.closed) await new Promise<void>((resolve) => { file.once('close', () => resolve()); file.destroy(); });
    throw err;
  }
  // eslint-disable-next-line no-bitwise -- CRC-32
  return { intact: (crc ^ 0xffffffff) >>> 0 === entry.crc32 >>> 0 };
}

const damaged = (name: string): Error => new Error(`"${name}" in the zip file is damaged. Copy or download the file again.`);

/** Unpack a whole zip into `targetDir`. Refused: an entry that leads out of the folder, and a damaged one. */
export async function unpackZip(zipPath: string, targetDir: string): Promise<void> {
  await fs.promises.mkdir(targetDir, { recursive: true });
  const root = path.resolve(targetDir);
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: false }, (err, opened) => (err || !opened ? reject(err ?? new Error('Failed to open zip')) : resolve(opened)));
  });
  const one = async (entry: yauzl.Entry): Promise<void> => {
    const to = path.resolve(root, entry.fileName);
    if (to !== root && !to.startsWith(root + path.sep)) throw new Error(`Refusing to extract entry outside target dir: ${entry.fileName}`);
    if (entry.fileName.endsWith('/')) {
      await fs.promises.mkdir(to, { recursive: true });
      return;
    }
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    let written: { intact: boolean };
    try {
      written = await writeZipEntry(zip, entry, to);
    } catch (err) {
      // The system's own errors (no room, no right) keep their words. zlib's have a code too, and mean a damaged entry.
      const code = (err as NodeJS.ErrnoException).code;
      throw code && !code.startsWith('Z_') ? err : damaged(entry.fileName);
    }
    if (!written.intact) throw damaged(entry.fileName);
  };
  try {
    await new Promise<void>((resolve, reject) => {
      zip.on('entry', (entry: yauzl.Entry) => { one(entry).then(() => zip.readEntry(), reject); });
      zip.on('end', resolve);
      zip.on('error', reject);
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
}
