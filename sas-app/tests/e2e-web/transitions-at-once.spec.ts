/**
 * Several transitions at the same time: each row has its own spinner, the others can be pressed meanwhile, and one button asks for
 * all ways. On a wide page and on a phone of 360 by 800. The service is this test's own, and answers when the test lets it.
 */
import { devices, type Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { makeTransition } from './helpers/pretended-services';
import { launchStudio } from './helpers/studio-harness';

const SYNTH = '@signalsandsorcery/synth-generator';
type Lab = { electronAPI: {
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string): Promise<unknown> };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { activeSceneId: string } }>;
    createScene(name: string): Promise<{ success: boolean; sceneId: string }>;
  };
} };

/** Takes every request at once and answers none of them before `answer` is called. */
async function heldService(page: Page) {
  const waiting: (() => void)[] = [];
  const seen = { kinds: [] as string[], most: 0, now: 0 };
  let held = true;
  await page.route(/\/v1\/lyria\/transitions$/, async (route) => {
    seen.now += 1;
    seen.most = Math.max(seen.most, seen.now);
    if (held) await new Promise<void>((resolve) => { waiting.push(resolve); });
    seen.now -= 1;
    seen.kinds.push((await makeTransition(route)).request.type);
  });
  return {
    seen, waiting,
    answer: (): void => { waiting.shift()?.(); },
    hold: (): void => { held = true; },
    letGo: (): void => { held = false; waiting.splice(0).forEach((go) => go()); },
  };
}

