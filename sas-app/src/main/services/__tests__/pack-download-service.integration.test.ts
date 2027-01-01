/**
 * @jest-environment node
 *
 * Integration tests for PackDownloadService.startDownload + the full
 * download → verify → extract → atomic-install pipeline.
 *
 * Uses Node test environment (not jsdom) so archiver's setImmediate +
 * Node fs streams work natively, matching the main-process runtime.
 *
 * Approach:
 *  - Mock `global.fetch` to return a zip Buffer built fresh per test with
 *    `archiver`, so we exercise the REAL extract + install code paths
 *    against REAL files.
 *  - Mock `paths` module so all install paths land under a per-test temp
 *    dir (no permanent state leaks between tests).
 *  - Stub `electron`'s BrowserWindow — we pass null to startDownload so
 *    progress events get dropped on the floor (we assert on terminal
 *    state via the install marker + filesystem, not on progress payloads).
 *
 * Covered cases (mapped to the user's "important" scenarios):
 *  1) Cold install: empty userData → button-click flow ends with marker
 *     present + sample files extracted at expected paths.
 *  2) Version upgrade: stale marker → atomic swap installs new content
 *     and old content is fully gone (no orphaned files).
 *  3) User deletion: previously installed → user removes dir → re-download
 *     restores it without manual cleanup.
 *  4) Failure recovery:
 *       a) HTTP 404
 *       b) HTTP 200 but content-length lies → size verification rejects
 *       c) sha256 mismatch (when config has one)
 *       d) zip is malformed (random bytes)
 *       e) zip extracts but missing _pack-version.json
 *       f) marker present but packId doesn't match
 *       g) marker present but version doesn't match expectedVersion
 *       h) staging dir orphaned from previous crash → next install cleans it
 *  5) Concurrent calls:
 *       a) same pack: second call rejected without affecting first
 *       b) different packs: both succeed in parallel, neither blocks
 *  6) Path-traversal guard: zip entry with ".." in name rejected
 */

const mockStartKeyPass = jest.fn(async (_packId: string): Promise<number> => 0);
jest.mock('../loop-library', () => ({
  ...jest.requireActual<typeof import('../loop-library')>('../loop-library'),
  startLibraryKeyAnalysis: (packId: string) => mockStartKeyPass(packId),
}));

jest.mock('../user-intent', () => ({
  userIntentHandler: (_channel: string, handler: unknown) => handler,
}));
jest.mock('../../tools/lib/prerequisites', () => ({
  requireProjectAsync: () => { throw new Error('A versioned pack read must not require a project'); },
}));

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import archiver from 'archiver';

// ── Per-test temp dir hosting our fake `<userData>/` ───────────────────────
let tmpUserData: string;

jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: () => tmpUserData,
  getSamplePacksDir: () => path.join(tmpUserData, 'sample-packs'),
  getUserDataSubpath: (...parts: string[]) => path.join(tmpUserData, ...parts),
  expandUserDataPath: (p: string) => p,
  APP_NAME: 'signals-and-sorcery-test',
}));

// Stub electron so the BrowserWindow value-import in pack-download-service
// resolves cleanly. We never use it; we pass null to startDownload.
jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn() },
  BrowserWindow: class {
    isDestroyed(): boolean { return false; }
    webContents = { send: jest.fn() };
  },
}));

// Mock the sample-ingestion-service so the importToLibrary branch (loops pack)
// exercises the REAL download→verify→extract pipeline without running real
// audio analysis or DB writes. We assert it's invoked against the staging dir.
const mockImportFromDirectory = jest.fn(
  async (_dir: string, _onProgress?: unknown) => ({ imported: 3, skipped: 0, errors: [] as unknown[] })
);
jest.mock('../sample-ingestion-service', () => ({
  getSampleIngestionService: () => ({ importFromDirectory: mockImportFromDirectory }),
}));

import { ipcMain } from 'electron';
import { registerPackHandlers } from '../../handlers/packs';
import { pack_get_status, pack_list_available } from '../../tools/pack-tools';
import { readLibraryIndex } from '../loop-library-index';
import { PackDownloadService } from '../pack-download-service';
import { DRUM_PACK, INSTRUMENT_PACK, LOOP_PACK, type PackConfig } from '../../../shared/constants/sample-packs';

// ── Test fixtures ──────────────────────────────────────────────────────────

interface ZipFile {
  /** Path inside the zip (forward-slashed). */
  archivePath: string;
  /** Bytes / string contents. */
  content: string | Buffer;
}

/**
 * Build a fresh in-memory zip with a `_pack-version.json` at root + the
 * supplied payload entries. The marker uses real JSON so the service's
 * post-extract parsing works.
 */
async function buildZip(
  packId: string,
  version: string,
  payload: ZipFile[],
  opts: { markerOverride?: object | null } = {},
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const archive = archiver('zip', { zlib: { level: 6 } });
    const chunks: Buffer[] = [];
    archive.on('data', (chunk: Buffer) => chunks.push(chunk));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);

    // marker (omit only if explicitly set to null)
    if (opts.markerOverride !== null) {
      const manifest = opts.markerOverride ?? {
        packId,
        version,
        schemaVersion: 1,
        buildDate: '2026-05-23T00:00:00Z',
        sourceCommit: 'test',
        sizeBytesUncompressed: 0,
        fileCount: payload.length,
      };
      archive.append(JSON.stringify(manifest, null, 2), { name: '_pack-version.json' });
    }
    for (const f of payload) {
      archive.append(f.content, { name: f.archivePath });
    }
    archive.finalize();
  });
}

