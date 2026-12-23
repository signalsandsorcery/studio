import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { openPanel, SYNTH } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, heard, panel, PARTS, play, reopen } from './tones';

/** The keys of a panel on Desktop, by what is heard and what the reopened project holds. (Which control Tab reaches, and its name, is the page's own test: e2e-web/panel-keyboard.spec.ts.) */

const level = async (page: Page): Promise<number> => (await heard(page)).level;

test.describe('A panel by keyboard in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);

  test('faders, mute, the order of the rows and Delete, by keys alone, are heard and kept', async ({ page }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), PARTS);
    await panel(page, SYNTH, sceneId, 'createTrack', { name: 'other', role: 'pads' });
    const order = async () => (await panel(page, SYNTH, sceneId, 'getPluginTracks') as { name: string }[]).map(({ name }) => name);
    expect(await order()).toEqual(['synth', 'other']);
    await reopen(page, sceneId); // the panel is told of tracks that a tool or its own buttons make, not of this call
    await openPanel(page, 'synths');
    const rows = page.getByTestId('accordion-section-synths');
    await expect(rows.getByTestId('sdk-track-row')).toHaveCount(2);
    const press = async (name: string | RegExp, key: string, times = 1, role: 'button' | 'slider' = 'button') => {
      const control = rows.getByRole(role, { name });
      await control.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab'); // reached by a key: after a click Space is Play and Stop, wherever the focus is
      for (let i = 0; i < times; i++) await page.keyboard.press(key);
      await expect(control, 'the control keeps the focus').toBeFocused();
    };

    await play(page);
    const both = await level(page);
    expect(both, 'it plays').toBeGreaterThan(-40);
    // Space on a button presses the button. It is also the key for Play and Stop, and must not be both.
    await press('Mute synth', 'Space');
    const bass = await level(page);
    expect(both - bass, 'the synth is muted').toBeGreaterThan(9);
    expect(bass, 'and the scene plays on').toBeGreaterThan(-60);
    await press('Mute synth', 'Space');
    expect(await level(page), 'heard again').toBeCloseTo(both, 0);
    await press('Volume of synth', 'ArrowLeft', 20, 'slider');
    const soft = await level(page);
    expect(both - soft, 'twenty presses are softer').toBeGreaterThan(3);
    expect(soft - bass, 'and not silent').toBeGreaterThan(0.5);

    await press(/^Move synth/, 'ArrowDown');
    await expect.poll(order).toEqual(['other', 'synth']);

    // Delete asks. Escape is No; Enter on its button is Yes.
    const remove = rows.getByRole('button', { name: 'Delete synth' }), dialog = page.getByRole('dialog');
    await remove.focus();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(remove, 'the focus is back').toBeFocused();
    expect(await level(page), 'Escape leaves the track').toBeCloseTo(soft, 0);

    await play(page); // Stop
    await reopen(page, sceneId);
    expect(await order(), 'the order is kept').toEqual(['other', 'synth']);
    await play(page);
    expect(await level(page), 'the level is kept').toBeCloseTo(soft, 0);

    await openPanel(page, 'synths');
    await remove.focus();
    await page.keyboard.press('Enter');
    await dialog.getByRole('button', { name: 'Delete' }).focus();
    await page.keyboard.press('Enter');
    await expect.poll(order).toEqual(['other']);
    expect(await level(page), 'deleted: the bass alone').toBeCloseTo(bass, 0);
  });
});
