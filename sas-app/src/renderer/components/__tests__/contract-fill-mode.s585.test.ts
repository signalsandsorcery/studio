/** #585: the composer's contract description follows set_musical_context's fill rule. */
import { contractFillMode } from '../../../shared/utils/contract-fill-mode';

const chords = { chords: ['C', 'G'] };

describe('contractFillMode', () => {
  it('is free with no tracks, whatever the scene holds', () => {
    expect(contractFillMode({ genre: 'house', chordProgression: chords }, 0)).toBe('free');
    expect(contractFillMode({}, 0)).toBe('free');
    expect(contractFillMode(null, 0)).toBe('free');
  });

  it('is locked with tracks and a contract (genre or prompt, and chords)', () => {
    expect(contractFillMode({ genre: 'house', chordProgression: chords }, 2)).toBe('locked');
    expect(contractFillMode({ contractPrompt: 'dark dnb', chordProgression: chords }, 1)).toBe('locked');
  });

  it('fills only the genre under tracks when the scene has chords but no description', () => {
    expect(contractFillMode({ chordProgression: chords }, 1)).toBe('genreOnly');
  });

  it('fills key, chords and genre under tracks when the scene has no chords', () => {
    expect(contractFillMode({ genre: 'house', chordProgression: { chords: [] } }, 1)).toBe('fill');
    expect(contractFillMode({}, 3)).toBe('fill');
  });
});
