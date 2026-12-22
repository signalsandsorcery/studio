/**
 * The Desktop chord preview plays one bundled piano note, pitch-shifted. The note is a file in
 * `public/chord-preview`. It was once left out of a fresh repository while its README came across,
 * and from that checkout every Preview answered "sample not available" with no test turning red.
 *
 * This pins the file: it is in the checkout, it is the documented one byte for byte, it is credited
 * beside it as its licence requires, and it is the file the player asks for.
 */
import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const APP_ROOT = join(__dirname, '..', '..', '..', '..');
const FOLDER = join(APP_ROOT, 'public', 'chord-preview');
const SAMPLE = join(FOLDER, 'piano-c4.mp3');

/** Change these two together with the file, and the README's table with them. */
const SAMPLE_BYTES = 219187;
const SAMPLE_SHA256 = '497464f6d8e0455c6b72b35bf7fed1bbd14a382b90bb389c3c88ebf9ffc8a566';

describe('the chord preview sample', (): void => {
  it('is in the checkout and is the documented file, byte for byte', (): void => {
    expect(existsSync(SAMPLE)).toBe(true);
    const bytes = readFileSync(SAMPLE);
    expect(bytes.length).toBe(SAMPLE_BYTES);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(SAMPLE_SHA256);
  });

  it('is credited beside the file, as CC-BY requires', (): void => {
    const readme = readFileSync(join(FOLDER, 'README.md'), 'utf8');
    expect(readme).toContain('Salamander Grand Piano');
    expect(readme).toContain('Alexander Holm');
    expect(readme).toContain('creativecommons.org/licenses/by/3.0');
  });

  it('is the file the player asks for', (): void => {
    const player = readFileSync(join(APP_ROOT, 'src', 'renderer', 'services', 'chord-preview-player.ts'), 'utf8');
    expect(player).toContain("'./chord-preview/piano-c4.mp3'");
  });
});
