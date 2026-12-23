import { lastPathPart } from '../path-name';

it.each([
  [String.raw`C:\Music\takes\take-1.wav`, 'take-1.wav'],
  [String.raw`C:/Music\takes/take-1.wav`, 'take-1.wav'],
  [String.raw`\\server\share\kick.wav`, 'kick.wav'],
  ['/home/me/Music/kick.wav', 'kick.wav'],
  [String.raw`/home/me/a\b.wav`, String.raw`a\b.wav`],
  ['audio/kick.wav', 'kick.wav'],
  ['kick.wav', 'kick.wav'],
  ['folder/', ''],
])('the last part of %s is %s', (path, name) => {
  expect(lastPathPart(path)).toBe(name);
});
