/**
 * @jest-environment node
 *
 * Integration test for the compact→complete upgrade story:
 *
 *   1. Install the COMPACT ('small') variant — real zip, real extract, marker
 *      records variant: 'small'.
 *   2. Upgrade by installing the COMPLETE ('large') variant — the atomic
 *      whole-pack swap must leave EXACTLY the large pack's tree on disk:
 *      no duplicates, no compact leftovers, marker now reads 'large'.
 *   3. Guards: requesting a variant whose zip identifies as another variant
 *      fails; requesting an unpublished variant fails without any download.
 *
 * Follows the pack-download-service.integration.test.ts harness (archiver
 * zips + mocked fetch + per-test userData).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import archiver from 'archiver';

let tmpUserData: string;

jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: () => tmpUserData,
  getSamplePacksDir: () => path.join(tmpUserData, 'sample-packs'),
  getUserDataSubpath: (...parts: string[]) => path.join(tmpUserData, ...parts),
  expandUserDataPath: (p: string) => p,
  APP_NAME: 'signals-and-sorcery-test',
}));

jest.mock('electron', () => ({
  BrowserWindow: class {
    isDestroyed(): boolean {
      return false;
    }
    webContents = { send: jest.fn() };
  },
}));

import { PackDownloadService } from '../pack-download-service';
import { INSTRUMENT_PACK } from '../../../shared/constants/sample-packs';

interface ZipFile {
  archivePath: string;
  content: string;
}

async function buildZip(marker: object, payload: ZipFile[]): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const archive = archiver('zip', { zlib: { level: 6 } });
    const chunks: Buffer[] = [];
    archive.on('data', (chunk: Buffer) => chunks.push(chunk));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    archive.append(JSON.stringify(marker, null, 2), { name: '_pack-version.json' });
    for (const f of payload) archive.append(f.content, { name: f.archivePath });
    archive.finalize();
  });
}

/** Serve different bodies per URL so small + large flows coexist in one test. */
function mockFetchByUrl(bodies: Record<string, Buffer>): jest.Mock<(url: string) => Promise<Response>> {
  const mock = jest.fn(async (url: string): Promise<Response> => {
    const body = bodies[url];
    if (!body) throw new Error(`mockFetch: unexpected URL ${url}`);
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
  });
  global.fetch = mock as unknown as typeof global.fetch;
  return mock;
}

const SMALL_URL = 'https://example.test/inst-small.zip';
const LARGE_URL = 'https://example.test/inst-large.zip';

const SMALL_PAYLOAD: ZipFile[] = [
  { archivePath: 'keys/keys-001/manifest.json', content: '{"id":"keys-001"}' },
  { archivePath: 'keys/keys-001/zones/060.wav', content: 'wav-keys-001' },
  { archivePath: 'pads/pads-001/manifest.json', content: '{"id":"pads-001"}' },
  { archivePath: 'pads/pads-001/zones/060.wav', content: 'wav-pads-001' },
];

// Strict superset of SMALL_PAYLOAD — mirrors the real subset relationship.
const LARGE_PAYLOAD: ZipFile[] = [
  ...SMALL_PAYLOAD,
  { archivePath: 'keys/keys-002/manifest.json', content: '{"id":"keys-002"}' },
  { archivePath: 'keys/keys-002/zones/060.wav', content: 'wav-keys-002' },
  { archivePath: 'pads/pads-002/manifest.json', content: '{"id":"pads-002"}' },
  { archivePath: 'pads/pads-002/zones/060.wav', content: 'wav-pads-002' },
];

function lsRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...lsRecursive(p));
    else out.push(p);
  }
  return out.sort();
}

interface MutableVariantFields {
  downloadUrl: string;
  sizeBytes: number;
  sha256: string | undefined;
  installedSizeBytes: number | undefined;
  variants: unknown;
}

const cfg = INSTRUMENT_PACK as unknown as MutableVariantFields;
let saved: MutableVariantFields;

