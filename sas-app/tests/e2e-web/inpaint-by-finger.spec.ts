/**
 * The transition that is proposed first, and the bar on which a made one is heard: on a wide page, and by finger on a phone of 412
 * by 915 and of 360 by 800. The service refuses what the real one refuses. In the Chrome of a device, playwright.android.config.ts.
 */
import { devices, type Locator, type Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { makeTransition } from './helpers/pretended-services';
import { launchStudio } from './helpers/studio-harness';

const SYNTH = '@signalsandsorcery/synth-generator';
type Lab = { electronAPI: {
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string): Promise<unknown> };
  deck: { setLoopBars(deck: string, bars: number): Promise<unknown> };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { activeSceneId: string } }>;
    createScene(name: string): Promise<{ sceneId: string }>;
    switchActiveScene(id: string): Promise<unknown>;
    saveSceneChordProgression(of: object): Promise<unknown>;
  };
} };

/** Two scenes of four bars, each with its own chords and a low sound. */
async function compose(page: Page): Promise<void> {
  await page.evaluate(async (synth) => {
    const { pluginHost, projectBinding, deck } = (window as unknown as Lab).electronAPI;
    const first = (await projectBinding.getCurrentProject()).project.activeSceneId;
    const second = (await projectBinding.createScene('Drop')).sceneId;
    // A chord for each beat, as the page stores them.
    for (const [sceneId, tonic, mode, chords, pitch] of [[first, 'C', 'major', ['C:maj', 'F:maj', 'G:maj', 'F:maj'], 48], [second, 'A', 'minor', ['A:min', 'G:maj', 'F:maj', 'G:maj'], 45]] as const) {
      await projectBinding.switchActiveScene(sceneId);
      await deck.setLoopBars('loop-a', 4);
      await projectBinding.saveSceneChordProgression({ sceneId, chordProgression: { key: { tonic, mode }, chords: chords.flatMap((chord) => [chord, chord, chord, chord]), barsPerChord: 4 } });
      const { id } = await pluginHost.invoke(synth, 'createTrack', [{ name: 'Low', meta: { presetId: 'bass-sub-sine' } }], sceneId) as { id: string };
      await pluginHost.invoke(synth, 'writeMidiClip', [id, { notes: [0, 4, 8, 12].map((startBeat) => ({ pitch, velocity: 110, startBeat, durationBeats: 3 })) }], sceneId);
    }
  }, SYNTH);
}

