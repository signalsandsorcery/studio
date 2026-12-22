/**
 * The Contract section's Preview button on Desktop: the chords an agent writes with set_musical_context are played
 * as sound, measured at the page's output. The steps and assertions are the shared flow; this file is Desktop's
 * adapter. The sample it plays is pinned by src/renderer/services/__tests__/chord-preview-sample.test.ts.
 */
import { test, expect } from './_harness';
import { exerciseChordPreview } from '../../flows/chord-preview';

/** 'E:min' as the tool writes a chord: 'Em'. */
const symbol = (chord: string): string => chord.replace(':min', 'm').replace(':maj', '');

test.describe('CLI ↔ UI parity · chord preview', () => {
  test('Preview plays the chords an agent wrote, through the page\u2019s re-read, and stops on a press, a chord change and a tempo change', async ({ cli, page }, testInfo) => {
    const measured = await exerciseChordPreview(page, {
      setContext: async ({ bpm, key, chords }) => {
        const asked = { bpm, key: `${key.tonic} ${key.mode}`, chords: chords.map(symbol).join(' - ') };
        const reply = await cli.execute('set_musical_context', asked);
        expect(reply, reply.action).toMatchObject({ success: true });
      },
    });
    testInfo.annotations.push({ type: 'first sound', description: `${measured.firstSoundMs} ms after the press` });
    console.log(`MEASURED first sound ${measured.firstSoundMs} ms after the press`);
  });
});