/** Mock global.fetch to return `body` (or a non-200 response). */
function mockFetch(
  body: Buffer | null,
  opts: { status?: number; contentLength?: number } = {},
): jest.Mock<(_url: string, _init?: RequestInit) => Promise<Response>> {
  const status = opts.status ?? 200;
  const mock = jest.fn(async (_url: string, _init?: RequestInit): Promise<Response> => {
    if (status !== 200) {
      return {
        ok: false,
        status,
        statusText: `Mock ${status}`,
        headers: new Headers(),
        body: null,
      } as unknown as Response;
    }
    if (!body) throw new Error('mockFetch: body required for 200 response');
    const sentLength = opts.contentLength ?? body.length;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(body));
        controller.close();
      },
    });
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-length': String(sentLength) }),
      body: stream,
    } as unknown as Response;
  });
  global.fetch = mock as unknown as typeof global.fetch;
  return mock;
}

/** Patch a pack config's sha256 + sizeBytes + installedSizeBytes to match an actual buffer. */
function patchPackConfig(packId: 'sas-drum-pack' | 'sas-instrument-pack' | 'sas-loop-library', body: Buffer): {
  restore: () => void;
} {
  const config =
    packId === 'sas-drum-pack' ? DRUM_PACK : packId === 'sas-instrument-pack' ? INSTRUMENT_PACK : LOOP_PACK;
  const originalSize = config.sizeBytes;
  const originalSha = config.sha256;
  const originalInstalledSize = config.installedSizeBytes;
  // We need to mutate in place because the constants are imported by value
  // into PackDownloadService — Object.defineProperty + writable lets us swap.
  (config as { sizeBytes: number }).sizeBytes = body.length;
  (config as { sha256: string | undefined }).sha256 = crypto
    .createHash('sha256')
    .update(body)
    .digest('hex');
  // Keep the disk-space preflight proportional to the tiny test zip — the real
  // value (e.g. ~85 GB for the instrument pack) would make these tests depend
  // on the host machine's actual free space.
  (config as { installedSizeBytes: number | undefined }).installedSizeBytes = body.length;
  return {
    restore: () => {
      (config as { sizeBytes: number }).sizeBytes = originalSize;
      (config as { sha256: string | undefined }).sha256 = originalSha;
      (config as { installedSizeBytes: number | undefined }).installedSizeBytes = originalInstalledSize;
    },
  };
}

/** Read the installed marker version directly (no service indirection). */
function readMarkerVersion(installSubdir: 'drums' | 'instruments'): string | null {
  const markerPath = path.join(tmpUserData, 'sample-packs', installSubdir, '_pack-version.json');
  if (!fs.existsSync(markerPath)) return null;
  try {
    const raw = fs.readFileSync(markerPath, 'utf-8');
    return JSON.parse(raw).version ?? null;
  } catch {
    return null;
  }
}

/** Recursive listing of relative paths under a dir (sorted, for asserts). */
function lsRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string, prefix: string): void => {
    for (const name of fs.readdirSync(d).sort()) {
      const abs = path.join(d, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) walk(abs, rel);
      else out.push(rel);
    }
  };
  walk(dir, '');
  return out.sort();
}

// ── Test setup ─────────────────────────────────────────────────────────────

let originalFetch: typeof global.fetch;

beforeEach(() => {
  tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-svc-int-'));
  originalFetch = global.fetch;
  // S-173: plenty of free space, always — the disk preflight read the HOST's free space, so with
  // < ~4 GB free 'HTTP 404 → error result' failed on the guard instead of the 404 (mgmt's S-168
  // gate). The guard itself is covered by pack-download-preflight.test.ts (its own statfs mock).
  jest.spyOn(fs.promises, 'statfs').mockImplementation((async () => ({ bavail: 2 ** 40, bsize: 4096 }) as fs.StatsFs) as unknown as typeof fs.promises.statfs);
});

afterEach(async () => {
  global.fetch = originalFetch;
  jest.restoreAllMocks(); // S-173: the statfs stub
  await PackDownloadService.cancelDownload('sas-drum-pack').catch(() => {});
  await PackDownloadService.cancelDownload('sas-instrument-pack').catch(() => {});
  if (tmpUserData && fs.existsSync(tmpUserData)) {
    fs.rmSync(tmpUserData, { recursive: true, force: true });
  }
});

describe('Versioned pack onboarding acceptance', () => {
  it('reports the same Drum and Loop identities through Welcome IPC and the versioned tool', async () => {
    const register = jest.mocked(ipcMain.handle);
    register.mockClear();
    registerPackHandlers();
    const welcomeCatalog = register.mock.calls.find(([channel]) => channel === 'pack:get-available')?.[1];
    if (!welcomeCatalog) throw new Error('Welcome versioned pack catalog was not registered');

    const rows = (await welcomeCatalog({} as Electron.IpcMainInvokeEvent)) as PackConfig[];
    const headless = await pack_list_available.handler({ family: 'versioned' });
    const identities = (catalog: readonly PackConfig[]) => catalog
      .filter(({ installSubdir }) => installSubdir === 'drums' || installSubdir === 'loops')
      .map(({ packId, expectedVersion, installSubdir }) => ({ packId, expectedVersion, installSubdir }));

    expect(headless).toMatchObject({ success: true, changes: { versioned: expect.any(Array) } });
    expect(identities(rows)).toEqual([
      { packId: 'sas-drum-pack', expectedVersion: '3', installSubdir: 'drums' },
      { packId: 'sas-loop-library', expectedVersion: '1', installSubdir: 'loops' },
    ]);
    expect(identities(headless.changes?.versioned as PackConfig[])).toEqual(identities(rows));
  });
});

// ──────────────────────────────────────────────────────────────────────────
//  Scenario 1: cold install
// ──────────────────────────────────────────────────────────────────────────