describe('PackDownloadService — compact→complete upgrade (integration)', () => {
  let smallZip: Buffer;
  let largeZip: Buffer;

  beforeEach(async () => {
    tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-upgrade-test-'));
    saved = {
      downloadUrl: cfg.downloadUrl,
      sizeBytes: cfg.sizeBytes,
      sha256: cfg.sha256,
      installedSizeBytes: cfg.installedSizeBytes,
      variants: cfg.variants,
    };

    smallZip = await buildZip(
      {
        packId: 'sas-instrument-pack',
        version: INSTRUMENT_PACK.expectedVersion,
        schemaVersion: 1,
        variant: 'small',
        sizeBytesUncompressed: 123,
        fileCount: SMALL_PAYLOAD.length,
      },
      SMALL_PAYLOAD,
    );
    // Real published large markers predate variants: no `variant` field.
    largeZip = await buildZip(
      {
        packId: 'sas-instrument-pack',
        version: INSTRUMENT_PACK.expectedVersion,
        schemaVersion: 1,
        sizeBytesUncompressed: 456,
        fileCount: LARGE_PAYLOAD.length,
      },
      LARGE_PAYLOAD,
    );

    cfg.downloadUrl = LARGE_URL;
    cfg.sizeBytes = largeZip.length;
    cfg.sha256 = crypto.createHash('sha256').update(largeZip).digest('hex');
    cfg.installedSizeBytes = largeZip.length;
    cfg.variants = {
      large: { downloadUrl: LARGE_URL, sizeBytes: largeZip.length },
      small: {
        downloadUrl: SMALL_URL,
        sizeBytes: smallZip.length,
        sha256: crypto.createHash('sha256').update(smallZip).digest('hex'),
        installedSizeBytes: smallZip.length,
      },
    };
  });

  afterEach(() => {
    Object.assign(cfg, saved);
    if (tmpUserData && fs.existsSync(tmpUserData)) {
      fs.rmSync(tmpUserData, { recursive: true, force: true });
    }
  });

  it('installs compact, then upgrades to complete with zero leftovers', async () => {
    mockFetchByUrl({ [SMALL_URL]: smallZip, [LARGE_URL]: largeZip });
    const packRoot = path.join(tmpUserData, 'sample-packs', 'instruments');

    // 1) compact install
    const smallResult = await PackDownloadService.startDownload('sas-instrument-pack', null, 'small');
    expect(smallResult).toEqual({ success: true });
    expect(await PackDownloadService.getInstalledVariant('sas-instrument-pack')).toBe('small');
    expect(await PackDownloadService.isCurrent('sas-instrument-pack')).toBe(true);
    const compactTree = lsRecursive(packRoot).map((p) => path.relative(packRoot, p));
    expect(compactTree).toEqual(
      ['_pack-version.json', ...SMALL_PAYLOAD.map((f) => f.archivePath.replace(/\//g, path.sep))].sort(),
    );

    // 2) upgrade = plain full-replace install of the large variant
    const upgradeResult = await PackDownloadService.startDownload('sas-instrument-pack', null, 'large');
    expect(upgradeResult).toEqual({ success: true });
    expect(await PackDownloadService.getInstalledVariant('sas-instrument-pack')).toBe('large');

    // The installed tree is EXACTLY the large pack — nothing duplicated,
    // nothing left over from the compact install, staging + zips gone.
    const upgradedTree = lsRecursive(packRoot).map((p) => path.relative(packRoot, p));
    expect(upgradedTree).toEqual(
      ['_pack-version.json', ...LARGE_PAYLOAD.map((f) => f.archivePath.replace(/\//g, path.sep))].sort(),
    );
    expect(fs.existsSync(path.join(tmpUserData, 'sample-packs', '.instruments-staging'))).toBe(false);
  });

  it('rejects a zip whose marker variant does not match the requested variant', async () => {
    // Serve the LARGE zip from the small URL — marker (no variant → large)
    // must fail a 'small' request.
    mockFetchByUrl({ [SMALL_URL]: largeZip });
    (cfg.variants as { small: { sizeBytes: number; sha256?: string } }).small.sizeBytes = largeZip.length;
    (cfg.variants as { small: { sizeBytes: number; sha256?: string } }).small.sha256 = crypto
      .createHash('sha256')
      .update(largeZip)
      .digest('hex');

    const result = await PackDownloadService.startDownload('sas-instrument-pack', null, 'small');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/'large' variant but 'small' was requested/);
    expect(await PackDownloadService.getInstalledVariant('sas-instrument-pack')).toBeNull();
  });

  it('fails fast on an unpublished variant without fetching anything', async () => {
    const fetchMock = mockFetchByUrl({});
    cfg.variants = undefined;

    const result = await PackDownloadService.startDownload('sas-instrument-pack', null, 'small');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/No published 'small'/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
