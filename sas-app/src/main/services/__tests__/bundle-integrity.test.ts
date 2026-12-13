import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { verifyBundleChecksums, md5OfString, md5OfFile, TRUST_ANCHOR_PATH } from '../bundle-integrity';

/** Build a readMd5 fn from a fixed archivePath → md5|null map. */
function reader(map: Record<string, string | null>) {
  return async (archivePath: string): Promise<string | null> =>
    archivePath in map ? map[archivePath] : null;
}

describe('md5OfString', () => {
  it('matches the known md5 of "hello" and is deterministic', () => {
    expect(md5OfString('hello')).toBe('5d41402abc4b2a76b9719d911017c592');
    expect(md5OfString('abc')).toBe(md5OfString('abc'));
    expect(md5OfString('abc')).not.toBe(md5OfString('abd'));
  });
});

describe('md5OfFile', () => {
  it('hashes file bytes and agrees with md5OfString for the same content', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bi-test-'));
    const file = path.join(dir, 'x.txt');
    fs.writeFileSync(file, 'hello');
    try {
      expect(await md5OfFile(file)).toBe('5d41402abc4b2a76b9719d911017c592');
      expect(await md5OfFile(file)).toBe(md5OfString('hello'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects when the file does not exist', async () => {
    await expect(md5OfFile('/no/such/file-xyz.bin')).rejects.toBeDefined();
  });
});

describe('verifyBundleChecksums', () => {
  it('passes clean when every file matches', async () => {
    const checksums = { 'project-data.json': 'aaa', 'samples/x.wav': 'bbb' };
    const res = await verifyBundleChecksums(
      checksums,
      reader({ 'project-data.json': 'aaa', 'samples/x.wav': 'bbb' })
    );
    expect(res.fatalError).toBeNull();
    expect(res.warnings).toEqual([]);
  });

  it('no-ops on a pre-checksum bundle (undefined map)', async () => {
    const res = await verifyBundleChecksums(undefined, reader({}));
    expect(res.fatalError).toBeNull();
    expect(res.warnings).toEqual([]);
  });

  it('is FATAL when project-data.json is corrupt (mismatch)', async () => {
    const res = await verifyBundleChecksums(
      { 'project-data.json': 'expected', 'samples/x.wav': 'bbb' },
      reader({ 'project-data.json': 'TAMPERED', 'samples/x.wav': 'bbb' })
    );
    expect(res.fatalError).toMatch(/project-data\.json is corrupt or truncated/);
    expect(res.warnings).toEqual([]); // returns immediately on the anchor
  });

  it('is FATAL when project-data.json is missing', async () => {
    const res = await verifyBundleChecksums({ 'project-data.json': 'expected' }, reader({}));
    expect(res.fatalError).toMatch(/corrupt or truncated/);
  });

  it('WARNS (not fatal) when a bundled asset is corrupt', async () => {
    const res = await verifyBundleChecksums(
      { 'project-data.json': 'ok', 'samples/x.wav': 'expected' },
      reader({ 'project-data.json': 'ok', 'samples/x.wav': 'CORRUPT' })
    );
    expect(res.fatalError).toBeNull();
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toMatch(/samples\/x\.wav.*corrupt/);
    expect(res.skippedAssetPaths).toEqual(['samples/x.wav']);
  });

  it('WARNS (not fatal) when a bundled asset is missing', async () => {
    const res = await verifyBundleChecksums(
      { 'project-data.json': 'ok', 'audio-tracks/raw/a.wav': 'expected' },
      reader({ 'project-data.json': 'ok' })
    );
    expect(res.fatalError).toBeNull();
    expect(res.warnings[0]).toMatch(/audio-tracks\/raw\/a\.wav.*missing from the archive/);
    expect(res.skippedAssetPaths).toEqual(['audio-tracks/raw/a.wav']);
  });

  it('exposes project-data.json as the trust anchor', () => {
    expect(TRUST_ANCHOR_PATH).toBe('project-data.json');
  });
});
