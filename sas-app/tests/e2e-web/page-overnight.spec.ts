/**
 * A tab that was left open over night. The browser stops such a page, and lets it go on when the musician is back: the song is as
 * it was, plays in time, takes edits, and learns what another tab did in the meantime.
 */
import type { CDPSession, Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { apiReady } from '../flows/studio-page';
import { launchStudio } from './helpers/studio-harness';
import { openNewProject } from './helpers/page-host';
import { listenAtSpeakers, loudest } from './helpers/speakers';

const SYNTH = '@signalsandsorcery/synth-generator';
const ASLEEP_MS = 8000;

/**
 * Not Chrome's own freezing: it does that to hidden pages alone, and a test's page is never hidden. The debugger stops the page at
 * its next step instead, which rests the same things: timers, events and answers. The sound's own thread goes on.
 */
async function stop(browser: CDPSession): Promise<void> {
  await browser.send('Debugger.enable');
  const stopped = new Promise<void>((resolve) => { browser.once('Debugger.paused', () => resolve()); });
  await browser.send('Debugger.pause');
  await stopped;
}
async function goOn(browser: CDPSession): Promise<void> {
  await browser.send('Debugger.resume');
  await browser.send('Debugger.disable');
}

/** The page's timers, events and answers rest until `wake`. Only Chrome can be asked for that. */
async function sleep(page: Page): Promise<{ wake(): Promise<void> }> {
  const browser = await page.context().newCDPSession(page);
  await page.evaluate(() => {
    let last = performance.now();
    const pause = { longest: 0 };
    Object.assign(window, { sasPause: pause });
    setInterval(() => { const now = performance.now(); pause.longest = Math.max(pause.longest, now - last); last = now; }, 50);
  });
  await stop(browser);
  return { wake: async () => {
    await goOn(browser);
    await expect.poll(() => page.evaluate(() => (window as unknown as { sasPause: { longest: number } }).sasPause.longest),
      { message: 'the page did stop' }).toBeGreaterThan(1500);
  } };
}
const rest = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
const add = (page: Page, name: string): Promise<string> => page.evaluate(([plugin, track]) => window.electronAPI.pluginHost
  .invoke(plugin, 'createTrack', [{ name: track }]).then(() => 'saved', (error: Error) => error.message), [SYNTH, name]);
const names = (page: Page): Promise<string[]> => page.evaluate(async (plugin) => (await window.electronAPI.pluginHost
  .invoke(plugin, 'getPluginTracks', []) as { name: string }[]).map((track) => track.name), SYNTH);

test.beforeEach(({ browserName }) => { test.skip(['webkit', 'firefox'].includes(browserName), 'Only Chrome stops a page on request'); });

test('overnight: a page that was stopped while it played goes on in time and takes edits @web', async ({ page }) => {
  test.setTimeout(90_000);
  await listenAtSpeakers(page);
  const { plugin } = await openNewProject(page, 'Overnight');
  const { id } = await plugin<{ id: string }>('createTrack', [{ name: 'Low' }]);
  await plugin('writeMidiClip', [id, { notes: [{ pitch: 45, velocity: 110, startBeat: 0, durationBeats: 16 }] }]);
  const phase = (): Promise<number> => page.evaluate(async () => (await window.electronAPI.deck.getPhase('loop-a')).data!.phase as number);
  await page.evaluate(() => window.electronAPI.deck.play('loop-a'));
  await page.waitForTimeout(500);
  const [before] = await loudest(page, 1500);
  expect(before).toBeGreaterThan(-40);

  const { wake } = await sleep(page);
  await rest(ASLEEP_MS);
  await wake();

  await page.waitForTimeout(500);
  expect(Math.abs((await loudest(page, 1500))[0] - before)).toBeLessThan(1);
  const [first, at] = [await phase(), Date.now()];
  await page.waitForTimeout(1000);
  // Four bars of 4/4 at 120 are eight seconds: the playhead goes round in that time, not faster and not twice.
  const moved = (((await phase()) - first) % 1 + 1) % 1;
  expect(Math.abs(moved * 8000 - (Date.now() - at))).toBeLessThan(250);
  expect(await add(page, 'Morning')).toBe('saved');
  await page.evaluate(() => window.electronAPI.deck.stop('loop-a'));
  await page.waitForTimeout(1500);
  expect((await loudest(page, 500))[0]).toBeLessThan(-80);
});

test('overnight: an edit that was being saved when the page was stopped is saved once @web', async ({ page }) => {
  test.setTimeout(90_000);
  await openNewProject(page, 'Overnight');
  const browser = await page.context().newCDPSession(page);
  // Asked for in the same moment, so the page is stopped before the edit has its answer.
  const saved = page.evaluate(async (plugin) => {
    const { electronAPI } = window;
    await Promise.all([1, 2, 3].map((n) => electronAPI.pluginHost.invoke(plugin, 'createTrack', [{ name: `Late ${n}` }])));
  }, SYNTH);
  await stop(browser);
  await rest(ASLEEP_MS);
  await goOn(browser);
  await saved;
  expect((await names(page)).sort()).toEqual(['Late 1', 'Late 2', 'Late 3']);
  await page.reload();
  await apiReady(page);
  await expect.poll(async () => (await names(page).catch(() => [])).sort()).toEqual(['Late 1', 'Late 2', 'Late 3']);
});

test('overnight: a stopped page learns what another tab changed before it takes an edit @web', async ({ webContext }) => {
  test.setTimeout(90_000);
  const first = await webContext.newPage();
  await launchStudio(first, { e2eTestMode: true });
  expect(await add(first, 'Evening')).toBe('saved');
  const { wake } = await sleep(first);
  const second = await webContext.newPage();
  await launchStudio(second, { e2eTestMode: true });
  expect(await add(second, 'Night')).toBe('saved');
  await rest(2000);
  await first.bringToFront();
  await wake();
  await expect(first.getByTestId('other-tab-notice')).toContainText('This project changed in another tab');
  expect(await add(first, 'Lost')).toContain('changed in another tab');
  await first.getByTestId('other-tab-notice').getByRole('button', { name: 'Load the latest' }).click();
  await expect.poll(() => names(first).catch(() => [])).toEqual(['Evening', 'Night']);
  expect(await add(first, 'Morning')).toBe('saved');
});
