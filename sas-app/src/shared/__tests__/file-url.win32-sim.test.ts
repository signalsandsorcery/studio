/**
 * Windows-simulation tests for shared/file-url.ts.
 *
 * The win32 branches run here on every platform via the injectable
 * `platform` param; a parity block pins the host-platform branch against
 * node:url so the dependency-free implementation can't drift from Node's.
 */

import { fileURLToPath as nodeFileURLToPath, pathToFileURL as nodePathToFileURL } from 'url';
import { fileUrlToPath, isFileUrl, pathToFileUrl, tryFileUrlToPath } from '../file-url';

describe('isFileUrl', () => {
  it('accepts file:// URLs case-insensitively', () => {
    expect(isFileUrl('file:///tmp/x.wav')).toBe(true);
    expect(isFileUrl('FILE:///tmp/x.wav')).toBe(true);
    expect(isFileUrl('file://C:/x.wav')).toBe(true);
  });

  it('rejects plain paths and other schemes', () => {
    expect(isFileUrl('/tmp/x.wav')).toBe(false);
    expect(isFileUrl('C:\\x.wav')).toBe(false);
    expect(isFileUrl('https://example.com/x.wav')).toBe(false);
  });
});

describe('fileUrlToPath (win32 simulation)', () => {
  it('converts a drive-letter URL, stripping the authority-slot slash', () => {
    expect(fileUrlToPath('file:///C:/a%20b/x.wav', 'win32')).toBe('C:\\a b\\x.wav');
  });

  it('is the regression case for the url.slice bug: no leading slash before the drive', () => {
    // url.slice('file://'.length) yields '/C:/a b/x.wav' — this must not.
    const result = fileUrlToPath('file:///C:/a%20b/x.wav', 'win32');
    expect(result.startsWith('/')).toBe(false);
    expect(result.startsWith('C:')).toBe(true);
  });

  it('decodes the C%3A drive form audio-preview-service historically emitted', () => {
    expect(fileUrlToPath('file:///C%3A/a%20b/x.wav', 'win32')).toBe('C:\\a b\\x.wav');
  });

  it('is lenient about the malformed two-slash drive form', () => {
    expect(fileUrlToPath('file://C:/a/x.wav', 'win32')).toBe('C:\\a\\x.wav');
    expect(fileUrlToPath('file://C:\\a\\x.wav', 'win32')).toBe('C:\\a\\x.wav');
  });

  it('converts a UNC URL to \\\\host\\share form', () => {
    expect(fileUrlToPath('file://nas/share/x.wav', 'win32')).toBe('\\\\nas\\share\\x.wav');
  });

  it('treats localhost as an empty host', () => {
    expect(fileUrlToPath('file://localhost/C:/x.wav', 'win32')).toBe('C:\\x.wav');
  });

  it('rejects encoded path separators like node:url does', () => {
    expect(() => fileUrlToPath('file:///C:/a%2Fb.wav', 'win32')).toThrow(TypeError);
    expect(() => fileUrlToPath('file:///C:/a%5Cb.wav', 'win32')).toThrow(TypeError);
  });
});

describe('fileUrlToPath (posix simulation)', () => {
  it('converts and decodes', () => {
    expect(fileUrlToPath('file:///a%20b/x.wav', 'darwin')).toBe('/a b/x.wav');
  });

  it('allows localhost, rejects foreign hosts', () => {
    expect(fileUrlToPath('file://localhost/tmp/x.wav', 'darwin')).toBe('/tmp/x.wav');
    expect(() => fileUrlToPath('file://nas/share/x.wav', 'darwin')).toThrow(TypeError);
  });

  it('rejects encoded forward slashes', () => {
    expect(() => fileUrlToPath('file:///a%2Fb.wav', 'darwin')).toThrow(TypeError);
  });

  it('rejects non-file URLs', () => {
    expect(() => fileUrlToPath('https://example.com/x.wav', 'darwin')).toThrow(TypeError);
    expect(() => fileUrlToPath('/tmp/x.wav', 'darwin')).toThrow(TypeError);
  });
});

