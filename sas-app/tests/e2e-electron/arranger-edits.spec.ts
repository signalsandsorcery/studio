import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { project, standsStill } from '../flows/studio-page';
import { arrangement, arrangeSong, playedBars } from './arranged';
import { isolated } from './isolated-profile';
import { tool } from './tones';

/*
 * Editing the arrangement by hand on Desktop: every edit is heard where it should be, is one Undo and one Redo, and is
 * there after the project is closed and opened again.
 */

const sections = (page: Page) => page.getByTestId('arrangement-pane').locator('[data-sas-part="instance"]');
const box = async (control: Locator) => (await control.boundingBox())!;

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 5 });
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
}

/** Make one edit by hand: the arrangement changes, one Undo gives back what was there, and Redo the edit. */
async function edited(page: Page, what: string, edit: () => Promise<void>): Promise<void> {
  const before = await arrangement(page);
  await edit();
  await expect.poll(() => arrangement(page), `${what} changes the arrangement`).not.toEqual(before);
  const after = await arrangement(page);
  await page.getByTestId('arrangement-undo').click();
  await expect.poll(() => arrangement(page), `one Undo takes ${what} back`).toEqual(before);
  await page.getByTestId('arrangement-redo').click();
  await expect.poll(() => arrangement(page), `Redo makes ${what} again`).toEqual(after);
}

test.describe('Editing an arrangement in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('sections moved, resized, split, duplicated, deleted and looped by hand sound where they are, also after reopening', async ({ page }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name));
    page.setDefaultTimeout(15_000);
    const pane = page.getByTestId('arrangement-pane');
    await expect(sections(page)).toHaveCount(2);
    await standsStill(sections(page).last());
    expect(await playedBars(page, song, { bars: 4 }), 'as arranged').toBe('1A 2A 3B 4B');

    await edited(page, 'the move', async () => {
      const [a, b] = [await box(sections(page).first()), await box(sections(page).last())];
      await drag(page, { x: b.x + b.width / 2, y: b.y + b.height / 2 }, { x: a.x + 4, y: a.y + a.height / 2 });
    });
    expect(await playedBars(page, song, { bars: 4 }), 'B moved before A').toBe('1B 2B 3A 4A');

    await edited(page, 'the resize', async () => {
      const b = await box(sections(page).first());
      await drag(page, { x: b.x + b.width - 3, y: b.y + b.height / 2 }, { x: b.x + b.width / 2, y: b.y + b.height / 2 });
    });
    expect(await playedBars(page, song, { bars: 3 }), 'B is one bar').toBe('1B 2A 3A');

    // Split A's clip at its second bar and delete the half after the split.
    const row = await box(pane.locator(`[data-sas-part="track"][data-track-id="${song.tracks.A}"]`));
    const a = await box(sections(page).last());
    const y = row.y + row.height / 2;
    await edited(page, 'the split', async () => {
      await page.mouse.click(a.x + a.width * 0.3, y);
      const ruler = await box(pane.locator('[data-sas-part="ruler"]'));
      await page.mouse.click(a.x + a.width / 2, ruler.y + ruler.height / 2); // the playhead, where it splits
      await page.keyboard.press('Meta+e');
    });
    expect(await playedBars(page, song, { bars: 3 }), 'a split alone changes no sound').toBe('1B 2A 3A');
    await edited(page, 'deleting the second half', async () => {
      await page.mouse.click(a.x + a.width * 0.75, y);
      await page.keyboard.press('Backspace');
    });
    expect(await playedBars(page, song, { bars: 3 }), 'the bar after the split is silent').toBe('1B 2A 3-');

    await edited(page, 'the duplicate', async () => {
      const b = await box(sections(page).first());
      await page.mouse.click(b.x + b.width / 4, b.y + b.height / 2);
      await page.keyboard.press('Meta+d');
    });
    await expect(sections(page)).toHaveCount(3);
    expect(await playedBars(page, song, { bars: 4 }), 'B twice').toBe('1B 2B 3A 4-');

    await edited(page, 'deleting the first section', async () => {
      const b = await box(sections(page).first());
      await page.mouse.click(b.x + b.width / 4, b.y + b.height / 2);
      await page.keyboard.press('Backspace');
    });
    await expect(sections(page)).toHaveCount(2);
    expect(await playedBars(page, song, { bars: 3 }), 'one B again').toBe('1B 2A 3-');

    // Close the project and open it again.
    const kept = await arrangement(page);
    const { path } = await project(page) as unknown as { path: string };
    await tool(page, 'project_close', {});
    await tool(page, 'project_open', { path });
    await expect.poll(async () => (await project(page).catch(() => null) as { path?: string } | null)?.path).toBe(path);
    expect(await arrangement(page), 'the project kept every edit').toEqual(kept);
    if ((await page.getByTestId('arrangement-mode').textContent()) !== 'Arranging') await page.getByTestId('arrangement-mode').click();
    expect(await playedBars(page, song, { bars: 3 }), 'and sounds the same').toBe('1B 2A 3-');

    await sections(page).first().locator('[data-sas-part="loop-instance"]').click();
    const looped = await playedBars(page, song, { bars: 3, seconds: 5 });
    expect(looped, 'only the looped section plays').toBe('1B');
  });
});
