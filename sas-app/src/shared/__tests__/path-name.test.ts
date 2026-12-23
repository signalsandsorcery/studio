import { folderName, lastPathPart, withoutDeviceName } from '../path-name';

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

it.each([
  ['Aux', 'Aux_'],
  ['CON', 'CON_'],
  ['lpt1.old', 'lpt1_.old'],
  ['Auxiliary', 'Auxiliary'],
  ['Aux 2', 'Aux 2'],
  ['Console', 'Console'],
])('a file may be named: %s → %s', (name, safe) => {
  expect(withoutDeviceName(name)).toBe(safe);
});

it.each([['01-Wait...', '01-Wait'], ['01-Intro . ', '01-Intro'], ['01-a.b', '01-a.b']])('a folder may be named: %s → %s', (name, safe) => {
  expect(folderName(name)).toBe(safe);
});
