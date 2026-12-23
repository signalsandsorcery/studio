import { presetCategoryOf } from '../preset-category';

it.each([
  ['a WARM piano ballad', 'Pianos'], // the instrument, not the word for how it sounds
  ['warm and lush', 'Pads'],
  ['deep sub', 'Basses'],
  ['plucked chords', 'Plucks'],
  ['something new', 'Synths'],
  ['', 'Synths'],
])('"%s" asks for %s', (prompt, category) => expect(presetCategoryOf(prompt)).toBe(category));
