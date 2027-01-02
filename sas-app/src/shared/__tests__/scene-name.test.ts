import { sceneNameFrom } from '../scene-name';

describe('the name of a scene that was given none', () => {
  it.each([
    ['minor eastern scales over a slow beat', 'minor eastern'],
    ['C minor, 16 bars, dark techno', 'C minor, 16 bars'],
    ['16 bars of pads', '16 bars of pads'],
    ['C minor,', 'C minor'],
    ['  lofi\n\n hip hop  ', 'lofi hip hop'],
    ['warm pads - and a very long ending', 'warm pads - and a'],
    ['warm pads here, - and more', 'warm pads here'],
    ['Donaudampfschifffahrtsgesellschaft', 'Donaudampfschifffah'],
    ['夜'.repeat(40), '夜'.repeat(19)],
    ['ab ' + '🌙'.repeat(20), 'ab'],
    ['x' + '🌙'.repeat(20), 'x' + '🌙'.repeat(9)],
    [' ,. ', ''],
    ['', ''],
  ])('%j is %j', (description, name) => {
    expect(sceneNameFrom(description)).toBe(name);
  });
});