describe('PackDownloadService — cold install (user has no samples)', () => {
  it('downloads, verifies, extracts, and writes the install marker', async () => {
    const zip = await buildZip('sas-drum-pack', DRUM_PACK.expectedVersion, [
      { archivePath: 'kick/kick-01.wav', content: Buffer.from('FAKE-WAV-KICK') },
      { archivePath: 'snare/snare-01.wav', content: Buffer.from('FAKE-WAV-SNARE') },
    ]);
    const patch = patchPackConfig('sas-drum-pack', zip);
    mockFetch(zip);

    expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(false);
    expect(readMarkerVersion('drums')).toBeNull();

    const result = await PackDownloadService.startDownload('sas-drum-pack', null);

    expect(result.success).toBe(true);
    expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(true);
    expect(readMarkerVersion('drums')).toBe(DRUM_PACK.expectedVersion);

    const installed = lsRecursive(path.join(tmpUserData, 'sample-packs', 'drums'));
    expect(installed).toContain('_pack-version.json');
    expect(installed).toContain('kick/kick-01.wav');
    expect(installed).toContain('snare/snare-01.wav');

    // sample content should match what we put in the zip
    const kickBytes = fs.readFileSync(
      path.join(tmpUserData, 'sample-packs', 'drums', 'kick', 'kick-01.wav'),
    );
    expect(kickBytes.toString()).toBe('FAKE-WAV-KICK');

    patch.restore();
  });

  it('does not leave a staging dir behind on success', async () => {
    const zip = await buildZip('sas-drum-pack', DRUM_PACK.expectedVersion, [
      { archivePath: 'kick/kick.wav', content: 'x' },
    ]);
    const patch = patchPackConfig('sas-drum-pack', zip);
    mockFetch(zip);

    await PackDownloadService.startDownload('sas-drum-pack', null);

    const staging = path.join(tmpUserData, 'sample-packs', '.drums-staging');
    expect(fs.existsSync(staging)).toBe(false);

    patch.restore();
  });
});

// ──────────────────────────────────────────────────────────────────────────
//  Scenario 2: version mismatch → atomic upgrade
// ──────────────────────────────────────────────────────────────────────────

