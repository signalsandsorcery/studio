/** A first song from the start screen to the exported file: on a phone, on a tablet, and with the keyboard alone. */
import { readFile } from 'fs/promises';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { decodeSamples, parseWavHeader } from '../../src/shared/audio/loop-wav';
import { apiReady, showStage, SYNTH, tracks } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { listenAtSpeakers, loudest } from './helpers/speakers';

type Busy = {
  release: () => void;
  electronAPI: {
    pluginHost: { invoke: (plugin: string, method: string, ...rest: unknown[]) => Promise<unknown> };
    projectBinding: { saveTempo(bpm: number): Promise<unknown> };
    undo: { undo(): Promise<unknown> };
  };
};

/** The start screen, as somebody sees it who was never here before. */
async function firstVisit(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __E2E_TEST_MODE__: boolean }).__E2E_TEST_MODE__ = true;
    // Each change in how many rows, open drawers and note grids the page shows, and when.
    const shown: string[] = [];
    Object.assign(window, { shown });
    let last = '';
    new MutationObserver(() => {
      const count = (id: string): number => document.querySelectorAll(`[data-testid="${id}"]`).length;
      const now = `rows ${count('sdk-track-row-wrapper')}, drawers ${count('sdk-track-drawer')}, grids ${count('sdk-pr-grid')}`;
      if (now !== last) shown.push(`${Math.round(performance.now())} ms: ${last = now}`);
    }).observe(document, { childList: true, subtree: true });
  });
  await listenAtSpeakers(page);
  await page.reload();
  await apiReady(page);
}

/** Waits for a part of the drawer. When it is not there: was the drawer never open, or did it close by itself? */
async function inDrawer(page: Page, part: Locator): Promise<Locator> {
  await expect(part).toBeVisible({ timeout: 15_000 }).catch(async (error: Error) => {
    const shown = await page.evaluate(() => (window as unknown as { shown: string[] }).shown);
    throw new Error(`The page showed: ${shown.join(' | ')}.\n${error.message}`);
  });
  return part;
}

