/**
 * A whole project as ONE file: `Song.sasproject.zip`, an ordinary zip that holds the project's folder.
 *
 * Any computer unpacks it with a double-click, and what comes out is a project that opens. The app opens the file too:
 * it unpacks it as a NEW project into the folder for new projects, and only reads the file.
 *
 * Export: the engine writes its own clean copy (`project.export`: the committed state, no trash, cache or lock) into a
 * hidden folder beside the target, and that copy is zipped. The name appears only when the zip is whole.
 *
 * Open: nothing in the file is trusted. Every entry is looked at before the first byte is written (one project folder,
 * plain paths inside it, no links, no encryption, room on the disk), zip's own sizes and checksums are enforced while
 * unpacking, and the project's file table is verified before the project gets its name.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';

import { diskSpaceMessage, isDiskFullText } from '../../shared/disk-space-message';
import { isProjectArchivePath, isSasprojectPath, PROJECT_ARCHIVE_EXTENSION, SASPROJECT_EXTENSION, sasprojectFolderName } from '../../shared/types/project-ref';
import type { CoreOpenHooks, CoreOpenResult, CoreSaveResult } from './core-project-session';
import { packageMember, verifySasprojectPackage, type PackageVerifyReport } from './core-package-verify';
import { zipEntryDiskRelPath } from './zip-utils';

const fsp = fs.promises;

const EXPORT_PREFIX = '.project-export-';
const IMPORT_PREFIX = '.project-import-';
/** Sound does not get smaller by zipping, and it is nearly all of a project: it is stored as it is. */
const STORED = /\.(wav|aiff?|flac|ogg|mp3|m4a|qoa|caf)$/i;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A refusal in the words the musician reads. */
class ArchiveRefusal extends Error {
  constructor(readonly code: string, text: string) {
    super(text);
  }
}

const notAProject = (why: string): ArchiveRefusal =>
  new ArchiveRefusal('PROJECT_FILE', `This zip file is not a project that can be opened: ${why} Nothing was opened or changed.`);

/** Takes away a folder that this module made with `mkdtemp`, and nothing else. */
async function removeOwn(dir: string, prefix: string): Promise<void> {
  if (!path.basename(dir).startsWith(prefix)) return;
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
}

// ---------------------------------------------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------------------------------------------

/** The project's folder name inside the file: `Song.zip` and `Song.sasproject.zip` both hold `Song.sasproject`. */
function folderNameFor(target: string): string {
  const stem = path.basename(target).slice(0, -(PROJECT_ARCHIVE_EXTENSION.length + 1));
  return isSasprojectPath(stem) ? stem : `${stem}.${SASPROJECT_EXTENSION}`;
}

interface Listed { abs: string; rel: string; dir: boolean }

async function listTree(root: string, rel = ''): Promise<Listed[]> {
  const out: Listed[] = [];
  const entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true });
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const under = rel === '' ? entry.name : `${rel}/${entry.name}`;
    const abs = path.join(root, under);
    if (entry.isDirectory()) out.push({ abs, rel: under, dir: true }, ...(await listTree(root, under)));
    else if (entry.isFile()) out.push({ abs, rel: under, dir: false });
    else throw new Error(`The project holds something that is neither a file nor a folder: ${under}`);
  }
  return out;
}

async function zipFolder(project: string, staged: string): Promise<void> {
  const archiver = (await import('archiver')).default;
  const top = path.basename(project);
  const listed = await listTree(project);
  const output = fs.createWriteStream(staged);
  const archive = archiver('zip', { zlib: { level: 6 } });
  // `warning` is how a file that went away is told. An export without it would be a broken project.
  const failed = new Promise<never>((_, reject) => {
    archive.on('warning', reject);
    archive.on('error', reject);
  });
  failed.catch(() => undefined);
  for (const { abs, rel, dir } of listed) {
    const name = `${top}/${rel}`;
    const folder = { name: `${name}/`, type: 'directory' };
    const stored = { name, store: STORED.test(rel) };
    if (dir) archive.append('', folder);
    else archive.file(abs, stored);
  }
  const written = pipeline(archive, output);
  written.catch(() => undefined);
  try {
    await Promise.race([Promise.all([archive.finalize(), written]), failed]);
  } catch (err) {
    archive.abort();
    output.destroy();
    if (!output.closed) await new Promise<void>((resolve) => { output.once('close', () => resolve()); });
    throw err;
  }
}

/** Sounds the project only points at: they are not in its folder, so they are not in the file. */
async function soundsOutside(folder: string): Promise<number> {
  const manifest = JSON.parse(await fsp.readFile(path.join(folder, 'manifest.json'), 'utf8')) as { audio?: Record<string, { mode?: unknown } | null> };
  return Object.values(manifest.audio ?? {}).filter((a) => a?.mode === 'external').length;
}

