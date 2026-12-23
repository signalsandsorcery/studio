/** @jest-environment node */
import { DID_NOT_WORK, plainError } from '../plain-error';

describe('an error as a musician reads it', () => {
  it.each([
    ["Error invoking remote method 'deck:play': Error: connect ECONNREFUSED 127.0.0.1:12700", /^The audio engine does not answer\. .*try again\.$/],
    ['Failed to create track: Socket write failed for track.create: EPIPE', /^The audio engine does not answer/],
    [new Error("ENOENT: no such file or directory, open '/x/a.wav'"), /^A file or folder it needs is not there any more\. .*try again\.$/],
    ["EACCES: permission denied, mkdir '/x'", /^That folder or file may not be written or read\. Choose another/],
    ['ENOSPC: no space left on device, write', /^The disk is full\. Free up space/],
    [new TypeError('fetch failed'), /^There is no connection to the internet\. Check it/],
    ['scene.renderOnly timed out after 60000ms', /^It took too long .* Wait a moment/],
    ['No project bound', /^No project is open\. Open one/],
    ['SEQ_CONFLICT', /^Something else changed the song at the same moment\. Try again/],
  ])('%s', (error, words) => {
    expect(plainError(error)).toMatch(words);
  });

  it.each([undefined, null, '', 'Unknown error', 'unsupported_in_core_project', 'RENDER_FAILED', 'arrangement.render',
    new TypeError("Cannot read properties of undefined (reading 'id')"), 'Unexpected token < in JSON at position 0'])('%s says nothing: the fallback, or what to do', (error) => {
    expect(plainError(error, 'The scene was not copied. Try again.')).toBe('The scene was not copied. Try again.');
    expect(plainError(error)).toBe(DID_NOT_WORK);
  });

  it('a sentence stays as it is, also around a raw cause', () => {
    const plain = 'Not enough free disk space to render this scene. It needs about 1.2 GB, and only 3 MB is free. Free up space on the disk, then try again.';
    expect(plainError(plain)).toBe(plain);
    expect(plainError('A recording is running or just starting: a restart would cut it off.')).toMatch(/^A recording/);
    expect(plainError('Bass')).toBe('Bass');
    expect(plainError('Two lines.\n\nBoth stay.')).toBe('Two lines.\n\nBoth stay.');
    expect(plainError('The contract was not saved. read ECONNRESET')).toMatch(/^The contract was not saved\. The audio engine does not answer/);
  });
});