/** The steps of a first song. `press` is how this musician uses a control. */
async function firstSong(page: Page, press: (control: Locator) => Promise<void>, draw: (grid: Locator) => Promise<void>, look: (step: string) => Promise<void>): Promise<void> {
  await look('start');
  const description = page.locator('[data-testid="contract-description-input"], [placeholder^="Describe your scene"]').first();
  await press(description);
  await page.keyboard.type('Warm lofi');
  await page.keyboard.press('Enter');

  const synths = page.getByTestId('accordion-section-synths');
  await expect(page.getByTestId('chord-display'), 'the scene is described').toBeVisible({ timeout: 20_000 });
  await showStage(page, 'synths');
  await press(synths.locator('button:visible', { hasText: /\badd\b/i }).first());
  const row = synths.getByTestId('sdk-track-row-wrapper').first();
  const phone = await page.getByTestId('mobile-stage-tab-synths').isVisible();
  await expect(row).toBeVisible().catch(async (error: Error) => {
    // Made and not shown, or never made? And what does the page say?
    const said = await page.getByTestId('browser-toast-item').allTextContents().catch(() => []);
    throw new Error(`No row. Tracks in the song: ${(await tracks(page)).length}. On the page: ${said.join(' | ') || 'no message'}.\n${error.message}`);
  });
  await look('track');
  if (phone) {
    // A phone asks for the words first, and then shows the part, which opens at a tap.
    await synths.getByTestId('sdk-prompt-input').first().fill('round and slow');
    await press(synths.getByTestId('sdk-generate-button').first());
    await expect(row.getByTestId('sdk-mobile-expand-track')).toBeVisible({ timeout: 20_000 });
    await look('part');
    await press(row.getByTestId('sdk-mobile-expand-track'));
    await expect(row.getByTestId('sdk-plugin-button')).toBeVisible();
    await look('the sound of a part'); // a phone has no piano roll
  } else {
    await press(row.getByRole('button', { name: /^Sound of/ }));
    await press(await inDrawer(page, row.getByTestId('sdk-drawer-tab-edit')));
    await look('editor');
    const count = async (): Promise<number> => parseInt(await row.getByTestId('sdk-pr-note-count').innerText(), 10);
    const before = await count();
    expect(before).toBe(0);
    await draw(await inDrawer(page, row.getByTestId('sdk-pr-grid')));
    await expect.poll(count).toBe(before + 1);
  }
  await expect.poll(async () => (await tracks(page)).length).toBe(1);

  const play = page.getByTestId('deck-play-button');
  await press(play);
  await expect.poll(async () => (await loudest(page, 500))[0], { message: 'the note is heard', timeout: 20_000 }).toBeGreaterThan(-50);
  await press(play);

  await press(phone ? page.getByTestId('mobile-transitions-btn') : page.getByRole('button', { name: 'Show arranger' }));
  const open = page.locator('button[data-testid="arrangement-export"]');
  await expect(open).toBeEnabled({ timeout: 20_000 });
  await look('arranger');
  // On a narrow page Export is behind the button for more.
  const more = page.getByTestId('arrangement-more');
  if (await more.isVisible()) {
    await press(more);
    await look('more of the Arranger');
  }
  await press(open);
  const start = page.getByTestId('export-start');
  await expect(start).toBeEnabled();
  await look('export');
  await page.getByTestId('export-master').uncheck();
  await page.getByTestId('export-song').uncheck();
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
      const beside = (): Promise<string[]> => page.evaluate(() => [...document.querySelectorAll('button, input, select, textarea, [role="slider"]')]
        .filter((one) => (one as HTMLElement).checkVisibility({ visibilityProperty: true }) && !one.closest('[data-testid="arrangement-timeline"], .overflow-x-auto'))
        .map((one) => ({ one, box: one.getBoundingClientRect() }))
        .filter(({ box }) => box.width > 0 && (box.left < -1 || box.right > innerWidth + 1))
        .map(({ one, box }) => `${one.getAttribute('data-testid') ?? one.textContent}: ${Math.round(box.left)} to ${Math.round(box.right)}`));
      // A notice slides in from beside the window; what stays there is a fault.
      await expect.poll(beside, { message: `controls beside the window: ${step}`, timeout: 3_000 }).toEqual([]);
      const cut = await page.locator('[data-testid^="accordion-header-"]').evaluateAll((all) => all
        .filter((one) => (one as HTMLElement).checkVisibility({ visibilityProperty: true }) && one.scrollWidth > one.clientWidth + 1).map((one) => one.textContent));
      expect(cut, `panel names cut off: ${step}`).toEqual([]);
    };
    await firstSong(page, (control) => control.click(), async (grid) => {
      await grid.locator('xpath=../..').click({ position: { x: 100, y: 60 } }); // waits until the panel stands still
    }, look);
  });
}

test('first song: a track added while the panel loads keeps its row @web', async ({ page }) => {
  await firstVisit(page);
  await openNewProject(page, 'Busy panel');
  const synths = page.getByTestId('accordion-section-synths');
  await expect(synths.getByRole('button', { name: 'Import Track' })).toBeEnabled();
  // An Undo lets the panel load again. That load has read the list of tracks, and waits for the rest.
  await page.evaluate(async (synth) => {
    const { electronAPI: api } = window as unknown as Busy;
    const real = api.pluginHost.invoke;
    await api.projectBinding.saveTempo(97);
    await new Promise<void>((resolve) => {
      api.pluginHost.invoke = async (plugin, method, ...rest) => {
        const answer = await real(plugin, method, ...rest);
        if (plugin === synth && method === 'getAllSceneData' && api.pluginHost.invoke !== real) {
          api.pluginHost.invoke = real;
          await new Promise<void>((release) => { Object.assign(window, { release }); resolve(); });
        }
        return answer;
      };
      void api.undo.undo();
    });
  }, SYNTH);
  await synths.getByRole('button', { name: 'Add Track', exact: true }).click();
  const row = synths.getByTestId('sdk-track-row-wrapper');
  await expect(row).toHaveCount(1);
  // The load ends within one picture, so its list is seen before the panel's next load could mend it.
  const after = await page.evaluate(async () => {
    (window as unknown as Busy).release();
    const seen: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => { requestAnimationFrame(resolve); });
      seen.push(document.querySelectorAll('[data-testid="sdk-track-row-wrapper"]').length);
    }
    return seen;
  });
  expect(after, 'the row stays').toEqual(Array(10).fill(1));
});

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
