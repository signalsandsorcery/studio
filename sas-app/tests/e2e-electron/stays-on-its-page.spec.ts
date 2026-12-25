import type { ElectronApplication, Page } from '@playwright/test';
import { apiReady } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';

/** The window of Studio shows Studio: whatever would lead it away leaves it there. A web address goes to the browser, for which a list stands in here. */

const browser = (app: ElectronApplication): Promise<string[]> => app.evaluate(() => (globalThis as unknown as { went: string[] }).went);
const click = (page: Page, href: string, target?: string): Promise<void> => page.evaluate(([to, where]) => {
  const link = document.body.appendChild(Object.assign(document.createElement('a'), { href: to, textContent: 'A link', target: where ?? '' }));
  link.click();
  link.remove();
}, [href, target] as const);

test.describe('The window of Studio in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('a link, a script or a dropped link does not lead it away; a web address opens in the browser, a program does not', async ({ page, electronApp }) => {
    await electronApp.evaluate(({ shell }) => {
      const went: string[] = (globalThis as unknown as { went: string[] }).went = [];
      shell.openExternal = async (address: string) => { went.push(address); };
    });
    await page.evaluate(() => { (window as unknown as { stayed: boolean }).stayed = true; });
    const home = page.url();
    const ways: [string, (address: string) => Promise<unknown>][] = [
      ['a link without a target', address => click(page, address)],
      ['a link for a new window', address => click(page, address, '_blank')],
      ['window.open', address => page.evaluate(to => { window.open(to); }, address)],
      ['a script', address => page.evaluate(to => { window.location.href = to; }, address)],
      ['a script in a frame', address => page.evaluate(to => {
        const frame = document.body.appendChild(document.createElement('iframe'));
        frame.contentWindow!.parent.location.assign(to);
        frame.remove();
      }, address)],
    ];
    const wanted: string[] = [];
    for (const [i, [what, go]] of ways.entries()) {
      wanted.push(`https://example.invalid/${i}`);
      await go(wanted[i]!);
      await expect.poll(() => browser(electronApp), what).toEqual(wanted);
      await go('file:///System/Applications/Calculator.app');
      await go('data:text/html,<title>Elsewhere</title>');
    }
    const cdp = await page.context().newCDPSession(page);
    const dropped = { items: [{ mimeType: 'text/uri-list', data: 'https://example.invalid/dropped' }], files: [], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const) await cdp.send('Input.dispatchDragEvent', { type, x: 300, y: 300, data: dropped });
    await page.waitForTimeout(1000);
    expect(await browser(electronApp), 'nothing else was opened').toEqual(wanted);
    expect([page.url(), await page.evaluate(() => (window as unknown as { stayed?: boolean }).stayed)], 'the same page, never loaded again').toEqual([home, true]);

    // Studio's own page may be loaded again.
    await page.evaluate(() => { window.location.reload(); });
    await expect.poll(() => page.evaluate(() => (window as unknown as { stayed?: boolean }).stayed).catch(() => true)).toBeUndefined();
    await apiReady(page);
  });
});