export interface ProjectArchiveExport extends CoreSaveResult {
  bytes?: number;
  /** What the musician should know about the file, in words. */
  notes?: string[];
}

/**
 * Write the open project to `target` (a path that ends in `.zip`) as one file. It stays open where it is.
 * `replace`: the user confirmed replacing the FILE at this exact path. Without it an existing name is refused.
 */
export async function exportProjectArchive(
  target: string,
  opts?: { replace?: boolean },
  exportPackage?: (dest: string) => Promise<CoreSaveResult>,
): Promise<ProjectArchiveExport> {
  const refuse = (errorCode: string, error: string): ProjectArchiveExport => ({ success: false, errorCode, error });
  if (!isProjectArchivePath(target)) return refuse('PROJECT_FILE', `A project is exported as one file with a name that ends in .${PROJECT_ARCHIVE_EXTENSION}.`);
  const parent = path.dirname(target);
  const taken = (): string | null => {
    const there = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!there) return null;
    if (!there.isFile()) return `Nothing was exported: "${path.basename(target)}" is already there and is not a file. Choose another name.`;
    return opts?.replace ? null : `Nothing was exported: "${path.basename(target)}" already exists. Choose another name.`;
  };
  if (!fs.existsSync(parent)) return refuse('EXPORT_NO_PARENT', `Nothing was exported: the folder ${parent} does not exist.`);
  const existing = taken();
  if (existing) return refuse('EXPORT_EXISTS', existing);

  const { writeExportBeside } = await import('./core-scene-export');
  const copyOut = exportPackage ?? (await import('./core-project-session')).exportCoreProject;
  let dir: string | null = null;
  try {
    dir = await fsp.mkdtemp(path.join(parent, EXPORT_PREFIX));
    const copy = path.join(dir, folderNameFor(target));
    const exported = await copyOut(copy);
    if (!exported.success) return exported;
    const outside = await soundsOutside(copy);
    await writeExportBeside(target, (staged) => zipFolder(copy, staged), () => {
      const now = taken();
      if (now) throw new ArchiveRefusal('EXPORT_EXISTS', now);
    });
    const notes = outside > 0
      ? [`${outside === 1 ? 'One sound is' : `${outside} sounds are`} kept outside the project, so ${outside === 1 ? 'it is' : 'they are'} not in this file. On another computer ${outside === 1 ? 'it' : 'they'} will be missing.`]
      : [];
    return { ...exported, filePath: target, bytes: (await fsp.stat(target)).size, notes };
  } catch (err) {
    if (err instanceof ArchiveRefusal) return refuse(err.code, err.message);
    const text = messageOf(err);
    return refuse('EXPORT_FAILED', isDiskFullText(text) ? diskSpaceMessage('export this project') : `Nothing was exported: ${text}`);
  } finally {
    if (dir) await removeOwn(dir, EXPORT_PREFIX);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Open
// ---------------------------------------------------------------------------------------------------------------

function openZip(file: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: false }, (err, zip) => (err || !zip ? reject(err ?? new Error('not a zip')) : resolve(zip)));
  });
}

function entriesOf(zip: yauzl.ZipFile): Promise<yauzl.Entry[]> {
  return new Promise((resolve, reject) => {
    const all: yauzl.Entry[] = [];
    zip.on('entry', (entry: yauzl.Entry) => {
      all.push(entry);
      zip.readEntry();
    });
    zip.on('end', () => resolve(all));
    zip.on('error', reject);
    zip.readEntry();
  });
}

/** What the operating system adds when it zips a folder, and what a project never carries to another place. */
function leftOut(name: string): boolean {
  const parts = name.split('/');
  return parts[0] === '__MACOSX' || parts[parts.length - 1] === '.DS_Store' || parts[1] === '.cache' || (parts[1] === '.lock' && parts.length === 2);
}

interface Member { entry: yauzl.Entry; rel: string; dir: boolean }

