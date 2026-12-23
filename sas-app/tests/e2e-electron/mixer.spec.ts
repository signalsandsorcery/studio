import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { exerciseMixer, heard } from '../flows/mixer';
import { compose, master, panel, PARTS, tool, type Studio } from './tones';

/*
 * The volume controls on Desktop, heard at the master output through the real IPC and the real engine. The steps and
 * assertions are the shared flow (tests/flows/mixer.ts). This file makes the sound: a tone file in the sampler, since a
 * blank profile has no instrument.
 */

test.describe('The mixer in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(180_000);

  test('a track slider, a panel strip and the scene fader change the sound, and Undo gives it back', async ({ page }, info) => {
    await exerciseMixer(page, {
      compose: () => compose(page, name => info.outputPath(name), PARTS),
      master: () => master(page),
      undo: async () => {
        const undone = await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo());
        expect(undone, undone.error).toMatchObject({ ok: true });
        return undone.label;
      },
    });
  });

  test('a track slider sounds as loud as its label says: 0.75 is 0 dB, 1.0 is +6 dB, and the bottom is silence', async ({ page }, info) => {
    const { sceneId, ids } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await tool(page, 'dsl_play', {});
    await expect.poll(() => master(page), { timeout: 15_000 }).toBeGreaterThan(-40);
    const at = async (slider: number): Promise<number> => {
      await panel(page, '@signalsandsorcery/synth-generator', sceneId, 'setTrackVolume', ids[0], slider);
      return heard(page, { master: () => master(page) }, { steady: true });
    };
    const unity = await at(0.75);
    const measured: Record<string, number> = {};
    for (const slider of [1, 0.5, 0.2]) measured[slider] = await at(slider) - unity;
    console.log('MEASURED', JSON.stringify({ unity, ...measured }));
    for (const [slider, db] of [[1, 6], [0.5, -8.46], [0.2, -27.56]] as const) {
      expect(Math.abs(measured[slider]! - db), `slider ${slider}: ${measured[slider]} dB, the label says ${db} dB`).toBeLessThan(0.5);
    }
    const bottom = await at(0);
    console.log('MEASURED bottom', bottom);
    expect(bottom, 'the bottom of the slider').toBeLessThan(-80);
  });
});