/** Three scenes with a few notes each: six ways between them. */
async function compose(page: Page, url: string, viewport?: { width: number; height: number }): Promise<void> {
  await page.addInitScript(() => { Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' }); });
  await page.route(/\/v1\/me$/, (route) => route.fulfill({ json: { id: 'tester', plan: 'free' } }));
  await page.route(/\/v1\/studio\/projects(\/|\?|$)/, (route) => route.fulfill({ json: { projects: [] } }));
  await launchStudio(page, { url, e2eTestMode: true, ...(viewport ? { viewport } : {}) });
  await page.evaluate(async (synth) => {
    const { pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    const scenes = [(await projectBinding.getCurrentProject()).project.activeSceneId];
    for (const name of ['Drop', 'Outro']) scenes.push((await projectBinding.createScene(name)).sceneId);
    for (const [index, scene] of scenes.entries()) {
      const { id } = await pluginHost.invoke(synth, 'createTrack', [{ name: 'Low', meta: { presetId: 'bass-sub-sine' } }], scene) as { id: string };
      await pluginHost.invoke(synth, 'writeMidiClip', [id, { notes: [0, 4, 8, 12].map((startBeat) => ({ pitch: 40 + 3 * index, velocity: 110, startBeat, durationBeats: 2 })) }], scene);
    }
  }, SYNTH);
  if (viewport) {
    // The cursor in a field that nobody touched would open the phone's keyboard over this button.
    await expect(page.getByTestId('contract-description-input')).not.toBeFocused();
    await page.getByTestId('mobile-footer-transitions-btn').tap();
  }
  else {
    const open = page.getByRole('button', { name: 'Show arranger' });
    await expect(open.or(page.getByTestId('arrangement-pane')).first()).toBeVisible();
    if (await open.isVisible()) await open.click();
  }
  await expect(page.getByTestId('transition-pair')).toHaveCount(6, { timeout: 20_000 });
}

async function severalAtOnce(page: Page, url: string, shot: (name: string) => string, viewport?: { width: number; height: number }): Promise<void> {
  const service = await heldService(page);
  await compose(page, url, viewport);
  const press = (id: string, at?: number): Promise<void> => { const one = at === undefined ? page.getByTestId(id) : page.getByTestId('transition-pair').nth(at).getByTestId(id); return viewport ? one.tap() : one.click(); };
  const row = (at: number) => page.getByTestId('transition-pair').nth(at);
  const spinners = page.getByTestId('transition-spinner');
  const sounds = (at: number): Promise<number> => row(at).locator('audio').first().evaluate((one: HTMLAudioElement) => one.paused ? -1 : one.currentTime);
  const listen = (at: number): Promise<void> => { const one = row(at).getByTestId('transition-listen').first(); return viewport ? one.tap() : one.click(); };

  // One is pressed: the spinner is on its row, and only there.
  await press('transition-make', 0);
  await expect(row(0).getByTestId('transition-spinner')).toBeVisible();
  await expect(spinners).toHaveCount(1);
  await expect(row(0).getByTestId('transition-make')).toBeDisabled();
  await expect(row(0).getByTestId('transition-make'), 'its spinner is not dimmed').toHaveCSS('opacity', '1');
  await expect(row(1).getByTestId('transition-make')).toBeEnabled();
  await expect(row(1).getByTestId('transition-kind')).toBeEnabled();
  await expect(page.getByTestId('arrangement-publish')).toBeDisabled();
  await expect(page.getByTestId('arrangement-export')).toBeDisabled();

  // Another one is pressed while the first is being made, and both are with the service at the same time.
  await press('transition-make', 1);
  await expect(spinners).toHaveCount(2);
  await expect.poll(() => service.waiting.length, { timeout: 60_000 }).toBe(2);
  await page.screenshot({ path: shot('two-at-once.png') });
  service.answer();
  await expect(page.getByTestId('transition-made')).toHaveCount(1, { timeout: 60_000 });
  await expect(spinners).toHaveCount(1);
  await expect(page.getByTestId('arrangement-publish'), 'one is still being made').toBeDisabled();
  // The first is listened to while the second is being made, and plays on when that one is there.
  await listen(0);
  await expect.poll(() => sounds(0), 'the finished one is heard meanwhile').toBeGreaterThan(0.3);
  await expect(spinners, 'and the other one is still being made').toHaveCount(1);
  service.answer();
  await expect(page.getByTestId('transition-made')).toHaveCount(2, { timeout: 60_000 });
  const then = await sounds(0);
  expect(then, 'it was not stopped by the answer').toBeGreaterThan(0);
  await expect.poll(() => sounds(0)).toBeGreaterThan(then);
  await listen(0);
  await expect.poll(() => sounds(0), 'Stop').toBe(-1);
  await expect(spinners).toHaveCount(0);
  await expect(page.getByTestId('arrangement-publish')).toBeEnabled();

  // All of them, with one button. It asks first, and the service never has more than four.
  const before = service.seen.kinds.length;
  await row(2).getByTestId('transition-kind').selectOption('filter-sweep');
  await expect(page.getByTestId('transitions-generate-all')).toHaveText('Generate all (6)…');
  await expect(page.getByTestId('transitions-make-missing')).toHaveText('Make the 4 missing…');
  await press('transitions-generate-all');
  await expect(page.getByTestId('transitions-ask')).toContainText('Make 6? They use 6 of your account\'s transitions for the day. The older ones stay in the list.');
  await page.screenshot({ path: shot('asks-first.png') });
  await press('transitions-make-yes');
  await expect(spinners).toHaveCount(6);
  await expect.poll(() => service.waiting.length, { timeout: 60_000 }).toBe(4);
  // Also a row that is making another one itself.
  await listen(1);
  await expect.poll(() => sounds(1), 'heard while all six are being made').toBeGreaterThan(0.3);
  await listen(0);
  await expect.poll(() => sounds(0), 'another one instead').toBeGreaterThan(0.3);
  expect(await sounds(1), 'one at a time').toBe(-1);
  await expect(spinners).toHaveCount(6);
  await page.screenshot({ path: shot('all-at-once.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'nothing stands out at the side').toBeLessThanOrEqual(0);
  const tab = page.getByTestId('transitions-tab');
  expect(await tab.evaluate((one) => one.scrollWidth - one.clientWidth), 'nor inside the tab').toBeLessThanOrEqual(0);
  await listen(0);
  await expect.poll(() => sounds(0)).toBe(-1);
  service.letGo();
  await expect(page.getByTestId('transition-made')).toHaveCount(8, { timeout: 90_000 });
  await expect(spinners).toHaveCount(0);
  await expect(page.getByTestId('transitions-count')).toContainText('6 with a transition');
  await expect(page.getByTestId('transition-problem')).toHaveCount(0);
  expect(service.seen.most).toBe(4);
  expect(service.seen.kinds.slice(before)).toHaveLength(6);
  expect(service.seen.kinds.slice(before)).toContain('filter-sweep');

  // None was lost on the way to where they are kept.
  const kept = await page.evaluate(() => Object.keys(localStorage).filter((key) => key.includes('sas-transitions:')).map((key) => Object.values((JSON.parse(localStorage.getItem(key)!) as { pairs: Record<string, { all: unknown[] }> }).pairs).map(({ all }) => all.length)).flat());
  expect(kept.sort()).toEqual([1, 1, 1, 1, 2, 2]);

  // One of two is stopped in its row, and the other one is made.
  service.hold();
  await press('transition-make', 4);
  await press('transition-make', 5);
  await expect.poll(() => service.waiting.length, { timeout: 60_000 }).toBe(2);
  await press('transition-stop', 4);
  await expect(spinners).toHaveCount(1);
  await expect(row(5).getByTestId('transition-spinner')).toBeVisible();
  await press('transition-cancel');
  await expect(spinners).toHaveCount(0);
  await expect(page.getByTestId('transition-made')).toHaveCount(8);
}

test('transitions-at-once: each row has its own spinner, a second one is made meanwhile, and one button makes all @web', async ({ page, webLabUrl }, info) => {
  test.skip(Boolean(process.env.ANDROID_SERIAL), 'The Chrome of a phone has no page of this width.');
  test.setTimeout(300_000);
  await severalAtOnce(page, webLabUrl, (name) => info.outputPath(name));
});

test('transitions-at-once: the same on a phone of 360 by 800 @web @mobile', async ({ browser, webLabUrl }, info) => {
  test.setTimeout(300_000);
  const viewport = { width: 360, height: 800 };
  const context = await browser.newContext({ ...devices['Pixel 7'], viewport, serviceWorkers: 'block' });
  try {
    await severalAtOnce(await context.newPage(), webLabUrl, (name) => info.outputPath(name), viewport);
  } finally {
    await context.close();
  }
});