/** The one project folder in the zip and its files, every path checked. Nothing has been written yet. */
function planOf(entries: readonly yauzl.Entry[]): { top: string; members: Member[]; bytes: number } {
  const kept = entries.filter((e) => !leftOut(e.fileName));
  const tops = new Set(kept.map((e) => e.fileName.split('/')[0]));
  const [top] = tops;
  if (tops.size !== 1 || !top || !isSasprojectPath(top)) throw notAProject(`it must hold one folder whose name ends in .${SASPROJECT_EXTENSION}, and nothing beside it.`);
  const members: Member[] = [];
  let bytes = 0;
  for (const entry of kept) {
    const dir = entry.fileName.endsWith('/');
    const rel = entry.fileName.slice(top.length + 1).replace(/\/$/, '');
    if (rel === '') {
      if (dir) continue;
      throw notAProject(`"${top}" in it is a file, not a folder.`);
    }
    // eslint-disable-next-line no-bitwise -- the upper half holds the Unix mode
    if (((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000) throw notAProject(`it holds a link ("${rel}"), and a project has none.`);
    // eslint-disable-next-line no-bitwise -- bit 0: encrypted
    if ((entry.generalPurposeBitFlag & 1) !== 0) throw notAProject('it is locked with a password. Unpack it first, then open the project folder.');
    // The second half: a name this computer would have to change is no file of a project.
    if (packageMember(path.resolve('/p'), rel) === null || zipEntryDiskRelPath(rel) !== rel) throw notAProject(`it holds a file name that is not allowed ("${rel}").`);
    members.push({ entry, rel, dir });
    bytes += entry.uncompressedSize;
  }
  if (!members.some((m) => m.rel === 'manifest.json' && !m.dir)) throw notAProject('the project\'s file manifest.json is not in it.');
  return { top, members, bytes };
}

const freeBytesIn = async (dir: string): Promise<number | null> => {
  try {
    const st = await fsp.statfs(dir);
    return st.bavail * st.bsize;
  } catch {
    return null; // not known: no false refusal
  }
};

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  // eslint-disable-next-line no-bitwise -- CRC-32, the checksum of the zip format
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

/** Passes the bytes on and refuses them at the end when their checksum is not `expected`: yauzl compares sizes only. */
function checkedCrc(expected: number): Transform {
  let crc = 0xffffffff;
  return new Transform({
    transform(chunk: Buffer, _encoding, done): void {
      // eslint-disable-next-line no-bitwise -- CRC-32
      for (let i = 0; i < chunk.length; i++) crc = CRC_TABLE[(crc ^ chunk[i]) & 0xff] ^ (crc >>> 8);
      done(null, chunk);
    },
    flush(done): void {
      // eslint-disable-next-line no-bitwise -- CRC-32
      done((crc ^ 0xffffffff) >>> 0 === expected >>> 0 ? null : new Error('its checksum does not match'));
    },
  });
}

async function writeEntry(zip: yauzl.ZipFile, entry: yauzl.Entry, to: string): Promise<void> {
  const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
    zip.openReadStream(entry, (err, s) => (err || !s ? reject(err ?? new Error('no data')) : resolve(s)));
  });
  // `wx`: two entries with one name (or two that this disk holds for one) are a damaged file, never a silent overwrite.
  const checked = checkedCrc(entry.crc32);
  const file = fs.createWriteStream(to, { flags: 'wx' });
  // Not `pipeline`: it waits for the source to close, and yauzl's unpacking stream never says so when the disk is full or
  // the name is taken. The open would wait for ever.
  try {
    await new Promise<void>((resolve, reject) => {
      stream.on('error', reject);
      checked.on('error', reject);
      file.on('error', reject);
      file.on('close', resolve);
      stream.pipe(checked).pipe(file);
    });
  } catch (err) {
    (stream as Readable).destroy();
    checked.destroy();
    // Windows removes no file that is open.
    if (!file.closed) await new Promise<void>((resolve) => { file.once('close', () => resolve()); file.destroy(); });
    throw err;
  }
}

export interface UnpackedProject { path: string; warnings: string[] }

export interface UnpackDeps {
  freeBytes?: (dir: string) => Promise<number | null>;
  /** The free path for a project of that name. */
  place(name: string): string;
}