async function inpaint(page: Page, url: string, shot: (name: string) => string, viewport?: { width: number; height: number }): Promise<void> {
  const made: Awaited<ReturnType<typeof makeTransition>>[] = [];
  await page.addInitScript(() => { Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' }); });
  await page.route(/\/v1\/me$/, (route) => route.fulfill({ json: { id: 'tester', plan: 'free' } }));
  await page.route(/\/v1\/studio\/projects(\/|\?|$)/, (route) => route.fulfill({ json: { projects: [] } }));
  await page.route(/\/v1\/lyria\/transitions$/, async (route) => { made.push(await makeTransition(route)); });
  await launchStudio(page, { url, e2eTestMode: true, ...(viewport ? { viewport } : {}) });
  await compose(page);
  if (viewport) await page.getByTestId('mobile-footer-transitions-btn').tap();
  else {
    const open = page.getByRole('button', { name: 'Show arranger' });
    await expect(open.or(page.getByTestId('arrangement-pane')).first()).toBeVisible();
    if (await open.isVisible()) await open.click();
  }
  const pair = page.getByTestId('transition-pair').first();
  const press = async (id: string): Promise<void> => { const one = pair.getByTestId(id); await (viewport ? one.tap() : one.click()); };

  await expect(pair.getByTestId('transition-kind'), 'nothing is chosen by hand').toHaveValue('inpaint', { timeout: 20_000 });
  await expect(pair.getByTestId('transition-kind').locator('option:checked')).toHaveText('Inpaint (suits)');
  await expect(pair.getByLabel(/^Length of the transition/)).toHaveValue('4');
  await press('transition-make');
  await expect(pair.getByTestId('transition-made')).toHaveCount(1, { timeout: 60_000 });
  await expect(pair.getByTestId('transition-problem')).toHaveCount(0);
  const { request } = made[0]!;
  // The last bars of the one scene and the first ones of the other, as they are heard at the gap.
  const before = ['C', 'F', 'G', 'F'].slice(-request.bars.before), after = ['Am', 'G', 'F', 'G'].slice(0, request.bars.after);
  expect(request).toMatchObject({ type: 'inpaint', chords: [], beforeChords: before, afterChords: after, bars: { gap: 4 } });

  await press('transition-listen');
  const audio = pair.locator('audio'), toggle = pair.getByTestId('transition-preview-toggle'), seek = pair.getByTestId('transition-preview-seek');
  const now = (): Promise<number> => audio.evaluate((a: HTMLAudioElement) => a.currentTime);
  const paused = (): Promise<boolean> => audio.evaluate((a: HTMLAudioElement) => a.paused);
  await expect.poll(now, { timeout: 20_000 }).toBeGreaterThan(0.3);
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  const seconds = await audio.evaluate((a: HTMLAudioElement) => a.duration);
  await expect(pair.getByTestId('transition-preview-time')).toHaveText(new RegExp(`/ ${Math.floor(seconds / 60)}:${String(Math.floor(seconds) % 60).padStart(2, '0')}$`));

  // The browser's own player is light and differs from one to the next: it is not shown.
  expect(await audio.evaluate((a: HTMLAudioElement) => a.controls)).toBe(false);
  const look = await seek.evaluate((el) => {
    const wave = el.parentElement!, bar = wave.parentElement!, box = bar.getBoundingClientRect();
    return {
      colour: getComputedStyle(bar).backgroundColor.match(/[\d.]+/g)!.slice(0, 3).map(Number),
      columns: [...wave.querySelectorAll('span')].map((column) => column.getBoundingClientRect().height),
      left: box.left, right: box.right, page: document.documentElement.clientWidth, wide: document.documentElement.scrollWidth,
      wave: wave.getBoundingClientRect().width,
      buttons: [...bar.querySelectorAll('button')].map((button) => Math.min(button.getBoundingClientRect().width, button.getBoundingClientRect().height)),
    };
  });
  expect(Math.max(...look.colour), 'a dark bar').toBeLessThan(90);
  expect(look.columns.length).toBeGreaterThan(40);
  expect(Math.min(...look.columns), 'every column of the sound is drawn').toBeGreaterThan(0);
  expect(look.left).toBeGreaterThanOrEqual(0);
  expect(look.right, 'inside the page').toBeLessThanOrEqual(look.page);
  expect(look.wide, 'the page does not move sideways').toBeLessThanOrEqual(look.page);
  expect(look.wave, 'wide enough to hit a place in it').toBeGreaterThan(100);
  expect(Math.min(...look.buttons), 'a finger hits its buttons').toBeGreaterThanOrEqual(24);
  await pair.scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot('preview.png') });

  await press('transition-preview-toggle');
  await expect.poll(paused).toBe(true);
  await press('transition-preview-seek'); // its middle
  await expect.poll(now).toBeGreaterThan(seconds * 0.4);
  const middle = await now();
  expect(middle).toBeLessThan(seconds * 0.6);
  await press('transition-preview-mute');
  expect(await audio.evaluate((a: HTMLAudioElement) => a.muted)).toBe(true);
  await press('transition-preview-toggle');
  await expect.poll(now, { message: 'it goes on from there' }).toBeGreaterThan(middle + 0.2);
  await press('transition-preview-mute');
  expect(await audio.evaluate((a: HTMLAudioElement) => a.muted)).toBe(false);
  await expect.poll(paused, { message: 'it ends by itself', timeout: (seconds + 15) * 1000 }).toBe(true);
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');

  // Another kind is chosen in the list, and that one is asked for.
  await pair.getByTestId('transition-kind').selectOption('filter-sweep');
  await press('transition-make');
  await expect(pair.getByTestId('transition-made')).toHaveCount(2, { timeout: 60_000 });
  expect(made.map((one) => one.request.type)).toEqual(['inpaint', 'filter-sweep']);

  // How a song begins and ends: a fade, which asks the service for nothing, until another kind is chosen.
  const ends = page.getByTestId('transition-end-pair'), count = page.getByTestId('transitions-ends-count');
  const touch = async (one: Locator): Promise<void> => { await (viewport ? one.tap() : one.click()); };
  await expect(count).toContainText('4 ways · Fade in / Fade out (default)');
  await touch(page.getByTestId('transitions-ends-toggle'));
  await expect(ends).toHaveCount(4);
  await expect(ends.getByTestId('transition-fade-selected')).toHaveCount(4);
  await expect(ends.getByTestId('transition-make')).toHaveCount(0);
  for (const [edge, label, kind, gap] of [['intro', 'Fade in (default)', 'Inpaint intro', 2], ['outro', 'Fade out (default)', 'Inpaint outro', 4]] as const) {
    const row = ends.filter({ has: page.locator('option', { hasText: label }) }).first();
    const list = row.getByTestId('transition-kind');
    await expect(list).toHaveValue('fade');
    await list.selectOption({ label: kind });
    await expect(row.getByLabel(/^Length of the transition/)).toHaveValue(String(gap));
    await touch(row.getByTestId('transition-make'));
    await expect(row.getByTestId('transition-made')).toHaveCount(1, { timeout: 60_000 });
    await expect(row.getByTestId('transition-problem')).toHaveCount(0);
    const asked = made.at(-1)!.request;
    expect(asked).toMatchObject({ type: 'inpaint', edge: edge === 'intro' ? { from: 'silence' } : { to: 'silence' }, bars: { gap, [edge === 'intro' ? 'before' : 'after']: 0 } });
    await touch(row.getByTestId('transition-listen'));
    await expect.poll(() => row.locator('audio').evaluate((a: HTMLAudioElement) => a.currentTime), { timeout: 20_000 }).toBeGreaterThan(0.3);
    await touch(row.getByTestId('transition-preview-toggle'));
  }
  expect(made).toHaveLength(4);
  await expect(count).toContainText('4 ways · 2 AI, 2 Fade in/out');
  await page.screenshot({ path: shot('ends.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'the page does not move sideways').toBeLessThanOrEqual(0);
  // The fade again: what was made stays in the list and is not used.
  const first = ends.filter({ has: page.locator('option', { hasText: 'Fade in (default)' }) }).first();
  await first.getByTestId('transition-kind').selectOption('fade');
  await expect(first.getByTestId('transition-fade-selected')).toBeVisible();
  await expect(count).toContainText('4 ways · 1 AI, 3 Fade in/out');
  await expect(first.getByTestId('transition-made')).toHaveCount(1);
  expect(made, 'a fade asks for nothing').toHaveLength(4);
}

test.describe('Inpaint and the preview of a transition @web @mobile', () => {
  test('on a wide page', async ({ page, webLabUrl }, info) => {
    test.skip(Boolean(process.env.ANDROID_SERIAL), 'The Chrome of a phone has no page of this width.');
    test.setTimeout(180_000);
    await inpaint(page, webLabUrl, (name) => info.outputPath(name));
  });

  for (const [width, height] of [[412, 915], [360, 800]] as const) test(`by finger on a phone of ${width} by ${height}`, async ({ browser, webLabUrl }, info) => {
    test.setTimeout(240_000);
    const context = await browser.newContext({ ...devices['Pixel 7'], viewport: { width, height }, serviceWorkers: 'block' });
    try {
      await inpaint(await context.newPage(), webLabUrl, (name) => info.outputPath(name), { width, height });
    } finally {
      await context.close();
    }
  });
});
