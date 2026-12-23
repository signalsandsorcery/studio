import { expect, type Page } from '@playwright/test';
import { openPanel, rows, tracks } from './studio-page';

/** How one host makes a track of the active scene and opens the same project again. */
export interface OrderHost {
  create(name: string): Promise<string>;
  reload(): Promise<void>;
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
  await row.nth(2).getByTestId('sdk-drag-handle').dragTo(row.nth(0));
  await expect.poll(shown, 'the dragged row is first').toEqual(['Three', 'One', 'Two']);
  await expect.poll(listed, 'the order is saved').toEqual(['Three', 'One', 'Two']);

  await host.reload();
  await expect.poll(shown, 'the order is still there after a reload').toEqual(['Three', 'One', 'Two']);
}
