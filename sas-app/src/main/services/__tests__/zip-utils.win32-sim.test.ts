/**
 * @jest-environment node
 *
 * Cross-platform regression tests for zip extraction naming.
 *
 * A .sasproj exported on macOS may contain entry names that are legal on
 * APFS but illegal on NTFS (`3:04 mix.wav`, `what?.wav`, `aux.wav`). The
 * single bad entry used to fail the ENTIRE import on Windows (createWriteStream
 * EINVAL). zipEntryDiskRelPath maps entry names to what actually lands on
 * disk; import/verify resolve manifest archivePaths through the same mapping.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import archiver from 'archiver';

import { extractZip, zipEntryDiskRelPath } from '../zip-utils';

describe('zipEntryDiskRelPath', () => {
  it('is the identity on POSIX platforms (bar traversal segments)', () => {
    expect(zipEntryDiskRelPath('samples/3:04 mix.wav', 'darwin')).toBe('samples/3:04 mix.wav');
    expect(zipEntryDiskRelPath('a/b/c.wav', 'linux')).toBe('a/b/c.wav');
  });

  it('strips zip-slip traversal segments on every platform', () => {
    expect(zipEntryDiskRelPath('../../etc/passwd', 'darwin')).toBe('etc/passwd');
    expect(zipEntryDiskRelPath('../../x', 'win32')).toBe('x');
    expect(zipEntryDiskRelPath('a/./b', 'darwin')).toBe('a/b');
  });

  it('replaces NTFS-illegal characters per segment on win32', () => {
    expect(zipEntryDiskRelPath('samples/3:04 mix.wav', 'win32')).toBe('samples/3_04 mix.wav');
    expect(zipEntryDiskRelPath('samples/what?.wav', 'win32')).toBe('samples/what_.wav');
    expect(zipEntryDiskRelPath('a<b>|c*.wav', 'win32')).toBe('a_b__c_.wav');
    // Legal names pass through untouched — the archive layout is stable.
    expect(zipEntryDiskRelPath('audio-tracks/t1/raw.wav', 'win32')).toBe('audio-tracks/t1/raw.wav');
    expect(zipEntryDiskRelPath('manifest.json', 'win32')).toBe('manifest.json');
  });

  it('guards reserved device names and trailing dots/spaces on win32', () => {
    expect(zipEntryDiskRelPath('samples/aux.wav', 'win32')).toBe('samples/_aux.wav');
    expect(zipEntryDiskRelPath('CON', 'win32')).toBe('_CON');
    expect(zipEntryDiskRelPath('samples/kick. ', 'win32')).toBe('samples/kick');
    expect(zipEntryDiskRelPath('com1.txt/inner.wav', 'win32')).toBe('_com1.txt/inner.wav');
  });

  it('is deterministic so import lookups match extraction', () => {
    const name = 'samples/3:04 mix?.wav';
    expect(zipEntryDiskRelPath(name, 'win32')).toBe(zipEntryDiskRelPath(name, 'win32'));
  });
});

describe('extractZip with host-illegal entry names', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-utils-test-'));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  function buildZip(entries: Record<string, string>): Promise<string> {
    const zipPath = path.join(tmp, 'bundle.zip');
    return new Promise<string>((resolve, reject) => {
      const out = fs.createWriteStream(zipPath);
      const archive = archiver('zip');
      out.on('close', () => resolve(zipPath));
      archive.on('error', reject);
      archive.pipe(out);
      for (const [name, content] of Object.entries(entries)) {
        archive.append(Buffer.from(content, 'utf8'), { name });
      }
      void archive.finalize();
    });
  }

  it('extracts a mac-authored bundle containing NTFS-illegal names on this host', async () => {
    // Entry names are strings inside the archive — buildable from any OS.
    const zipPath = await buildZip({
      'manifest.json': '{"ok":true}',
      'samples/3:04 mix.wav': 'RIFFdata',
      'samples/aux.wav': 'RIFFdata2',
    });
    const dest = path.join(tmp, 'out');
    await extractZip(zipPath, dest);

    for (const entry of ['manifest.json', 'samples/3:04 mix.wav', 'samples/aux.wav']) {
      const onDisk = path.join(dest, zipEntryDiskRelPath(entry));
      expect(fs.existsSync(onDisk)).toBe(true);
    }
    expect(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8')).toBe('{"ok":true}');
  });
});