describe('PackDownloadService — version upgrade replaces install atomically', () => {
  it('keeps the previous installed pack when the final rename fails', async () => {
    const packId = 'sas-drum-pack';
    const installedDir = path.join(tmpUserData, 'sample-packs', 'drums');
    const stagingDir = path.join(tmpUserData, 'sample-packs', '.drums-staging');
    const original = await buildZip(packId, DRUM_PACK.expectedVersion, [
      { archivePath: 'kick/prior.wav', content: 'PRIOR-KICK' },
      { archivePath: 'snare/prior.wav', content: 'PRIOR-SNARE' },
    ]);
    const originalConfig = patchPackConfig(packId, original);
    try {
      mockFetch(original);
      expect(await PackDownloadService.startDownload(packId, null)).toMatchObject({ success: true });
    } finally {
      originalConfig.restore();
    }
    const snapshot = (): Record<string, Buffer> => Object.fromEntries(
      lsRecursive(installedDir).map((relative) => [relative, fs.readFileSync(path.join(installedDir, relative))]),
    );
    const previousFiles = snapshot();
    expect(Object.keys(previousFiles)).toEqual(['_pack-version.json', 'kick/prior.wav', 'snare/prior.wav']);

    const replacement = await buildZip(packId, DRUM_PACK.expectedVersion, [
      { archivePath: 'kick/replacement.wav', content: 'REPLACEMENT-KICK' },
    ]);
    const replacementConfig = patchPackConfig(packId, replacement);
    mockFetch(replacement);
    const realRename = fs.promises.rename;
    const rename = jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, target) => {
      if (source === stagingDir && target === installedDir) {
        throw Object.assign(new Error('fixture final rename failed'), { code: 'EACCES' });
      }
      return realRename(source, target);
    });
    try {
      await expect(PackDownloadService.startDownload(packId, null)).resolves.toEqual({
        success: false, error: 'fixture final rename failed',
      });
      expect(rename).toHaveBeenCalledWith(stagingDir, installedDir);
      expect(snapshot()).toEqual(previousFiles);
      expect(PackDownloadService.getStatus(packId).status).toBe('error');
    } finally {
      rename.mockRestore();
      replacementConfig.restore();
    }
  });

  const packId = 'sas-drum-pack';
  const installPaths = (): { installed: string; previous: string; staging: string } => {
    const root = path.join(tmpUserData, 'sample-packs');
    return {
      installed: path.join(root, 'drums'),
      previous: path.join(root, '.drums-install-previous'),
      staging: path.join(root, '.drums-staging'),
    };
  };

  function seedInstall(directory: string, version: string, contents: string): void {
    fs.mkdirSync(path.join(directory, 'kick'), { recursive: true });
    fs.writeFileSync(path.join(directory, '_pack-version.json'), JSON.stringify({ packId, version }));
    fs.writeFileSync(path.join(directory, 'kick', 'sample.wav'), contents);
  }

  it.each(['status', 'installed version', 'sample root'] as const)(
    'recovers the interrupted old install before the first %s read',
    async (reader) => {
      const { installed, previous, staging } = installPaths();
      seedInstall(previous, '0', 'previous WAV');
      seedInstall(staging, DRUM_PACK.expectedVersion, 'uncommitted WAV');
      seedInstall(installed + '-backup', 'user-disabled', 'manual backup WAV');
      switch (reader) {
        case 'status':
          PackDownloadService.getStatus(packId);
          break;
        case 'installed version':
          expect(await PackDownloadService.getInstalledVersion(packId)).toBe('0');
          break;
        case 'sample root':
          expect(PackDownloadService.getSampleRoot(packId)).toBe(installed);
          break;
      }
      expect(fs.readFileSync(path.join(installed, 'kick', 'sample.wav'), 'utf-8')).toBe('previous WAV');
      expect(fs.existsSync(previous)).toBe(false);
      expect(fs.readFileSync(path.join(staging, 'kick', 'sample.wav'), 'utf-8')).toBe('uncommitted WAV');
      expect(fs.readFileSync(path.join(installed + '-backup', 'kick', 'sample.wav'), 'utf-8')).toBe('manual backup WAV');
    },
  );

  it('keeps a committed install after restart and does not restore its old copy after disable', async () => {
    const { installed, previous } = installPaths();
    seedInstall(installed, DRUM_PACK.expectedVersion, 'committed WAV');
    seedInstall(previous, '0', 'previous WAV');
    expect(await PackDownloadService.getInstalledVersion(packId)).toBe(DRUM_PACK.expectedVersion);
    expect(fs.readFileSync(path.join(installed, 'kick', 'sample.wav'), 'utf-8')).toBe('committed WAV');

    expect(await PackDownloadService.disableStockPack(packId)).toEqual({
      success: true, movedTo: installed + '-backup',
    });
    expect(await PackDownloadService.getInstalledVersion(packId)).toBeNull();
    expect(fs.readFileSync(path.join(installed + '-backup', 'kick', 'sample.wav'), 'utf-8')).toBe('committed WAV');
  });

  it('brings a pack that was set aside back, the newest one, and never over an installed one', async () => {
    const { installed } = installPaths();
    expect(await PackDownloadService.enableStockPack(packId)).toEqual({ success: true, nothingToRestore: true });
    for (const wav of ['first', 'second']) {
      seedInstall(installed, DRUM_PACK.expectedVersion, wav);
      await PackDownloadService.disableStockPack(packId);
    }
    seedInstall(installed, DRUM_PACK.expectedVersion, 'downloaded again');
    expect(await PackDownloadService.enableStockPack(packId)).toMatchObject({ success: false });
    expect(await PackDownloadService.canEnableStockPack(packId)).toBe(false);
    const sound = () => fs.readFileSync(path.join(installed, 'kick', 'sample.wav'), 'utf-8');
    expect(sound()).toBe('downloaded again');
    fs.rmSync(installed, { recursive: true });
    expect(await PackDownloadService.canEnableStockPack(packId)).toBe(true);
    expect(await PackDownloadService.enableStockPack(packId)).toEqual({ success: true, restoredFrom: `${installed}-backup-2` });
    expect(sound()).toBe('second');
    expect(await PackDownloadService.isCurrent(packId)).toBe(true);
    expect(fs.existsSync(`${installed}-backup`)).toBe(true);
  });

  it('preserves the last copy when both promotion and restore fail, then restores before retrying', async () => {
    const { installed, previous, staging } = installPaths();
    seedInstall(installed, '0', 'previous WAV');
    const zip = await buildZip(packId, DRUM_PACK.expectedVersion, [
      { archivePath: 'kick/new.wav', content: 'replacement WAV' },
    ]);
    const patch = patchPackConfig(packId, zip);
    mockFetch(zip);
    const realRename = fs.promises.rename;
    const rename = jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, target) => {
      if (target === installed && (source === staging || source === previous)) {
        throw new Error(source === staging ? 'promotion refused' : 'restore refused');
      }
      return realRename(source, target);
    });
    const fileSystem = jest.requireActual<typeof fs>('fs');
    const renameSync = jest.spyOn(fileSystem, 'renameSync').mockImplementation(() => {
      throw new Error('read recovery refused');
    });
    try {
      const failed = await PackDownloadService.startDownload(packId, null);
      expect(failed).toMatchObject({ success: false, error: expect.stringContaining(previous) });
      expect(PackDownloadService.getStatus(packId)).toMatchObject({
        status: 'error', error: expect.stringContaining('read recovery refused'),
      });
      const savedWav = path.join(previous, 'kick', 'sample.wav');
      expect(fs.readFileSync(savedWav, 'utf-8')).toBe('previous WAV');
      const beforeRetry = mockFetch(zip);
      expect(await PackDownloadService.startDownload(packId, null)).toMatchObject({
        success: false, error: 'restore refused',
      });
      expect(beforeRetry).not.toHaveBeenCalled();
      expect(fs.readFileSync(savedWav, 'utf-8')).toBe('previous WAV');

      rename.mockRestore();
      // Fetch immediately after recovery, before the new attempt has swapped anything.
      const fetchAfterRecovery = mockFetch(zip);
      const response = fetchAfterRecovery.getMockImplementation()!;
      fetchAfterRecovery.mockImplementation((...args) => {
        expect(fs.readFileSync(path.join(installed, 'kick', 'sample.wav'), 'utf-8')).toBe('previous WAV');
        return response(...args);
      });
      expect(await PackDownloadService.startDownload(packId, null)).toEqual({ success: true });
      expect(fs.readFileSync(path.join(installed, 'kick', 'new.wav'), 'utf-8')).toBe('replacement WAV');
      expect(fs.existsSync(previous)).toBe(false);
    } finally {
      rename.mockRestore();
      renameSync.mockRestore();
      patch.restore();
    }
  });

  it('reports the old install while a promotion is held and refuses another operation on that pack', async () => {
    const { installed, previous, staging } = installPaths();
    seedInstall(installed, '0', 'previous WAV');
    const zip = await buildZip(packId, DRUM_PACK.expectedVersion, [
      { archivePath: 'kick/new.wav', content: 'replacement WAV' },
    ]);
    const patch = patchPackConfig(packId, zip);
    mockFetch(zip);
    let reachedRename!: () => void;
    let releaseRename!: () => void;
    const entered = new Promise<void>((resolve) => { reachedRename = resolve; });
    const released = new Promise<void>((resolve) => { releaseRename = resolve; });
    const realRename = fs.promises.rename;
    const rename = jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, target) => {
      if (source === staging && target === installed) {
        reachedRename();
        await released;
      }
      return realRename(source, target);
    });
    const attempt = PackDownloadService.startDownload(packId, null);
    try {
      await Promise.race([entered, attempt.then(() => { throw new Error('promotion never reached the rename'); })]);
      expect(PackDownloadService.getStatus(packId).status).toBe('installing');
      expect(await PackDownloadService.getInstalledVersion(packId)).toBe('0');
      expect(PackDownloadService.getSampleRoot(packId)).toBe(installed);
      expect(fs.existsSync(installed)).toBe(false);
      expect(fs.existsSync(previous)).toBe(true);
      expect(await PackDownloadService.startDownload(packId, null)).toMatchObject({ success: false });
      expect(await PackDownloadService.disableStockPack(packId)).toMatchObject({ success: false });
      releaseRename();
      expect(await attempt).toEqual({ success: true });
      expect(await PackDownloadService.getInstalledVersion(packId)).toBe(DRUM_PACK.expectedVersion);
      expect(fs.existsSync(previous)).toBe(false);
    } finally {
      releaseRename();
      await attempt;
      rename.mockRestore();
      patch.restore();
    }
  });

  it('replaces a stale install and removes all old files', async () => {
    // Seed: pretend v0 is installed with two files that DON'T appear in v1
    const oldDir = path.join(tmpUserData, 'sample-packs', 'drums');
    fs.mkdirSync(path.join(oldDir, 'old-only'), { recursive: true });
    fs.writeFileSync(path.join(oldDir, 'old-only', 'stale.wav'), 'STALE');
    fs.writeFileSync(
      path.join(oldDir, '_pack-version.json'),
      JSON.stringify({ packId: 'sas-drum-pack', version: '0' }),
    );

    expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(false);
    expect(readMarkerVersion('drums')).toBe('0');

    // Build a fresh v1 with different content
    const zip = await buildZip('sas-drum-pack', DRUM_PACK.expectedVersion, [
      { archivePath: 'kick/new.wav', content: 'NEW' },
    ]);
    const patch = patchPackConfig('sas-drum-pack', zip);
    mockFetch(zip);

    const result = await PackDownloadService.startDownload('sas-drum-pack', null);
    expect(result.success).toBe(true);

    // Old file MUST be gone (atomic swap, not merge)
    expect(fs.existsSync(path.join(oldDir, 'old-only', 'stale.wav'))).toBe(false);
    expect(fs.existsSync(path.join(oldDir, 'old-only'))).toBe(false);

    // New file present
    expect(fs.existsSync(path.join(oldDir, 'kick', 'new.wav'))).toBe(true);
    expect(readMarkerVersion('drums')).toBe(DRUM_PACK.expectedVersion);

    patch.restore();
  });
});

