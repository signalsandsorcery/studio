'use strict';

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');

// Linux x86-64 UAPI: __O_TMPFILE | O_DIRECTORY. Node does not expose O_TMPFILE.
const O_TMPFILE = 0o20200000;
const chunkSize = 1024 * 1024;
const fields = ['Package', 'Version', 'Architecture'];
const fdPath = fd => `/proc/self/fd/${fd}`;

function snapshotError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

function unchanged(left, right) {
  return right.isFile() && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']
    .every(field => left[field] === right[field]);
}

async function* chunks(handle, length) {
  for (let position = 0; position < length;) {
    const buffer = Buffer.allocUnsafe(Math.min(chunkSize, length - position));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) throw new Error('Incomplete Debian snapshot read');
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

async function copy(source, writer, length) {
  let size = 0;
  for await (const buffer of chunks(source, length)) {
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesWritten } = await writer.write(buffer, offset, buffer.length - offset, size);
      if (bytesWritten === 0) throw new Error('Incomplete Debian snapshot write');
      offset += bytesWritten;
      size += bytesWritten;
    }
  }
  return size;
}

function readControl(snapshot, scratch) {
  const result = spawnSync('/usr/bin/dpkg-deb', ['--field', fdPath(3), ...fields], {
    stdio: ['ignore', 'pipe', 'pipe', snapshot.fd, scratch.fd],
    env: { LC_ALL: 'C', PATH: '/usr/bin:/bin', TMPDIR: fdPath(4) },
    encoding: 'utf8',
    maxBuffer: 64 * 1024,
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Could not read Debian control from the snapshot');
  const rows = result.stdout.trimEnd().split('\n').map(line => /^([^:]+): (.+)$/.exec(line));
  if (rows.length !== fields.length || rows.some(row => !row) ||
      !fields.every(field => rows.filter(row => row[1] === field).length === 1)) {
    throw new Error('Missing or duplicate Debian snapshot control fields');
  }
  return Object.fromEntries(rows.map(row => [row[1], row[2]]));
}

async function openWriter(scratch) {
  try {
    return await fs.open(fdPath(scratch.fd), O_TMPFILE | constants.O_EXCL | constants.O_RDWR, 0o600);
  } catch (error) {
    if (['EINVAL', 'EISDIR', 'EOPNOTSUPP', 'ENOSYS'].includes(error.code)) {
      throw snapshotError('EDEBSNAPSHOTUNSUPPORTED', 'Scratch filesystem lacks anonymous Linux snapshot support', error);
    }
    throw error;
  }
}

async function withLinuxDebSnapshot({ sourceDir, scratchDir, artifactName }, consume) {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw snapshotError('EDEBSNAPSHOTUNSUPPORTED', 'Debian snapshots require Linux x64');
  }
  if (typeof artifactName !== 'string' || !artifactName.endsWith('.deb') ||
      artifactName !== path.basename(artifactName)) {
    throw new Error('Expected a Debian artifact basename');
  }
  const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const handles = [];
  const open = async (...args) => {
    const handle = await fs.open(...args);
    handles.push(handle);
    return handle;
  };
  let admitted = false;
  try {
    const directory = await open(sourceDir, dirFlags);
    const sourceDirectory = await directory.stat({ bigint: true });
    const scratch = await open(scratchDir, dirFlags);
    const scratchInfo = await scratch.stat();
    if (scratchInfo.uid !== process.getuid() || (scratchInfo.mode & 0o077) !== 0) {
      throw new Error('Expected a Linux Debian scratch directory private to the current user');
    }
    const sourcePath = path.join(fdPath(directory.fd), artifactName);
    const source = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const original = await source.stat({ bigint: true });
    if (!original.isFile() || original.size <= 0n || original.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Expected a nonempty regular Debian artifact with a safe byte count');
    }
    const capacity = await fs.statfs(fdPath(scratch.fd), { bigint: true });
    if (capacity.bavail * capacity.bsize < original.size) {
      throw snapshotError('EDEBSNAPSHOTSPACE', 'Scratch filesystem has insufficient space for one complete Debian snapshot');
    }
    const length = Number(original.size);
    const writer = await openWriter(scratch);
    let snapshot;
    try {
      const bytes = await copy(source, writer, length);
      if (BigInt(bytes) !== original.size || !unchanged(original, await source.stat({ bigint: true }))) {
        throw new Error('Debian source changed before admission');
      }
      await writer.chmod(0o400);
      snapshot = await open(fdPath(writer.fd), constants.O_RDONLY);
    } finally {
      await writer.close();
    }
    const snapInfo = await snapshot.stat({ bigint: true });
    if (snapInfo.nlink !== 0n || snapInfo.size !== original.size || (snapInfo.mode & 0o777n) !== 0o400n) {
      throw new Error('Debian snapshot is not anonymous and read-only');
    }
    const control = readControl(snapshot, scratch);
    const digest = createHash('sha256');
    let bytes = 0;
    for await (const buffer of chunks(snapshot, length)) {
      digest.update(buffer);
      bytes += buffer.length;
    }
    if (BigInt(bytes) !== snapInfo.size) throw new Error('Incomplete Debian snapshot read');
    const current = await fs.lstat(sourcePath, { bigint: true, throwIfNoEntry: false });
    const currentDirectory = await fs.lstat(sourceDir, { bigint: true, throwIfNoEntry: false });
    if (!current || !unchanged(original, current) || !currentDirectory?.isDirectory() ||
        sourceDirectory.dev !== currentDirectory.dev || sourceDirectory.ino !== currentDirectory.ino) {
      throw new Error('Debian source changed before admission');
    }
    admitted = true;
    return await consume({ control, bytes, sha256: digest.digest('hex') }, chunks(snapshot, length));
  } catch (error) {
    if (!admitted && (error.code === 'ENOSPC' || error.code === 'EDQUOT')) {
      throw snapshotError('EDEBSNAPSHOTSPACE', 'Scratch filesystem ran out of space for the Debian snapshot', error);
    }
    throw error;
  } finally {
    await Promise.allSettled(handles.reverse().map(handle => handle.close()));
  }
}

module.exports = { withLinuxDebSnapshot };
