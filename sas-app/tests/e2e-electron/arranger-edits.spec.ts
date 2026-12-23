import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { project, standsStill } from '../flows/studio-page';
import { arrangement, arrangeSong, expectBars } from './arranged';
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
    await expectBars(page, song, 'as arranged', '1A 2A 3B 4B', { bars: 4 });

    await edited(page, 'the move', async () => {
      const [a, b] = [await box(sections(page).first()), await box(sections(page).last())];
      await drag(page, { x: b.x + b.width / 2, y: b.y + b.height / 2 }, { x: a.x + 4, y: a.y + a.height / 2 });
    });
    await expectBars(page, song, 'B moved before A', '1B 2B 3A 4A', { bars: 4 });

    await edited(page, 'the resize', async () => {
      const b = await box(sections(page).first());
      await drag(page, { x: b.x + b.width - 3, y: b.y + b.height / 2 }, { x: b.x + b.width / 2, y: b.y + b.height / 2 });
    });
    await expectBars(page, song, 'B is one bar', '1B 2A 3A', { bars: 3 });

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
    await expectBars(page, song, 'a split alone changes no sound', '1B 2A 3A', { bars: 3 });
    await edited(page, 'deleting the second half', async () => {
      await page.mouse.click(a.x + a.width * 0.75, y);
      await page.keyboard.press('Backspace');
    });
    await expectBars(page, song, 'the bar after the split is silent', '1B 2A 3-', { bars: 3 });

    await edited(page, 'the duplicate', async () => {
      const b = await box(sections(page).first());
      await page.mouse.click(b.x + b.width / 4, b.y + b.height / 2);
      await page.keyboard.press('Meta+d');
    });
    await expect(sections(page)).toHaveCount(3);
    await expectBars(page, song, 'B twice', '1B 2B 3A 4-', { bars: 4 });

    await edited(page, 'deleting the first section', async () => {
      const b = await box(sections(page).first());
      await page.mouse.click(b.x + b.width / 4, b.y + b.height / 2);
      await page.keyboard.press('Backspace');
    });
    await expect(sections(page)).toHaveCount(2);
    await expectBars(page, song, 'one B again', '1B 2A 3-', { bars: 3 });

    // Close the project and open it again.
    const kept = await arrangement(page);
    const { path } = await project(page) as unknown as { path: string };
    await tool(page, 'project_close', {});
    await tool(page, 'project_open', { path });
    await expect.poll(async () => (await project(page).catch(() => null) as { path?: string } | null)?.path).toBe(path);
    expect(await arrangement(page), 'the project kept every edit').toEqual(kept);
    if ((await page.getByTestId('arrangement-mode').textContent()) !== 'Arranging') await page.getByTestId('arrangement-mode').click();
    await expectBars(page, song, 'and sounds the same', '1B 2A 3-', { bars: 3 });

    await sections(page).first().locator('[data-sas-part="loop-instance"]').click();
    await expectBars(page, song, 'only the looped section plays', '1B', { bars: 3, seconds: 5 });

    await page.getByRole('button', { name: 'Loop', exact: true, pressed: true }).click(); // the arranger's own Loop switch
    const play = page.getByTestId('arrangement-play');
    const seek = (seconds: number) => page.evaluate(at => (window as unknown as { electronAPI: { arrangement: { seek(seconds: number): Promise<unknown> } } }).electronAPI.arrangement.seek(at), seconds);
    await seek(2.5);
    await play.click();
    await expect(play).toHaveText('Stop');
    // A Stop that comes 20 ms after the song's own end: it must not start the song again.
    await play.evaluate(button => new Promise<void>(done => {
      const watch = new MutationObserver(() => {
        if (button.textContent !== 'Play') return;
        watch.disconnect();
        setTimeout(() => { (button as HTMLButtonElement).click(); done(); }, 20);
      });
      watch.observe(button, { childList: true, characterData: true, subtree: true });
    }));
    await page.waitForTimeout(800);
    // Read once: an assertion that waits would wait until a second play has ended too.
    expect(await play.textContent(), 'the song has ended and a late Stop is no Play').toBe('Play');
    await play.click();
    await expect(play, 'and Play starts it again').toHaveText('Stop', { timeout: 5000 });
    await play.click();
  });
});
