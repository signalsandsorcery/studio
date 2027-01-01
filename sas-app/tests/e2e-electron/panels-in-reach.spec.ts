import { reachAPanel } from '../flows/panels-in-reach';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { tool } from './tones';

/** The page's own test of the same name, in the window as it opens. */
test.describe('Panels beside the open arranger, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('a panel is scrolled to, opened and used', async ({ page, electronApp }, info) => {
    test.setTimeout(90_000);
    const { size: [width, height], screen } = await electronApp.evaluate(({ BrowserWindow, screen }) => ({ size: BrowserWindow.getAllWindows()[0]!.getContentSize() as [number, number], screen: screen.getPrimaryDisplay().workArea }));
    // A scaled screen rounds by a few points.
    expect(Math.abs(width - Math.min(1525, screen.width)), `${width} on ${JSON.stringify(screen)}`).toBeLessThanOrEqual(4);
    expect(Math.abs(height - Math.min(960, screen.height)), `${height} on ${JSON.stringify(screen)}`).toBeLessThanOrEqual(4);
    // Setting a scene's length clears its chords, and without chords no panel opens.
    await arrangeSong(page, (name) => info.outputPath(name), ['A', 'B'], 'page', async () => {
      await tool(page, 'set_musical_context', { key: 'C major', chords: 'C - F' });
    });
    await reachAPanel(page);
  });
});