/** Unpack and check `file` in `folder`, then hand the project folder to `settle`, which gives it its place. */
async function unpackInto<T>(file: string, folder: string, settle: (staged: string, name: string, warnings: string[], report: PackageVerifyReport) => Promise<T>, freeBytes = freeBytesIn): Promise<T> {
  let zip: yauzl.ZipFile;
  try {
    zip = await openZip(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code) throw new ArchiveRefusal(code === 'ENOENT' ? 'PROJECT_NOT_FOUND' : 'PROJECT_FILE', code === 'ENOENT' ? `No file at ${file}` : `The file could not be read: ${messageOf(err)}`);
    throw notAProject('it is damaged, or only a part of it arrived. Copy or download it again.');
  }
  let dir: string | null = null;
  try {
    let entries: yauzl.Entry[];
    try {
      entries = await entriesOf(zip);
    } catch {
      throw notAProject('it is damaged, or only a part of it arrived. Copy or download it again.');
    }
    const { top, members, bytes } = planOf(entries);
    await fsp.mkdir(folder, { recursive: true });
    const free = await freeBytes(folder);
    if (free !== null && bytes > free) throw new ArchiveRefusal('DISK_FULL', diskSpaceMessage('open this project', bytes, free));
    dir = await fsp.mkdtemp(path.join(folder, IMPORT_PREFIX));
    const staged = path.join(dir, `project.${SASPROJECT_EXTENSION}`);
    await fsp.mkdir(staged);
    for (const { entry, rel, dir: isDir } of members) {
      const to = path.join(staged, rel);
      try {
        await fsp.mkdir(isDir ? to : path.dirname(to), { recursive: true });
        if (!isDir) await writeEntry(zip, entry, to);
      } catch (err) {
        if (isDiskFullText(messageOf(err))) throw new ArchiveRefusal('DISK_FULL', diskSpaceMessage('open this project', bytes, free));
        const code = (err as NodeJS.ErrnoException).code;
        // A damaged entry has no code of the system. A name that is taken has one.
        if (code && !/^(EEXIST|ENOTDIR|Z_\w+)$/.test(code)) throw err;
        throw notAProject(`"${rel}" in it is damaged. Copy or download the file again.`);
      }
    }
    const checked = await verifySasprojectPackage(staged);
    if (!checked.ok) throw notAProject('its project manifest could not be read. It may have been made by a newer version.');
    const { report } = checked;
    if (report.opensAt === 'recovery') throw notAProject('files the project needs are missing or damaged in it. Export it again from the original project.');
    const warnings: string[] = [];
    if (report.problems.length > 0) {
      const names = report.problems.slice(0, 3).map((p) => p.path).join(', ');
      warnings.push(`The file was made with ${report.problems.length === 1 ? 'a part' : `${report.problems.length} parts`} missing or damaged: ${names}${report.problems.length > 3 ? ', …' : ''}.`);
    }
    if (report.externalAudio.length > 0) {
      warnings.push(`${report.externalAudio.length === 1 ? 'One sound was' : `${report.externalAudio.length} sounds were`} kept outside the project and ${report.externalAudio.length === 1 ? 'is' : 'are'} not in the file.`);
    }
    return await settle(staged, sasprojectFolderName(top), warnings, report);
  } finally {
    zip.close();
    if (dir) await removeOwn(dir, IMPORT_PREFIX);
  }
}

const refusalOf = (err: unknown): { ok: false; errorCode: string; error: string } =>
  err instanceof ArchiveRefusal
    ? { ok: false, errorCode: err.code, error: err.message }
    : { ok: false, errorCode: 'PROJECT_FILE', error: `The project file could not be opened: ${messageOf(err)}` };

/** Check a project file without opening it: unpacked in a folder of its own in `scratch`, which is taken away again. */
export async function verifyProjectArchive(file: string, scratch: string): Promise<{ ok: true; report: PackageVerifyReport } | { ok: false; errorCode: string; error: string }> {
  try {
    return { ok: true, report: await unpackInto(file, scratch, async (_staged, _name, _warnings, report) => report) };
  } catch (err) {
    return refusalOf(err);
  }
}

/** Unpack a project file as a new project in `folder`. The file is only read; no project there is ever replaced. */
export async function unpackProjectArchive(file: string, folder: string, deps: UnpackDeps): Promise<({ ok: true } & UnpackedProject) | { ok: false; errorCode: string; error: string }> {
  try {
    const made = await unpackInto(file, folder, async (staged, name, warnings) => {
      const to = deps.place(name);
      await fsp.rename(staged, to);
      return { path: to, warnings };
    }, deps.freeBytes);
    return { ok: true, ...made };
  } catch (err) {
    return refusalOf(err);
  }
}

export type ProjectArchiveOpenResult = CoreOpenResult & { warnings: string[] };

/** Open a project file as a NEW project. The open project is closed as by any open, and only once the new one is there. */
export async function openProjectArchive(file: string, hooks?: CoreOpenHooks): Promise<ProjectArchiveOpenResult> {
  const session = await import('./core-project-session');
  let warnings: string[] = [];
  let made: string | null = null;
  const opened = await session.openPreparedCoreProject(async (folder) => {
    const r = await unpackProjectArchive(file, folder, { place: (name) => session.uniquePackagePath(folder, name) });
    if (!r.ok) return r;
    ({ warnings, path: made } = r);
    return { ok: true, path: r.path };
  }, hooks);
  // The unpacked project stands: it is opened from the list once what stopped the open is over.
  const error = !opened.success && made ? `${opened.error ?? 'It could not be opened.'} The project was unpacked and is kept: ${made}` : opened.error;
  return { ...opened, ...(error ? { error } : {}), warnings };
}
