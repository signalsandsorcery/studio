/** @jest-environment node */
import { DID_NOT_WORK, plainError } from '../plain-error';

describe('an error as a musician reads it', () => {
  it.each([
    ["Error invoking remote method 'deck:play': Error: connect ECONNREFUSED 127.0.0.1:12700", /^The audio engine does not answer\. .*try again\.$/],
    ['Not connected to the audio engine. Start the engine process first.', /^The audio engine does not answer\.[^.]*\.$/],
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

  it.each([
    ["'scene_duplicate' refused by the project: A project operation is in flight; retry", /^The project is busy with something else just now\. Try again/],
    ["'track_delete' refused by the project: Track not found: 6f0c", /^That track is not in the song any more\.$/],
    ['Failed to duplicate track: Too many effect copies are waiting for their plugin states; retry', /^The project is busy/],
    ['The project is closing; retry the data write after the switch', /^The project was just being closed/],
    ['The project is read-only: a write failed: os error 30', /^This project can only be read just now/],
    ['The import of /x/a.wav failed: short read; retry', /^That file could not be brought into the project\./],
    ['PATH_REFUSED: /x/../y has \'..\' or \'.\' in it', /^That file or folder cannot be used\. Choose another/],
    ['The engine is rendering; arrangement play is refused', /^The engine is making an audio file just now\./],
    ['the link dropped after the write was sent', /did not say whether the change was made\. Look whether/],
    ['MODEL_LIMIT_EXCEEDED: at most 64 lanes in an arrangement (65)', /^That is more than a song can hold/],
  ])('what the engine refuses: %s', (error, words) => {
    expect(plainError(error)).toMatch(words);
    expect(plainError(error)).not.toMatch(/refused by|; retry|_|\/x/);
  });

  it('an assistant\'s tool is not named, and a sentence behind its name stays', () => {
    const plain = 'A plug-in is still handing over its latest settings, so nothing was copied. Try again in a moment.';
    expect(plainError(`'scene_duplicate' refused by the project: ${plain}`)).toBe(plain);
    expect(plainError("'scene_set_bars' refused by the project: sceneId is required", 'The length was not changed.')).toBe('The length was not changed.');
    expect(plainError("'x_y' refused by the project: volumeDb (a number, dB) is required", 'No.')).toBe('No.');
    expect(plainError('Velocity must be 1 to 127.')).toBe('Velocity must be 1 to 127.');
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

it.each([
  "The project was not opened, because project.json cannot be read now: another program is using it. Its last save is as it was. Close the other program, a sync or backup program for example, or restart the computer. Then try again.",
  "The project was not opened, because project.json cannot be read now: Input/output error (os error 5). Its last save is as it was. Try again. If it stays like this, move the file out of the project's folder and keep it: the project then opens with its save before, or read-only.",
  'The project was not opened, because clips/a.json cannot be read now: this user may not read it (Permission denied (os error 13)). Its last save is as it was. Give yourself the right to read it. Then try again.',
])('what the engine says to do about a file it cannot read is shown whole: %s', (said) => {
  expect(plainError(said)).toBe(said);
});