// ──────────────────────────────────────────────────────────────────────────
//  Scenario 3: user deleted samples folder by hand
// ──────────────────────────────────────────────────────────────────────────

describe('PackDownloadService — user-deletion recovery', () => {
  it('treats a removed install dir as "not installed" and re-downloads cleanly', async () => {
    // Round 1: install
    const zip1 = await buildZip('sas-drum-pack', DRUM_PACK.expectedVersion, [
      { archivePath: 'kick/k.wav', content: 'K1' },
    ]);
    const patch = patchPackConfig('sas-drum-pack', zip1);
    mockFetch(zip1);
    await PackDownloadService.startDownload('sas-drum-pack', null);
    expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(true);

    // User nukes the install dir directly
    fs.rmSync(path.join(tmpUserData, 'sample-packs', 'drums'), { recursive: true, force: true });
    expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(false);
    expect(readMarkerVersion('drums')).toBeNull();

    // Round 2: re-download succeeds
    mockFetch(zip1);
    const result = await PackDownloadService.startDownload('sas-drum-pack', null);
    expect(result.success).toBe(true);
    expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(true);
    expect(
      fs.readFileSync(path.join(tmpUserData, 'sample-packs', 'drums', 'kick', 'k.wav'), 'utf-8'),
    ).toBe('K1');

    patch.restore();
  });
});

// ──────────────────────────────────────────────────────────────────────────
//  Scenario 4: failure / recovery paths
// ──────────────────────────────────────────────────────────────────────────

