import { describedWords } from '../contract-notice';

const parameters = { key: { tonic: 'C', mode: 'minor' }, style: 'funk', genre: 'minor funk' };

it('says once what a description set, and that a key was picked when none could be read', () => {
  expect(describedWords({ parameters }, { bpm: 112 })).toBe('C minor at 112 BPM (minor funk)');
  expect(describedWords({ parameters }, { bpm: 90, bars: 8 })).toBe('C minor at 90 BPM, 8 bars (minor funk)');
  expect(describedWords({ parameters }, { bpm: 90, bars: 8, meter: '3/4' })).toBe('C minor at 90 BPM, 8 bars in 3/4 (minor funk)');
  expect(describedWords({ parameters, usedDefaults: true }, { bpm: 112, meter: '3/4' }))
    .toBe('C minor at 112 BPM, in 3/4 (minor funk). No key or chords could be read from the description: they were picked for you.');
});
