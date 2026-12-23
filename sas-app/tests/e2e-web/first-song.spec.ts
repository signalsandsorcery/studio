/** A first song from the start screen to the exported file: on a phone, on a tablet, and with the keyboard alone. */
import { readFile } from 'fs/promises';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { decodeSamples, parseWavHeader } from '../../src/shared/audio/loop-wav';
import { apiReady, tracks } from '../flows/studio-page';
import { listenAtSpeakers, loudest } from './helpers/speakers';

/** The start screen, as somebody sees it who was never here before. */
async function firstVisit(page: Page): Promise<void> {
  await page.addInitScript(() => { (window as unknown as { __E2E_TEST_MODE__: boolean }).__E2E_TEST_MODE__ = true; });
  await listenAtSpeakers(page);
  await page.reload();
  await apiReady(page);
}

/** The steps of a first song. `press` is how this musician uses a control. */
async function firstSong(page: Page, press: (control: Locator) => Promise<void>, draw: (grid: Locator) => Promise<void>, look: (step: string) => Promise<void>): Promise<void> {
  await look('start');
  await press(page.getByRole('button', { name: '+ New Project' }));
  const description = page.locator('[data-testid="contract-description-input"], [placeholder^="Describe your scene"]').first();
  await press(description);
  await page.keyboard.type('Warm lofi');
  await page.keyboard.press('Enter');

  const synths = page.getByTestId('accordion-section-synths');
  // Until the description is saved, Add Track leads back to it; its neighbour is off until then.
  await expect(synths.getByRole('button', { name: 'Import Track' }), 'the scene is described').toBeEnabled({ timeout: 20_000 });
  await press(synths.getByRole('button', { name: 'Add Track', exact: true }));
  const row = synths.getByTestId('sdk-track-row-wrapper').first();
  await expect(row).toBeVisible();
  await look('track');
  await press(row.getByRole('button', { name: /^Sound of/ }));
  await press(row.getByTestId('sdk-drawer-tab-edit'));
  await look('editor');
  await draw(row.getByTestId('sdk-pr-grid'));
  await expect(row.getByTestId('sdk-pr-note-count')).toHaveText('1 note');
  await expect.poll(async () => (await tracks(page)).length).toBe(1);

  const play = page.getByTestId('deck-play-button');
  await press(play);
  await expect.poll(async () => (await loudest(page, 500))[0], { message: 'the note is heard', timeout: 20_000 }).toBeGreaterThan(-50);
  await press(play);

  await press(page.getByRole('button', { name: 'Show arranger' }));
  await press(page.getByTestId('arrangement-start'));
  const open = page.locator('button[data-testid="arrangement-export"]');
  await expect(open).toBeEnabled({ timeout: 20_000 });
  await look('arranger');
  await press(open);
  const start = page.getByTestId('export-start');
  await expect(start).toBeEnabled();
  await look('export');
  const saved = page.waitForEvent('download');
  await press(start);
  const wav = new Uint8Array(await readFile(await (await saved).path()));
  const fmt = parseWavHeader(wav);
  const samples = decodeSamples(wav.subarray(fmt.dataStart, fmt.dataStart + fmt.dataSize), fmt);
  expect(samples.reduce((most, x) => Math.max(most, Math.abs(x)), 0), 'the file holds the note').toBeGreaterThan(0.01);
}

for (const [name, width, height] of [['a small phone', 360, 800], ['a phone', 390, 844], ['a tablet', 820, 1180]] as const) {
  test(`first song: on ${name} every control is on the screen @web`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height });
    await firstVisit(page);
    /** Controls that begin or end beside the window, where no finger can reach them. */
    const look = async (step: string): Promise<void> => {
      const beside = await page.evaluate(() => [...document.querySelectorAll('button, input, select, textarea, [role="slider"]')]
        .filter((one) => (one as HTMLElement).checkVisibility({ visibilityProperty: true }) && !one.closest('[data-testid="arrangement-timeline"]'))
        .map((one) => ({ one, box: one.getBoundingClientRect() }))
        .filter(({ box }) => box.width > 0 && (box.left < -1 || box.right > innerWidth + 1))
        .map(({ one, box }) => `${one.getAttribute('data-testid') ?? one.textContent}: ${Math.round(box.left)} to ${Math.round(box.right)}`));
      expect(beside, `controls beside the window: ${step}`).toEqual([]);
      const cut = await page.locator('[data-testid^="accordion-header-"]').evaluateAll((all) => all
        .filter((one) => (one as HTMLElement).checkVisibility({ visibilityProperty: true }) && one.scrollWidth > one.clientWidth + 1).map((one) => one.textContent));
      expect(cut, `panel names cut off: ${step}`).toEqual([]);
    };
    await firstSong(page, (control) => control.click(), async (grid) => {
      const roll = grid.locator('xpath=../..');
      await roll.scrollIntoViewIfNeeded();
      const view = (await roll.boundingBox())!;
      await page.mouse.click(view.x + 100, view.y + 60);
    }, look);
  });
}

test('first song: with the keyboard alone @web', async ({ page, browserName }) => {
  test.setTimeout(120_000);
  await firstVisit(page);
  // Safari on a Mac goes past buttons with Tab alone, unless its settings say otherwise; with Option it stops at each.
  const next = browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';
  const reach = async (control: Locator): Promise<void> => {
    await expect(control).toBeVisible();
    const there = (): Promise<boolean> => control.evaluate((one) => one === document.activeElement);
    for (let i = 0; i < 150 && !(await there()); i += 1) await page.keyboard.press(next);
    expect(await there(), `Tab reaches ${String(control)}`).toBe(true);
  };
  await firstSong(page, async (control) => { await reach(control); await page.keyboard.press('Enter'); }, async (grid) => {
    await reach(grid);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
  }, async () => undefined);
});