describe('PackDownloadService — failure paths leave a clean filesystem', () => {
  it('HTTP 404 → error result, no install, no staging dir', async () => {
    mockFetch(null, { status: 404 });

    const result = await PackDownloadService.startDownload('sas-drum-pack', null);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/404/);
    expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(false);
    expect(fs.existsSync(path.join(tmpUserData, 'sample-packs', '.drums-staging'))).toBe(false);
  });

  it('size mismatch → rejects without installing', async () => {
    const zip = await buildZip('sas-drum-pack', DRUM_PACK.expectedVersion, [
      { archivePath: 'kick/k.wav', content: 'K' },
    ]);
    const patch = patchPackConfig('sas-drum-pack', zip);
    // Lie about the size: claim it should be 999999 bytes
    (DRUM_PACK as { sizeBytes: number }).sizeBytes = 999999;
    mockFetch(zip);

    const result = await PackDownloadService.startDownload('sas-drum-pack', null);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/size/i);
    expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(false);

    patch.restore();
  });

  it('sha256 mismatch → rejects without installing', async () => {
    const zip = await buildZip('sas-drum-pack', DRUM_PACK.expectedVersion, [
      { archivePath: 'kick/k.wav', content: 'K' },
    ]);
    // Set wrong sha256 in config
    (DRUM_PACK as { sizeBytes: number }).sizeBytes = zip.length;
    (DRUM_PACK as { sha256: string | undefined }).sha256 = 'deadbeef'.repeat(8);
    mockFetch(zip);

    const result = await PackDownloadService.startDownload('sas-drum-pack', null);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/sha256/i);
    expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(false);

    // restore
    (DRUM_PACK as { sizeBytes: number }).sizeBytes = 0;
    (DRUM_PACK as { sha256: string | undefined }).sha256 = undefined;
  });

  it('malformed zip → extraction fails, old install (if any) survives', async () => {
    // Seed an old v0 install
    const drumsDir = path.join(tmpUserData, 'sample-packs', 'drums');
    fs.mkdirSync(drumsDir, { recursive: true });
    fs.writeFileSync(
      path.join(drumsDir, '_pack-version.json'),
      JSON.stringify({ packId: 'sas-drum-pack', version: '0' }),
    );
    fs.writeFileSync(path.join(drumsDir, 'old.txt'), 'OLD');

    const garbage = Buffer.from('not-a-zip-at-all-just-random-bytes');
    (DRUM_PACK as { sizeBytes: number }).sizeBytes = garbage.length;
    (DRUM_PACK as { sha256: string | undefined }).sha256 = undefined;
    mockFetch(garbage);

    const result = await PackDownloadService.startDownload('sas-drum-pack', null);
    expect(result.success).toBe(false);

    // Old install is intact
    expect(readMarkerVersion('drums')).toBe('0');
    expect(fs.existsSync(path.join(drumsDir, 'old.txt'))).toBe(true);
    // Staging cleaned up
    expect(fs.existsSync(path.join(tmpUserData, 'sample-packs', '.drums-staging'))).toBe(false);

    (DRUM_PACK as { sizeBytes: number }).sizeBytes = 0;
  });

  it('zip extracts but is missing _pack-version.json → rejected', async () => {
    const zip = await buildZip(
      'sas-drum-pack',
      '1',
      [{ archivePath: 'kick/k.wav', content: 'K' }],
      { markerOverride: null }, // skip marker entirely
    );
    const patch = patchPackConfig('sas-drum-pack', zip);
    mockFetch(zip);

    const result = await PackDownloadService.startDownload('sas-drum-pack', null);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/malformed|_pack-version|version/i);
    expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(false);

    patch.restore();
  });

  it('marker says wrong packId → rejected', async () => {
    const zip = await buildZip(
      'sas-drum-pack',
      '1',
      [{ archivePath: 'kick/k.wav', content: 'K' }],
      { markerOverride: { packId: 'sas-instrument-pack', version: '1' } },
    );
    const patch = patchPackConfig('sas-drum-pack', zip);
    mockFetch(zip);

    const result = await PackDownloadService.startDownload('sas-drum-pack', null);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/identifies as|expected/i);

    patch.restore();
  });

  it('marker says wrong version → rejected', async () => {
    const zip = await buildZip(
      'sas-drum-pack',
      '1',
      [{ archivePath: 'kick/k.wav', content: 'K' }],
      { markerOverride: { packId: 'sas-drum-pack', version: '99' } },
    );
    const patch = patchPackConfig('sas-drum-pack', zip);
    mockFetch(zip);

    const result = await PackDownloadService.startDownload('sas-drum-pack', null);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/version/i);

    patch.restore();
  });

  it('orphaned staging dir from a previous crash is cleaned at the start', async () => {
    // Simulate a crashed previous run that left a staging dir with garbage
    const staging = path.join(tmpUserData, 'sample-packs', '.drums-staging');
    fs.mkdirSync(path.join(staging, 'garbage-from-prev-run'), { recursive: true });
    fs.writeFileSync(path.join(staging, 'garbage-from-prev-run', 'leftover.txt'), 'X');

    const zip = await buildZip('sas-drum-pack', DRUM_PACK.expectedVersion, [
      { archivePath: 'kick/k.wav', content: 'K' },
    ]);
    const patch = patchPackConfig('sas-drum-pack', zip);
    mockFetch(zip);

    const result = await PackDownloadService.startDownload('sas-drum-pack', null);
    expect(result.success).toBe(true);

    // Leftover from the crash is gone, staging is empty after atomic swap
    expect(fs.existsSync(staging)).toBe(false);
    expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(true);

    // The new install does NOT contain the leftover garbage
    const installed = lsRecursive(path.join(tmpUserData, 'sample-packs', 'drums'));
    expect(installed.find((p) => p.includes('leftover'))).toBeUndefined();

    patch.restore();
  });
});

// ──────────────────────────────────────────────────────────────────────────
//  Scenario 5: concurrency
// ──────────────────────────────────────────────────────────────────────────

describe('PackDownloadService — concurrency', () => {
  it('rejects a second startDownload for the same pack while the first is in flight', async () => {
    const zip = await buildZip('sas-drum-pack', DRUM_PACK.expectedVersion, [
      { archivePath: 'kick/k.wav', content: 'K' },
    ]);
    const patch = patchPackConfig('sas-drum-pack', zip);

    // Slow the fetch so the first call doesn't complete before the second
    // call is issued. We resolve the response after a microtask delay so
    // there's a window where both calls overlap.
    let resolveBody: (() => void) | null = null;
    const bodyGate = new Promise<void>((r) => { resolveBody = r; });
    global.fetch = jest.fn(async (_url: string): Promise<Response> => {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          await bodyGate;
          controller.enqueue(new Uint8Array(zip));
          controller.close();
        },
      });
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-length': String(zip.length) }),
        body: stream,
      } as unknown as Response;
    }) as unknown as typeof global.fetch;

    const first = PackDownloadService.startDownload('sas-drum-pack', null);

    // Yield one microtask so the first call enters the lock + sets state
    await new Promise((r) => setImmediate(r));

    const second = await PackDownloadService.startDownload('sas-drum-pack', null);
    expect(second.success).toBe(false);
    expect(second.error).toMatch(/in progress/i);

    // Let the first call finish
    resolveBody!();
    const firstResult = await first;
    expect(firstResult.success).toBe(true);

    patch.restore();
  });

  it('allows concurrent downloads of DIFFERENT packs in parallel', async () => {
    // Build each zip at the version the build currently expects, so this
    // test keeps tracking pack-version bumps (e.g. instruments v1 → v2)
    // instead of hard-coding a version the marker check will later reject.
    const drumZip = await buildZip('sas-drum-pack', DRUM_PACK.expectedVersion, [
      { archivePath: 'kick/k.wav', content: 'K' },
    ]);
    const instZip = await buildZip('sas-instrument-pack', INSTRUMENT_PACK.expectedVersion, [
      { archivePath: 'plucks/p1/manifest.json', content: '{}' },
    ]);
    const patchD = patchPackConfig('sas-drum-pack', drumZip);
    const patchI = patchPackConfig('sas-instrument-pack', instZip);

    global.fetch = jest.fn(async (url: string): Promise<Response> => {
      const body = url.includes('drum') ? drumZip : instZip;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(body));
          controller.close();
        },
      });
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-length': String(body.length) }),
        body: stream,
      } as unknown as Response;
    }) as unknown as typeof global.fetch;

    const [drumResult, instResult] = await Promise.all([
      PackDownloadService.startDownload('sas-drum-pack', null),
      PackDownloadService.startDownload('sas-instrument-pack', null),
    ]);

    expect(drumResult.success).toBe(true);
    expect(instResult.success).toBe(true);
    expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(true);
    expect(await PackDownloadService.isCurrent('sas-instrument-pack')).toBe(true);

    patchD.restore();
    patchI.restore();
  });
});

