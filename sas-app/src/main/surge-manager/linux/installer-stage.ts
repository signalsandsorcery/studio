import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream, promises as fs } from 'node:fs';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const handoffPrefix = 'handoff-';
const handoffLifetimeMs = 24 * 60 * 60 * 1000;

async function stageRoot(temporaryDirectory: string): Promise<string> {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('Cannot identify the Linux installer staging owner.');
  const root = join(temporaryDirectory, `signals-and-sorcery-surge-${uid}`);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(root);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
    throw new Error('Linux installer staging directory is not private.');
  }

  // Software Install can forward the pathname to an existing process. Keep a
  // successful handoff readable across Studio exit, then prune expired copies
  // on a later request. The system can also clean its temporary directory.
  const expiresBefore = Date.now() - handoffLifetimeMs;
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^handoff-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    const directory = join(root, entry.name);
    const old = await fs.lstat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (old?.isDirectory() && old.uid === uid && (old.mode & 0o077) === 0 && old.mtimeMs < expiresBefore) {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }
  return root;
}

async function copyPackage(source: string, destination: string): Promise<void> {
  const input = await fs.open(source, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await input.stat();
    if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size <= 0) {
      throw new Error('The selected Surge XT package is not a readable regular file.');
    }
    await pipeline(
      input.createReadStream({ autoClose: false, end: info.size - 1 }),
      createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
    );
  } finally {
    await input.close();
  }
}

export async function handOffVerifiedPackage(
  source: string,
  temporaryDirectory: string,
  expectedHash: string,
  launch: (stagedPackage: string) => Promise<void>,
): Promise<void> {
  const root = await stageRoot(temporaryDirectory);
  const directory = await fs.mkdtemp(join(root, handoffPrefix));
  const stagedPackage = join(directory, basename(source));
  try {
    await copyPackage(source, stagedPackage);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(stagedPackage)) hash.update(chunk);
    if (hash.digest('hex') !== expectedHash) {
      throw new Error('The selected Surge XT package failed the integrity check.');
    }
    await fs.chmod(stagedPackage, 0o400);
    await launch(stagedPackage);
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}
