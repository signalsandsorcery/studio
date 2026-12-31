import { trackNameFor } from '../browserTrackNames';

it.each([
  ['drum-1798140891542', [], 'Drums 1'],
  ['drum-1798140891542', ['Drums 1', 'Drums 7', 'Bass 9', 'Drums 12 inch'], 'Drums 8'],
  ['bass-1798140891542-v2', ['Bass 1'], 'Bass 2'],
  ['synth-1798140891542-fade-in', [], 'Synth 1'],
  ['My drum-1798140891542', [], 'My drum-1798140891542'],
  ['drum-1', [], 'drum-1'],
  ['Kick', ['Kick'], 'Kick'],
])('%s beside %j is %s', (asked, taken, name) => {
  expect(trackNameFor(asked, taken)).toBe(name);
});