// ──────────────────────────────────────────────────────────────────────────
//  Scenario 6: security / hardening
// ──────────────────────────────────────────────────────────────────────────

describe('PackDownloadService — security', () => {
  /**
   * Hand-roll a minimal zip containing exactly one STORED-mode entry with
   * the provided literal fileName. We can't use `archiver` here because it
   * normalizes leading `..` out of entry names — exactly the case we want
   * to test the extract-time guard against.
   *
   * Format reference: PKWARE APPNOTE.TXT — Local File Header (LFH), Central
   * Directory Header (CDH), End of Central Directory (EOCD).
   */
  function buildRawZipWithEntryName(entryName: string, content: Buffer): Buffer {
    const zlib = require('zlib') as { crc32: (data: Buffer) => number };
    const nameBuf = Buffer.from(entryName, 'utf-8');
    const crc = zlib.crc32(content);

    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);     // signature
    lfh.writeUInt16LE(20, 4);             // version needed
    lfh.writeUInt16LE(0, 6);              // flags
    lfh.writeUInt16LE(0, 8);              // method (0 = STORED)
    lfh.writeUInt16LE(0, 10);             // last mod time
    lfh.writeUInt16LE(0x21, 12);          // last mod date (1980-01-01)
    lfh.writeUInt32LE(crc, 14);           // crc-32
    lfh.writeUInt32LE(content.length, 18); // compressed size
    lfh.writeUInt32LE(content.length, 22); // uncompressed size
    lfh.writeUInt16LE(nameBuf.length, 26); // filename length
    lfh.writeUInt16LE(0, 28);              // extra field length
    nameBuf.copy(lfh, 30);

    const lfhAndData = Buffer.concat([lfh, content]);

    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);     // signature
    cdh.writeUInt16LE(20, 4);             // version made by
    cdh.writeUInt16LE(20, 6);             // version needed
    cdh.writeUInt16LE(0, 8);              // flags
    cdh.writeUInt16LE(0, 10);             // method
    cdh.writeUInt16LE(0, 12);             // last mod time
    cdh.writeUInt16LE(0x21, 14);          // last mod date
    cdh.writeUInt32LE(crc, 16);           // crc-32
    cdh.writeUInt32LE(content.length, 20); // compressed size
    cdh.writeUInt32LE(content.length, 24); // uncompressed size
    cdh.writeUInt16LE(nameBuf.length, 28); // filename length
    cdh.writeUInt16LE(0, 30);              // extra field length
    cdh.writeUInt16LE(0, 32);              // file comment length
    cdh.writeUInt16LE(0, 34);              // disk number start
    cdh.writeUInt16LE(0, 36);              // internal file attrs
    cdh.writeUInt32LE(0, 38);              // external file attrs
    cdh.writeUInt32LE(0, 42);              // offset of local header
    nameBuf.copy(cdh, 46);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);    // signature
    eocd.writeUInt16LE(0, 4);             // disk number
    eocd.writeUInt16LE(0, 6);             // disk where CD starts
    eocd.writeUInt16LE(1, 8);             // CDH entries on this disk
    eocd.writeUInt16LE(1, 10);            // total CDH entries
    eocd.writeUInt32LE(cdh.length, 12);   // size of CD
    eocd.writeUInt32LE(lfhAndData.length, 16); // CD offset
    eocd.writeUInt16LE(0, 20);            // ZIP comment length

    return Buffer.concat([lfhAndData, cdh, eocd]);
  }

  it('rejects a zip entry that tries to escape the target dir via "../"', async () => {
    // Hand-roll a zip with a literal "../../../escape.txt" entry name —
    // archiver normalizes leading ../ out, so we can't use it here.
    const maliciousZip = buildRawZipWithEntryName('../../../escape.txt', Buffer.from('OWNED'));
    (DRUM_PACK as { sizeBytes: number }).sizeBytes = maliciousZip.length;
    (DRUM_PACK as { sha256: string | undefined }).sha256 = undefined;
    mockFetch(maliciousZip);

    const result = await PackDownloadService.startDownload('sas-drum-pack', null);
    expect(result.success).toBe(false);
    // Either our explicit guard ("outside target") OR yauzl's built-in
    // ("invalid relative path") is acceptable — defense-in-depth either way.
    expect(result.error).toMatch(/outside target|invalid relative path/i);

    // Nothing escaped — escape.txt is nowhere on the filesystem
    expect(fs.existsSync(path.join(tmpUserData, 'escape.txt'))).toBe(false);
    expect(fs.existsSync(path.join(tmpUserData, 'sample-packs', 'escape.txt'))).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(tmpUserData), 'escape.txt'))).toBe(false);
    expect(await PackDownloadService.isCurrent('sas-drum-pack')).toBe(false);

    (DRUM_PACK as { sizeBytes: number }).sizeBytes = 0;
  });
});

// ──────────────────────────────────────────────────────────────────────────
//  Scenario 7: unknown pack
// ──────────────────────────────────────────────────────────────────────────

