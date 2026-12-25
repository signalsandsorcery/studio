import { createHash } from 'node:crypto';
import {
  createReadStream, createWriteStream, lstatSync, mkdirSync, mkdtempSync,
  promises, renameSync, rmSync, statSync, type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { openStemModelHttpsSource, validModelHttpsSource, type StemModelHttpsSource } from './stem-model-source';
import { retryOnBusy } from '../../shared/retry-fs';
import type { StemModelInstallResult, StemModelStatus } from '../../shared/types/stem-model-setup.types';

const FILENAME = 'ggml-model-htdemucs-4s-f16.bin';

export interface StemModelDescriptor {
  filename: string;
  bytes: number;
  sha256: string;
  /** Source selected by the application. Paths are absolute and HTTPS redirects are explicitly pinned. */
  source: string | StemModelHttpsSource;
}

function approvedDescriptor(descriptor: StemModelDescriptor | undefined): descriptor is StemModelDescriptor {
  return !!descriptor && descriptor.filename === FILENAME
    && Number.isSafeInteger(descriptor.bytes) && descriptor.bytes > 0
    && /^[a-f0-9]{64}$/.test(descriptor.sha256)
    && (typeof descriptor.source === 'string'
      ? path.isAbsolute(descriptor.source)
      : validModelHttpsSource(descriptor.source));
}

function ownedDirectory(directory: string): boolean {
  return lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() === true;
}

function hasBundledModel(directory: string): boolean {
  try {
    const file = statSync(path.join(directory, FILENAME));
    return file.isFile() && file.size > 0;
  } catch {
    return false;
  }
}

function regularFileIdentity(info: BigIntStats, bytes: number): string | undefined {
  if (!info.isFile() || info.size !== BigInt(bytes)) return undefined;
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
}

export class StemSplitterCapability {
  private active?: { controller: AbortController; result: Promise<StemModelInstallResult> };

  constructor(
    private readonly root: string,
    private readonly bundled: string,
    private readonly descriptor?: StemModelDescriptor,
    private readonly supported: boolean = true,
  ) {}

  private installedPath(descriptor: StemModelDescriptor): string {
    return path.join(this.root, 'stem-models', descriptor.sha256);
  }

  private async installed(descriptor: StemModelDescriptor | undefined, signal?: AbortSignal): Promise<string | undefined> {
    if (!approvedDescriptor(descriptor)) return undefined;
    const directory = this.installedPath(descriptor);
    try {
      if (this.ownsModelDirectory(directory)
        && await this.verifyInstalled(path.join(directory, FILENAME), descriptor, signal)
        && this.ownsModelDirectory(directory)) return directory;
    } catch {
      // An inaccessible installed model leaves the legacy bundled lookup available.
    }
    return undefined;
  }

  private ownsModelDirectory(directory: string): boolean {
    return ownedDirectory(this.root) && ownedDirectory(path.dirname(directory)) && ownedDirectory(directory);
  }

  private async verifyInstalled(filename: string, descriptor: StemModelDescriptor, signal?: AbortSignal): Promise<boolean> {
    const { bytes, sha256 } = descriptor;
    signal?.throwIfAborted();
    const identity = regularFileIdentity(await promises.lstat(filename, { bigint: true }), bytes);
    if (!identity) return false;
    signal?.throwIfAborted();
    // Same-size writes can preserve the stat identity. Verify the bytes on each lookup.
    const file = await promises.open(filename, 'r');
    try {
      signal?.throwIfAborted();
      if (regularFileIdentity(await file.stat({ bigint: true }), bytes) !== identity) return false;
      const hash = createHash('sha256');
      const chunk = Buffer.alloc(64 * 1024);
      let remaining = bytes;
      while (remaining > 0) {
        signal?.throwIfAborted();
        const { bytesRead } = await file.read(chunk, 0, Math.min(remaining, chunk.length), null);
        if (bytesRead === 0) return false;
        hash.update(chunk.subarray(0, bytesRead));
        remaining -= bytesRead;
      }
      signal?.throwIfAborted();
      return hash.digest('hex') === sha256
        && regularFileIdentity(await file.stat({ bigint: true }), bytes) === identity
        && regularFileIdentity(await promises.lstat(filename, { bigint: true }), bytes) === identity;
    } finally {
      await file.close();
    }
  }

  async modelPath(): Promise<string> {
    return (await this.installed(this.descriptor)) ?? this.bundled;
  }

  status(): Promise<StemModelStatus> {
    return this.readStatus(this.descriptor);
  }

  private async readStatus(descriptor: StemModelDescriptor | undefined, signal?: AbortSignal): Promise<StemModelStatus> {
    if (!this.supported) return { state: 'unsupported' };
    if (await this.installed(descriptor, signal)) return { state: 'ready', source: 'installed' };
    if (hasBundledModel(this.bundled)) return { state: 'ready', source: 'bundled' };
    return { state: 'missing', installable: approvedDescriptor(descriptor) };
  }

  install(): Promise<StemModelInstallResult> {
    if (this.active) return this.active.result;
    if (!this.supported) return Promise.resolve({ state: 'unavailable' });
    if (!approvedDescriptor(this.descriptor)) {
      return Promise.resolve(hasBundledModel(this.bundled)
        ? { state: 'ready', source: 'bundled' }
        : { state: 'unavailable' });
    }
    const descriptor = { ...this.descriptor };
    const controller = new AbortController();
    const { signal } = controller;
    const result = Promise.resolve().then(async (): Promise<StemModelInstallResult> => {
      if (signal.aborted) return { state: 'cancelled' };
      const current = await this.readStatus(descriptor, signal);
      if (signal.aborted) return { state: 'cancelled' };
      return current.state === 'ready' ? current : this.copyVerified(descriptor, signal);
    }).finally(() => {
      this.active = undefined;
    });
    this.active = { controller, result };
    return result;
  }

  cancel(): boolean {
    if (!this.active || this.active.controller.signal.aborted) return false;
    this.active.controller.abort();
    return true;
  }

  private async copyVerified(descriptor: StemModelDescriptor, signal: AbortSignal): Promise<StemModelInstallResult> {
    let stage: string | undefined;
    try {
      if (typeof descriptor.source === 'string') {
        const source = statSync(descriptor.source);
        if (!source.isFile() || source.size !== descriptor.bytes) {
          throw new Error('The stem model has the wrong file size.');
        }
      }

      if (!path.isAbsolute(this.root)) throw new Error('The app data directory must be absolute.');
      const directory = this.installedPath(descriptor);
      const modelRoot = path.dirname(directory);
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      if (!ownedDirectory(this.root)) throw new Error('The app data directory is unavailable.');
      mkdirSync(modelRoot, { recursive: true, mode: 0o700 });
      if (!ownedDirectory(modelRoot)) throw new Error('The stem model directory is unavailable.');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (!ownedDirectory(directory)) throw new Error('The stem model version directory is unavailable.');

      stage = mkdtempSync(path.join(directory, '.install-'));
      const pending = path.join(stage, FILENAME);
      const sha256 = createHash('sha256');
      let bytes = 0;
      const verify = new Transform({
        transform(chunk: Buffer, _encoding, done): void {
          bytes += chunk.length;
          if (bytes > descriptor.bytes) {
            done(new Error('The stem model exceeds the approved file size.'));
            return;
          }
          sha256.update(chunk);
          done(null, chunk);
        },
      });
      const source = typeof descriptor.source === 'string'
        ? createReadStream(descriptor.source)
        : await openStemModelHttpsSource(descriptor.source, descriptor.bytes, signal);
      await pipeline(source, verify, createWriteStream(pending, { flags: 'wx', mode: 0o600, flush: true }), { signal });
      if (bytes !== descriptor.bytes || sha256.digest('hex') !== descriptor.sha256) {
        throw new Error('The stem model could not be verified.');
      }
      signal.throwIfAborted();
      // A virus scanner may still read what was just written: it is waited for, not downloaded again.
      await retryOnBusy(() => renameSync(pending, path.join(directory, FILENAME)));
      return { state: 'ready', source: 'installed' };
    } catch (error) {
      if (signal.aborted) return { state: 'cancelled' };
      return { state: 'failed', error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (stage) {
        try {
          rmSync(stage, { recursive: true, force: true });
        } catch (error) {
          console.warn('[StemSplitter] Could not remove model staging directory:', error);
        }
      }
    }
  }
}
