/**
 * Tests for shared path utilities.
 *
 * toPosixPath is the plugin-host boundary normalizer: every path handed to
 * plugins (listAudioFiles results, getSamplePackRoot, getUserSampleRoots) goes
 * through it so plugin-side string logic ('/'-splits in kit-resolver /
 * instrument-resolver) sees mac-shaped paths on every OS. The platform
 * parameter exists so both branches are testable from either OS.
 */

import { toPosixPath } from '../paths';

describe('toPosixPath', () => {
  it('converts backslash separators to forward slashes on win32', () => {
    expect(toPosixPath('C:\\Users\\fixtureuser\\sample-packs\\drums\\kick\\k.wav', 'win32')).toBe(
      'C:/Users/fixtureuser/sample-packs/drums/kick/k.wav',
    );
  });

  it('leaves already-forward-slash paths untouched on win32 (mixed separators unify)', () => {
    expect(toPosixPath('C:/Users/fixtureuser\\drums/kick.wav', 'win32')).toBe(
      'C:/Users/fixtureuser/drums/kick.wav',
    );
  });

  it('is the identity on darwin — a POSIX backslash is a filename character, not a separator', () => {
    expect(toPosixPath('/Users/steve/weird\\name.wav', 'darwin')).toBe(
      '/Users/steve/weird\\name.wav',
    );
  });

  it('is the identity on linux', () => {
    expect(toPosixPath('/home/steve/a\\b.wav', 'linux')).toBe('/home/steve/a\\b.wav');
  });

  it('defaults to the current process platform', () => {
    const input = process.platform === 'win32' ? 'a\\b\\c.wav' : '/a/b/c.wav';
    const expected = process.platform === 'win32' ? 'a/b/c.wav' : '/a/b/c.wav';
    expect(toPosixPath(input)).toBe(expected);
  });
});