describe('pathToFileUrl (win32 simulation)', () => {
  it('produces the three-slash drive form with encoding', () => {
    expect(pathToFileUrl('C:\\a b\\x.wav', 'win32')).toBe('file:///C:/a%20b/x.wav');
  });

  it('is the regression case for string concatenation: drive letter never lands in the host slot', () => {
    // `file://${p}` would yield file://C:\... — host 'c'. Parse and verify.
    const url = new URL(pathToFileUrl('C:\\plugins\\ui.bundle.js', 'win32'));
    expect(url.hostname).toBe('');
    expect(url.pathname).toBe('/C:/plugins/ui.bundle.js');
  });

  it('converts UNC paths to file://host/share', () => {
    expect(pathToFileUrl('\\\\nas\\share\\x.wav', 'win32')).toBe('file://nas/share/x.wav');
  });

  it('keeps POSIX-shaped absolute paths stable (drive-relative form)', () => {
    expect(pathToFileUrl('/tmp/x.wav', 'win32')).toBe('file:///tmp/x.wav');
  });

  it('passes through existing file URLs unchanged', () => {
    expect(pathToFileUrl('file:///C:/x.wav', 'win32')).toBe('file:///C:/x.wav');
  });

  it('throws on relative paths', () => {
    expect(() => pathToFileUrl('a\\b.wav', 'win32')).toThrow(TypeError);
  });
});

describe('pathToFileUrl (posix simulation)', () => {
  it('encodes spaces, %, ?, and #', () => {
    expect(pathToFileUrl('/a b/c%d/e?f#g.wav', 'darwin')).toBe('file:///a%20b/c%25d/e%3Ff%23g.wav');
  });

  it('throws on relative paths', () => {
    expect(() => pathToFileUrl('a/b.wav', 'darwin')).toThrow(TypeError);
  });
});

describe('round-trip', () => {
  it.each([
    ['win32' as const, 'C:\\Users\\steve\\a b\\x #1.wav'],
    ['win32' as const, '\\\\nas\\share\\kit.wav'],
    ['darwin' as const, '/Users/steve/a b/x #1.wav'],
    ['darwin' as const, '/tmp/100%.wav'],
  ])('%s: %s survives pathToFileUrl → fileUrlToPath', (platform, p) => {
    expect(fileUrlToPath(pathToFileUrl(p, platform), platform)).toBe(p);
  });
});

describe('tryFileUrlToPath', () => {
  it('returns null for non-URLs and malformed URLs instead of throwing', () => {
    expect(tryFileUrlToPath('/tmp/x.wav', 'darwin')).toBeNull();
    expect(tryFileUrlToPath('file:///a%2Fb.wav', 'darwin')).toBeNull();
    expect(tryFileUrlToPath('file:///bad%encoding.wav', 'darwin')).toBeNull();
  });

  it('behaves like fileUrlToPath on valid input', () => {
    expect(tryFileUrlToPath('file:///a%20b.wav', 'darwin')).toBe('/a b.wav');
  });
});

describe('parity with node:url on the host platform', () => {
  const paths =
    process.platform === 'win32'
      ? ['C:\\a b\\x.wav', 'C:\\plugins\\@scope\\ui.bundle.js', 'C:\\tmp\\100%.wav', 'C:\\tmp\\ü.wav']
      : ['/a b/x.wav', '/plugins/@scope/ui.bundle.js', '/tmp/100%.wav', '/tmp/ü.wav', '/tmp/x #1?.wav'];

  it.each(paths)('pathToFileUrl(%s) matches node:url', (p) => {
    expect(pathToFileUrl(p)).toBe(nodePathToFileURL(p).href);
  });

  it.each(paths)('fileUrlToPath(pathToFileURL(%s)) matches node:url', (p) => {
    const url = nodePathToFileURL(p).href;
    expect(fileUrlToPath(url)).toBe(nodeFileURLToPath(url));
  });
});
