import { existsSync, readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { MAC } from './this-computer';
import { allow, compose, heard, PARTS, play, tool } from './tones';

type Api = { electronAPI: {
  logging: { getPath(): Promise<string>; clear(): Promise<unknown> };
  setup: { restartAudioEngine(): Promise<{ status?: string; error?: string }>; checkAudioEngine(): Promise<{ pid?: number; running?: boolean }> };
} };
const engine = (page: Page) => page.evaluate(() => (window as unknown as Api).electronAPI.setup.checkAudioEngine());

test.describe('What keeps the app in order, by tools and by the window', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);

  for (const by of ['tool', 'window']) test(`an engine restarted by the ${by} is another one and plays the same song`, async ({ page }, info) => {
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await play(page);
    const before = (await heard(page)).level;
    expect(before).toBeGreaterThan(-40);
    await play(page);
    const { pid } = await engine(page);
    expect(pid).toBeTruthy();
    if (by === 'tool') await tool(page, 'audio_engine_restart', {});
    else expect(await page.evaluate(() => (window as unknown as Api).electronAPI.setup.restartAudioEngine())).toMatchObject({ status: 'running' });
    const now = await engine(page);
    expect(now.running).toBe(true);
    expect(now.pid).not.toBe(pid);
    await expect(page.getByTestId('deck-play-button').first()).toBeEnabled({ timeout: 20_000 });
    await play(page);
    expect(Math.abs((await heard(page)).level - before), 'as loud as before').toBeLessThan(1);
  });

  test('the log is emptied, and the bundle for a fault report is one zip file', async ({ page, electronApp }) => {
    await allow(electronApp);
    const log = await page.evaluate(() => (window as unknown as Api).electronAPI.logging.getPath());
    const first = readFileSync(log, 'utf8').split('\n', 1)[0]!;
    expect(first.length).toBeGreaterThan(20);
    await tool(page, 'logs_clear', {});
    expect(readFileSync(log, 'utf8')).not.toContain(first);
    const next = readFileSync(log, 'utf8').split('\n', 1)[0]!;
    await page.evaluate(() => (window as unknown as Api).electronAPI.logging.clear());
    if (next.length > 20) expect(readFileSync(log, 'utf8'), 'emptied by the window').not.toContain(next);
    if (!MAC && process.env.SAS_CORE_LAB === '1') return; // an engine built for tests keeps its logs in its own folder here, and a bundle without logs is refused
    const { path } = await tool(page, 'diagnostics_save_bundle', {}) as { path: string };
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path).subarray(0, 2).toString()).toBe('PK');
  });

  test('Studio goes on when nobody reads what it prints any more', async ({ page, electronApp }) => {
    const app = electronApp.process();
    for (const pipe of [app.stdout, app.stderr]) pipe?.destroy(); // as when the program that started Studio ends
    await electronApp.evaluate(() => { console.log('nobody reads this'); console.error('nor this'); });
    await page.waitForTimeout(2_000);
    const busy = await electronApp.evaluate(async () => {
      const from = process.cpuUsage(), began = performance.now();
      await new Promise(resolve => setTimeout(resolve, 3_000));
      const { user, system } = process.cpuUsage(from);
      return (user + system) / 1000 / (performance.now() - began);
    });
    console.log('MEASURED', busy);
    expect(busy, 'of one processor').toBeLessThan(0.5);
    const { path } = await page.evaluate(() => (window as unknown as Api).electronAPI.logging.getPath().then(path => ({ path })));
    expect(readFileSync(path, 'utf8'), 'the log has it all the same').toContain('nobody reads this');
  });
});
