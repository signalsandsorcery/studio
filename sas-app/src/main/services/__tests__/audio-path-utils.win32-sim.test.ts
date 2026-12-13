/**
 * Windows-simulation regression tests for audio-path-utils — the .sasproj/.sas
 * cross-OS portability seam.
 *
 * Two Windows-only defects are locked down:
 * 1. path.relative returns backslashes on win32, so the DB stored
 *    './stems\scene\x.wav' — unresolvable once the document moved to macOS.
 *    Stored form must ALWAYS be posix.
 * 2. The projectDir prefix test was case- and separator-sensitive; the same
 *    directory arriving as `c:/users/…` fell through to storing an ABSOLUTE
 *    path, breaking the document on every other machine.
 */

import { resolveAudioPath, toRelativePath } from '../audio-path-utils';

describe('toRelativePath (win32 simulation)', () => {
  const PROJECT = 'C:\\Users\\FixtureUser\\Music\\MyProject';

  it('stores posix separators, never backslashes', () => {
    const rel = toRelativePath(`${PROJECT}\\stems\\scene1\\kick.wav`, PROJECT, 'win32');
    expect(rel).toBe('./stems/scene1/kick.wav');
    expect(rel).not.toContain('\\');
  });

  it('matches the project dir despite drive-letter case differences', () => {
    const rel = toRelativePath('c:\\users\\fixtureuser\\music\\myproject\\stems\\kick.wav', PROJECT, 'win32');
    expect(rel).toBe('./stems/kick.wav');
  });

  it('matches the project dir despite forward-slash form', () => {
    const rel = toRelativePath('C:/Users/FixtureUser/Music/MyProject/stems/kick.wav', PROJECT, 'win32');
    expect(rel).toBe('./stems/kick.wav');
  });

  it('still stores unrelated absolute paths as-is', () => {
    expect(toRelativePath('D:\\Elsewhere\\kick.wav', PROJECT, 'win32')).toBe('D:\\Elsewhere\\kick.wav');
  });
});

describe('toRelativePath (posix)', () => {
  it('keeps the historical behavior on macOS', () => {
    expect(toRelativePath('/proj/stems/kick.wav', '/proj', 'darwin')).toBe('./stems/kick.wav');
    expect(toRelativePath('/elsewhere/kick.wav', '/proj', 'darwin')).toBe('/elsewhere/kick.wav');
  });

  it('stays case-sensitive on POSIX (different dirs are different dirs)', () => {
    expect(toRelativePath('/Proj/stems/kick.wav', '/proj', 'darwin')).toBe('/Proj/stems/kick.wav');
  });
});

describe('resolveAudioPath (cross-OS round trips)', () => {
  it('resolves a posix-stored path on win32', () => {
    expect(resolveAudioPath('./stems/scene1/kick.wav', 'C:\\proj', 'win32')).toBe(
      'C:\\proj\\stems\\scene1\\kick.wav',
    );
  });

  it('resolves a LEGACY backslash-stored path on darwin (Windows-authored document)', () => {
    expect(resolveAudioPath('./stems\\scene1\\kick.wav', '/Users/steve/proj', 'darwin')).toBe(
      '/Users/steve/proj/stems/scene1/kick.wav',
    );
  });

  it('resolves a legacy backslash-stored path on win32 too', () => {
    expect(resolveAudioPath('./stems\\scene1\\kick.wav', 'C:\\proj', 'win32')).toBe(
      'C:\\proj\\stems\\scene1\\kick.wav',
    );
  });

  it('win32 round trip: store then resolve lands on the original file', () => {
    const PROJECT = 'C:\\Users\\FixtureUser\\Music\\MyProject';
    const abs = `${PROJECT}\\stems\\scene1\\kick.wav`;
    const rel = toRelativePath(abs, PROJECT, 'win32');
    expect(resolveAudioPath(rel, PROJECT, 'win32')).toBe(abs);
  });

  it('cross-OS round trip: stored on win32, resolved on darwin', () => {
    const rel = toRelativePath('C:\\proj\\stems\\kick.wav', 'C:\\proj', 'win32');
    expect(resolveAudioPath(rel, '/mac/proj', 'darwin')).toBe('/mac/proj/stems/kick.wav');
  });

  it('keeps legacy-absolute and empty-path behavior', () => {
    expect(resolveAudioPath('/abs/kick.wav', '/proj', 'darwin')).toBe('/abs/kick.wav');
    expect(resolveAudioPath('', '/proj', 'darwin')).toBe('');
    expect(resolveAudioPath('./stems/kick.wav', null, 'darwin')).toBe('');
  });
});
