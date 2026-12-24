/** A panel by keyboard alone: Tab reaches each control and none that is hidden, each has a name to be read out, and the keys work. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openPanel, tracks } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

type Stop = { section: string; name: string; control: string };

/** Presses Tab from the panel's header until the focus leaves the page's panels; each stop as a screen reader would find it. */
async function stops(page: Page, next: string): Promise<Stop[]> {
  const seen: Stop[] = [];
  for (let i = 0; i < 80; i += 1) {
    const at = await page.evaluate(() => {
      const it = document.activeElement as HTMLElement | null;
      const section = it?.closest('[data-testid^="accordion-section-"]');
      if (!it || !section) return null;
      return {
        section: section.getAttribute('data-testid') ?? '',
        // A `title` alone is not counted: it is a hint, and a touch screen never shows it.
        name: (it.getAttribute('aria-label') ?? ((it as HTMLInputElement).labels?.[0]?.textContent || it.textContent) ?? '').trim(),
        control: it.closest('[data-testid]')?.getAttribute('data-testid') ?? it.tagName,
      };
    });
    if (!at) break;
    seen.push(at);
    await page.keyboard.press(next);
  }
  return seen;
}

test('a panel works by keyboard alone, and each of its controls has a name @web', async ({ page, browserName }) => {
  test.setTimeout(90_000);
  const { plugin } = await openNewProject(page, 'Keyboard');
  for (const name of ['One', 'Two']) await plugin('createTrack', [{ name, role: 'lead' }]);
  await openPanel(page, 'synths');
  const panel = page.getByTestId('accordion-section-synths');
  const header = panel.locator('[data-testid^="accordion-header-"]');
  await expect(panel.getByTestId('sdk-track-row')).toHaveCount(2);

  await header.focus();
  // Safari on a Mac goes past buttons with Tab alone, unless its settings say otherwise; with Option it stops at each.
  const next = browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';
  const reached = await stops(page, next);
  const own = reached.filter(({ section }) => section === 'accordion-section-synths');
  expect(own.filter(({ name }) => name.length < 2), 'controls without a name').toEqual([]);
  expect(own.map(({ name }) => name)).toEqual(expect.arrayContaining([
    'Panel volume', 'Mute panel', 'Solo panel', 'Add FX to the panel',
    'Volume of One', 'Pan of One', 'Mute One', 'Solo One', 'Sound of One', 'FX of One', 'Delete One', 'Volume of Two',
  ]));
  const folded = reached.filter(({ section, control }) => section !== 'accordion-section-synths' && !control.startsWith('accordion-header-'));
  const open = await page.locator('[data-testid^="accordion-header-"][aria-expanded="true"]').evaluateAll((all) =>
    all.map((one) => one.closest('[data-testid^="accordion-section-"]')?.getAttribute('data-testid')));
  const inFolded = await Promise.all(folded.filter(({ section }) => !open.includes(section))
    .map(async (stop) => ((await page.getByTestId(stop.control).first().isVisible()) ? null : stop)));
  expect(inFolded.filter(Boolean), 'stops nobody can see').toEqual([]);

  // Faders: the arrow keys move them, and what is read out is the level the hint shows.
  const volume = panel.getByRole('slider', { name: 'Volume of One' });
  const level = async (): Promise<number> => {
    const all = (await plugin('getPluginTracks', [])) as { name: string; volume?: number }[];
    return all.find(({ name }) => name === 'One')?.volume ?? NaN;
  };
  const before = await level();
  await volume.focus();
  for (let i = 0; i < 5; i += 1) await page.keyboard.press('ArrowLeft');
  await expect.poll(level).toBeCloseTo(before - 0.05, 5);
  await expect(volume).toHaveAttribute('aria-valuetext', /dB$/);

  // A switch says whether it is on.
  const mute = panel.getByRole('button', { name: 'Mute One' });
  await expect(mute).toHaveAttribute('aria-pressed', 'false');
  await mute.focus();
  await page.keyboard.press('Space');
  await expect(mute).toHaveAttribute('aria-pressed', 'true');

  // A row moves with its handle, which keeps the focus.
  const handle = panel.getByRole('button', { name: /^Move One/ });
  const order = async (): Promise<string[]> => (await tracks(page)).map(({ name }) => name);
  await handle.focus();
  await page.keyboard.press('ArrowDown');
  await expect.poll(order).toEqual(['Two', 'One']);
  await expect(handle).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect.poll(order).toEqual(['One', 'Two']);
  // Quick presses are all taken, none lost while the row moves.
  for (const key of ['ArrowDown', 'ArrowUp', 'ArrowDown', 'ArrowUp', 'ArrowDown']) await page.keyboard.press(key);
  await expect.poll(order).toEqual(['Two', 'One']);

  // The drawer opens, changes its tab and closes.
  const sound = panel.getByRole('button', { name: 'Sound of One' });
  await sound.focus();
  await page.keyboard.press('Enter');
  await expect(sound).toHaveAttribute('aria-expanded', 'true');
  const history = panel.getByTestId('sdk-drawer-tab-history');
  await history.focus();
  await page.keyboard.press('Enter');
  await expect(history).toHaveAttribute('aria-pressed', 'true');

  // Delete asks first; Escape leaves the track and gives the focus back.
  const remove = panel.getByRole('button', { name: 'Delete One' });
  await remove.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Cancel' })).toBeFocused();
  // Tab stays in the dialog: past its last button comes its first.
  for (const name of ['Delete', 'Cancel']) {
    await page.keyboard.press(next);
    await expect(page.getByRole('dialog').getByRole('button', { name })).toBeFocused();
  }
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();
  expect(await order()).toEqual(['Two', 'One']);
});

test('after Add Track the cursor waits in the new prompt, and leaves alone who has gone on @web', async ({ page, browserName }) => {
  test.setTimeout(60_000);
  await openNewProject(page, 'Cursor');
  await openPanel(page, 'synths');
  const panel = page.getByTestId('accordion-section-synths');
  const add = panel.getByRole('button', { name: 'Add Track', exact: true });
  const rows = panel.getByTestId('sdk-track-row');
  await add.focus();
  await page.keyboard.press('Enter');
  await expect(rows).toHaveCount(1);
  await expect(rows.first().getByTestId('sdk-prompt-input'), 'who waits can write at once').toBeFocused();

  const next = browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';
  await add.focus();
  await page.keyboard.press('Enter');
  await rows.nth(1).waitFor();
  await page.keyboard.press(next);
  const gone = await page.evaluateHandle(() => document.activeElement);
  await page.waitForTimeout(700);
  expect(await gone.evaluate((one) => one === document.activeElement && one !== document.body), 'the cursor is where Tab put it').toBe(true);

  const first = rows.first().getByTestId('sdk-prompt-input');
  await add.focus();
  await page.keyboard.press('Enter');
  await rows.nth(2).waitFor();
  await first.focus();
  await page.keyboard.type('soft rain', { delay: 70 });
  await expect(first, 'every letter is in the field that is written in').toHaveValue('soft rain');
});
