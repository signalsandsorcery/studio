import { expect, type Page } from '@playwright/test';
import { openPanel, rows, tracks } from './studio-page';

/** How one host makes a track of the active scene and opens the same project again. */
export interface OrderHost {
  create(name: string): Promise<string>;
  reload(): Promise<void>;
}

/** What the page sees of a drag, in order, each with the row it was on: a red run then tells whether the drag began at all. */
async function watchDrag(page: Page): Promise<() => Promise<string>> {
  await page.evaluate(() => {
    const seen: string[] = (window as unknown as { dragSeen: string[] }).dragSeen = [];
    for (const type of ['pointerdown', 'dragstart', 'dragenter', 'drop', 'dragend', 'pointerup', 'pointercancel']) {
      window.addEventListener(type, ({ target }) => {
        const row = target instanceof Element ? target.closest('[data-testid="sdk-track-row-wrapper"]') : null;
        const at = row ? `row ${[...document.querySelectorAll('[data-testid="sdk-track-row-wrapper"]')].indexOf(row) + 1}` : 'no row';
        if (seen.at(-1) !== `${type} on ${at}`) seen.push(`${type} on ${at}`);
      }, true);
    }
  });
  return () => page.evaluate(() => (window as unknown as { dragSeen: string[] }).dragSeen.join(', ') || 'nothing');
}

/**
 * Start from a new project with one empty scene. The musician drags the last row's grip onto the first row: the rows
 * and the panel's track list agree on the new order, and it is still there after a reload.
 */
export async function exerciseTrackOrder(page: Page, host: OrderHost) {
  for (const name of ['One', 'Two', 'Three']) await host.create(name);
  const shown = async () => (await rows(page)).map(row => row.name);
  const listed = async () => (await tracks(page)).map(track => track.name);
  await expect.poll(shown, 'three rows, in the order they were made').toEqual(['One', 'Two', 'Three']);

  await openPanel(page, 'synths');
  const row = page.getByTestId('sdk-track-row-wrapper');
  // Playwright scrolls to each end of a drag by itself, to the second one with the button already down: the grip is then no
  // longer where the press was, and Chrome begins no drag. So both rows are in view before the press.
  await row.nth(2).scrollIntoViewIfNeeded();
  await row.nth(0).scrollIntoViewIfNeeded();
  const seen = await watchDrag(page);
  await row.nth(2).getByTestId('sdk-drag-handle').dragTo(row.nth(0));
  await expect.poll(shown, `the dragged row is first; the page saw: ${await seen()}`).toEqual(['Three', 'One', 'Two']);
  await expect.poll(listed, 'the order is saved').toEqual(['Three', 'One', 'Two']);

  await host.reload();
  await expect.poll(shown, 'the order is still there after a reload').toEqual(['Three', 'One', 'Two']);
}