describe('PackDownloadService — unknown packId', () => {
  it('returns an error without hitting the network', async () => {
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof global.fetch;

    const result = await PackDownloadService.startDownload('sas-bogus-pack', null);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/unknown/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ──────────────────────────────────────────────────────────────────────────
//  Scenario 8: REGRESSION — a pack install must NEVER delete user clips
// ──────────────────────────────────────────────────────────────────────────
//
// The original data-loss bug: packs installed into samples/<category>/ and the
// install did `rm -rf samples/<category>` before swapping in the pack, wiping
// any user-generated clips stored there. Packs now install to the separate
// sample-packs/ root, so a user clip under samples/ must survive a pack install.
// This test must stay green forever.

describe('PackDownloadService — user clips survive a pack install (regression)', () => {
  it('leaves user-generated clips under samples/<category>/ untouched on install', async () => {
    // Seed a user clip in the LEGACY shared location that the old install wiped.
    const userDrumsDir = path.join(tmpUserData, 'samples', 'drums');
    fs.mkdirSync(userDrumsDir, { recursive: true });
    const userClip = path.join(userDrumsDir, 'my-loop-uuid.wav');
    fs.writeFileSync(userClip, 'USER-GENERATED-LOOP');

    const zip = await buildZip('sas-drum-pack', DRUM_PACK.expectedVersion, [
      { archivePath: 'kick/kick-01.wav', content: Buffer.from('PACK-KICK') },
    ]);
    const patch = patchPackConfig('sas-drum-pack', zip);
    mockFetch(zip);

    const result = await PackDownloadService.startDownload('sas-drum-pack', null);
    expect(result.success).toBe(true);

    // The user's clip is STILL THERE and unchanged.
    expect(fs.existsSync(userClip)).toBe(true);
    expect(fs.readFileSync(userClip, 'utf-8')).toBe('USER-GENERATED-LOOP');

    // Pack landed in the SEPARATE root, not in the user dir.
    expect(
      fs.existsSync(path.join(tmpUserData, 'sample-packs', 'drums', 'kick', 'kick-01.wav'))
    ).toBe(true);
    expect(fs.existsSync(path.join(userDrumsDir, 'kick'))).toBe(false);

    patch.restore();
  });
});

// ──────────────────────────────────────────────────────────────────────────
//  importToLibrary packs (loops) — extract → import into library → discard
// ──────────────────────────────────────────────────────────────────────────

describe('PackDownloadService.startDownload — the loop library pack (#608 PR 2: a folder pack with its index)', () => {
  beforeEach(() => {
    mockImportFromDirectory.mockClear();
    mockStartKeyPass.mockClear();
  });

  function requiredIndexedPaths(): string[] {
    const root = path.join(tmpUserData, 'sample-packs', 'loops');
    const index = readLibraryIndex(root);
    if (!index?.entries.length) throw new Error('Loop acceptance requires a nonempty generated index');
    for (const { relPath } of index.entries) {
      if (!fs.existsSync(path.join(root, relPath))) throw new Error(`Missing indexed sample: ${relPath}`);
    }
    return index.entries.map(({ relPath }) => relPath);
  }

  it('treats a current marker without index or samples as incomplete Loop evidence', async () => {
    const root = path.join(tmpUserData, 'sample-packs', 'loops');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, '_pack-version.json'), JSON.stringify({
      packId: LOOP_PACK.packId,
      version: LOOP_PACK.expectedVersion,
    }));

    expect(await pack_get_status.handler({ packId: LOOP_PACK.packId, family: 'versioned' })).toMatchObject({
      success: true,
      changes: { isCurrent: true, libraryIndex: null },
    });
    expect(requiredIndexedPaths).toThrow('Loop acceptance requires a nonempty generated index');
  });

  it('installs the folder with its library index built in staging (tempo from the folder, keys pending), then starts the key pass', async () => {
    // Two frames of synthetic mono PCM; no external sample is read.
    const wav = Buffer.from('UklGRigAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQQAAAAAABgB', 'base64');
    const zip = await buildZip(LOOP_PACK.packId, LOOP_PACK.expectedVersion, [
      { archivePath: '120/loop-a.wav', content: wav },
      { archivePath: '128/loop-b.wav', content: wav },
    ]);
    mockFetch(zip);
    if (LOOP_PACK.packId !== 'sas-loop-library') throw new Error('Expected the loop library fixture');
    const patch = patchPackConfig(LOOP_PACK.packId, zip);
    try {
      const result = await PackDownloadService.startDownload(LOOP_PACK.packId, null);
      expect(result.success).toBe(true);

      const root = path.join(tmpUserData, 'sample-packs', 'loops');
      expect(fs.existsSync(path.join(tmpUserData, 'sample-packs', '.loops-staging'))).toBe(false);
      const index = readLibraryIndex(root);
      expect(index).toMatchObject({ schema: 1, packId: LOOP_PACK.packId, packVersion: LOOP_PACK.expectedVersion });
      expect(index?.entries.map(({ relPath, bpm, keyAnalyzed }) => [relPath, bpm, keyAnalyzed]))
        .toEqual([['120/loop-a.wav', 120, false], ['128/loop-b.wav', 128, false]]);
      expect(requiredIndexedPaths()).toEqual(['120/loop-a.wav', '128/loop-b.wav']);
      expect(fs.readFileSync(path.join(root, '120', 'loop-a.wav'))).toEqual(wav);
      expect(await pack_get_status.handler({ packId: LOOP_PACK.packId, family: 'versioned' })).toMatchObject({
        success: true,
        changes: { isCurrent: true, libraryIndex: { total: 2, keysAnalysed: 0, running: false } },
      });
      expect(mockImportFromDirectory).not.toHaveBeenCalled();
      expect(mockStartKeyPass).toHaveBeenCalledWith(LOOP_PACK.packId);

      fs.unlinkSync(path.join(root, '120', 'loop-a.wav'));
      expect(requiredIndexedPaths).toThrow('Missing indexed sample: 120/loop-a.wav');
    } finally {
      patch.restore();
    }
  });
});
