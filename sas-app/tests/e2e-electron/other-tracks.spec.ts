import { expect, test } from './fixtures/electron-fixture';
import { openPanel, rows, standsStill, SYNTH } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { box, drag } from './arranged';
import { compose, heard, play, silent, type Studio } from './tones';

/** A panel that is switched off keeps its tracks in the song. They still play, so the composer lists them under "Other tracks", where they can be reached. */

type Api = Studio & { electronAPI: { pluginManager: { setEnabled(id: string, on: boolean): Promise<{ success: boolean }> } } };

test.describe('The tracks of a panel that is switched off, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('mute, solo, volume and delete by hand, each heard, and the panel has them again when it is back', async ({ page }, info) => {
    const { ids: [high, low] } = await compose(page, name => info.outputPath(name), [['synth', 480, 0.1], ['synth', 120, 0.025]] /* one is 12 dB under the other */);
    page.setDefaultTimeout(15_000);
    const panel = (on: boolean) => page.evaluate(([id, on]) => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id as string, on as boolean), [SYNTH, on] as const);
    await play(page);
    const both = await heard(page);
    const others = page.getByTestId('unowned-tracks-section');
    await expect(others, 'every track has its panel').toHaveCount(0);
    const listed = others.locator('[data-testid^="unowned-track-"]');
    try {
      expect((await panel(false)).success).toBe(true);
      await expect(listed, 'at once').toHaveCount(2);
      await expect(listed.first()).toContainText('synth-generator · disabled');
      await standsStill(listed.first());
      await page.getByTestId('accordion-header-unowned-tracks').click();
      await expect(listed.first(), 'folded').toBeHidden();
      await page.getByTestId('accordion-header-unowned-tracks').click();
      await standsStill(listed.first());
      expect(Math.abs((await heard(page)).level - both.level), 'they still play').toBeLessThan(1);
      const of = (what: string, id = high) => page.getByTestId(`unowned-${what}-${id}`);

      await of('mute').click();
      await expect(of('mute')).toHaveAttribute('aria-pressed', 'true');
      const soft = (await heard(page)).level;
      expect(both.level - soft, 'muted: the soft one is left').toBeGreaterThan(8);
      await of('mute').click();
      await expect(of('mute')).toHaveAttribute('aria-pressed', 'false');

      await of('solo').click();
      await expect(of('solo')).toHaveAttribute('aria-pressed', 'true');
      await of('solo', high).click();
      await expect(of('solo')).toHaveAttribute('aria-pressed', 'false');
      await of('solo', low).click();
      await expect(of('solo', low)).toHaveAttribute('aria-pressed', 'true');
      expect(Math.abs((await heard(page)).level - soft), 'soloed: the soft one is heard alone').toBeLessThan(1);
      await of('solo', low).click();
      await expect(of('solo', low)).toHaveAttribute('aria-pressed', 'false');
      await of('mute', low).click();
      await expect(of('mute', low)).toHaveAttribute('aria-pressed', 'true');
      const alone = await heard(page);

      const slider = await box(of('volume'));
      const y = slider.y + slider.height / 2;
      await drag(page, { x: slider.x + slider.width * 0.7, y }, { x: slider.x + slider.width * 0.3, y });
      await expect.poll(async () => alone.level - (await heard(page, 1)).level, 'the slider turns it down').toBeGreaterThan(3);

      await of('delete').click();
      await expect(of('delete'), 'it asks first').toHaveText('Confirm');
      await expect(listed).toHaveCount(2);
      await of('delete').click();
      await expect(listed).toHaveCount(1);
      await silent(page, 'the one that is left is muted');
      await of('mute', low).click();
      await expect.poll(async () => Math.abs((await heard(page, 1)).level - soft), 'and heard again').toBeLessThan(1);
    } finally {
      expect((await panel(true)).success).toBe(true);
    }
    await expect(others, 'the panel shows its track again').toHaveCount(0);
    await openPanel(page, 'synths');
    await standsStill(page.getByTestId('sdk-track-row-wrapper').first());
    expect((await rows(page)).map(({ id, muted }) => ({ id, muted }))).toEqual([{ id: low, muted: false }]);
  });
});
