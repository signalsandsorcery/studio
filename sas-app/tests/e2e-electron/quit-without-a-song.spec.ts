import { expect, test } from './fixtures/electron-fixture';
import { apiReady } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { processes } from './this-computer';

/** Quit from the first page: with no song open there is nothing to save and no plug-in to wait for. */

type Studio = { electronAPI: { binding: { getState(): Promise<{ boundProject?: unknown }> } } };
const running = (pid: number): boolean => { try { return process.kill(pid, 0); } catch { return false; } };

test.describe('Quit without a song, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  for (const [when, seconds] of [['as soon as the page is there', 0], ['five seconds later', 5]] as const) {
    test(`${when}: Studio is gone within two seconds, and nothing of it is left`, async ({ page, electronApp }) => {
      await apiReady(page);
      expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.getState())).boundProject ?? null).toBeNull();
      await page.waitForTimeout(seconds * 1000);
      const all = processes(electronApp.process().pid!).map(({ pid }) => pid);
      expect(all.length, 'the app, its window and its engine').toBeGreaterThan(2);
      const from = Date.now();
      await Promise.all([electronApp.waitForEvent('close', { timeout: 40_000 }), electronApp.evaluate(({ app }) => { setTimeout(() => app.quit(), 0); })]);
      const took = Date.now() - from;
      console.log('MEASURED quit', took, 'ms,', all.length, 'processes');
      await expect.poll(() => all.filter(running), { message: 'what still runs', timeout: 2_000 }).toEqual([]);
      expect(took, 'ms from Quit to the end').toBeLessThan(2_000);
    });
  }
});
