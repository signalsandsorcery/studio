/**
 * The panels on a phone, measured: every control is big enough for a finger, nothing is cut off, covered or beside the
 * screen, and nothing goes sideways.
 */
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import type { Locator, Page } from '@playwright/test';
import { showStage } from '../flows/studio-page';
import { launchStudio, startArrangement, still } from './helpers/studio-harness';

const PANELS = ['drums', 'synths'];
const FINGER = 36;
type Box = { x: number; y: number; width: number; height: number };

async function box(one: Locator): Promise<Box> {
  await one.scrollIntoViewIfNeeded();
  const found = await one.boundingBox();
  expect(found, `${one} is on the page`).not.toBeNull();
  return found as Box;
}

/** Of each visible control: where it is, whether its words fit, and whether a finger on its middle meets it. */
const controls = (within: Locator) => within.evaluateAll(all => all.flatMap(one => [...one.querySelectorAll('button, select, input[type="text"]')])
  .filter(one => one.getBoundingClientRect().width > 0 && !one.closest('.overflow-x-auto'))
  .map(one => {
    one.scrollIntoView({ block: 'center' });
    const { x, y, width, height } = one.getBoundingClientRect();
    const met = document.elementFromPoint(x + width / 2, y + height / 2);
    const over = met && !(met === one || one.contains(met)) ? ` under ${met.closest('[data-testid]')?.getAttribute('data-testid') ?? met.className}` : '';
    return {
      name: one.getAttribute('data-testid') || one.getAttribute('title') || one.textContent?.trim() || '?', over,
      x: Math.round(x), width: Math.round(width), height: Math.round(height), right: x + width,
      fits: one.tagName !== 'BUTTON' || one.scrollWidth <= one.clientWidth + 1,
      met: !!met && !over,
    };
  }));

const sideways = (page: Page) => page.evaluate(() => [document.documentElement, ...document.querySelectorAll('[data-testid="accordion-panel-rail"]')]
  .map(one => one.scrollWidth - one.clientWidth));

async function open(page: Page, width: number, height = 800) {
  const errors = await launchStudio(page, { viewport: { width, height }, e2eTestMode: true });
  await page.getByTestId('contract-description-input').fill('4 bars minor funk 112 bpm');
  await page.getByTestId('contract-description-submit').click();
  await expect(page.getByTestId('chord-display')).toBeVisible({ timeout: 30000 });
  return errors;
}

/** The card in which a phone describes a new track, in its panel. */
async function newTrack(page: Page, id: string) {
  const panel = page.getByTestId(`accordion-section-${id}`);
  await showStage(page, id);
  await panel.locator('button:visible', { hasText: /\badd\b/i }).first().click();
  const words = panel.getByTestId('sdk-prompt-input').first();
  await expect(words).toBeVisible({ timeout: 15000 });
  await still(words);
  return { panel, words, make: panel.getByTestId('sdk-generate-button').first() };
}

/** Opens a panel and makes one track in it. Signed out, its notes are an example. */
async function withTrack(page: Page, id: string) {
  const { panel, words, make } = await newTrack(page, id);
  await words.fill('warm and slow');
  await make.click();
  const row = panel.getByTestId('sdk-mobile-expand-track').first();
  await expect(row).toBeVisible({ timeout: 15000 });
  await still(row);
  return { panel, row };
}

/** What is wrong with the controls: too small, cut off, covered or beside the screen. A row of ideas may be pushed sideways with a finger. */
const faults = async (within: Locator, width: number): Promise<string[]> => (await controls(within)).flatMap((one) => [
  one.height < FINGER || one.width < FINGER ? `${one.name} ${one.width}x${one.height}` : '',
  one.fits ? '' : `${one.name}: its words are cut off`,
  one.met ? '' : one.name + one.over,
  one.x < 0 || one.right > width ? `${one.name} is beside the screen` : '',
]).filter(Boolean);

for (const width of [320, 360, 412]) {
  test(`every panel can be used with a finger at ${width} px @web @mobile`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors = await open(page, width);
    await expect(page.getByTestId('web-metronome-toggle')).toHaveCount(0);
    const [play, meter] = await Promise.all(['deck-play-button', 'master-meter'].map(id => page.getByTestId(id).boundingBox()));
    expect(play && meter && play.x >= 0 && play.x + play.width <= meter.x, 'Play stands free').toBe(true);
    for (const id of PANELS) {
      const { panel, words, make } = await newTrack(page, id);
      expect(await faults(panel, width), `${id}: a new track`).toEqual([]);
      const [field, button] = [await box(words), await box(make)];
      expect([button.x, button.width], `${id}: Create is as wide as the words above it`).toEqual([field.x, field.width]);
      await expect(make).toBeDisabled();
      await words.fill('warm and slow');
      await expect(make).toBeEnabled();
      await make.click();

      const track = panel.getByTestId('sdk-mobile-expand-track').first();
      await expect(track).toBeVisible({ timeout: 15000 });
      await expect(track).toContainText('warm and slow');
      await panel.getByTestId('bus-mobile-toggle').click();
      await still(track);
      const names = (await controls(panel.getByTestId('sdk-track-row').first())).map(one => one.name);
      expect(names, `${id}: what one plays with is at hand`).toEqual(expect.arrayContaining(['sdk-shuffle-button', 'sdk-mute-button', 'sdk-solo-button']));
      expect((await controls(panel)).map(one => one.name), `${id}: so is what the whole panel has`).toEqual(expect.arrayContaining(['bus-mute-button', 'bus-solo-button', 'bus-fx-add-button']));
      expect(await faults(panel, width), `${id}: a track`).toEqual([]);
      expect(await sideways(page), `${id}: nothing goes sideways`).toEqual([0, 0]);
    }
    await errors.assertClean();
  });
}

for (const width of [320, 360]) {
  test(`the chords of a scene can be changed with a finger at ${width} px @web @mobile`, async ({ page }) => {
    await open(page, width);
    const grid = page.getByTestId('chord-display');
    const beat = page.getByTestId('chord-beat-1-2');
    expect((await controls(grid)).length, 'four beats in four bars').toBe(16);
    expect(await faults(grid, width)).toEqual([]);
    await beat.click();
    const picker = page.getByTestId('chord-picker-1');
    expect(await faults(picker, width), 'the chords to choose from').toEqual([]);
    const other = picker.locator('button:not(.font-semibold)').first();
    const wanted = (await other.innerText()).trim();
    await other.click();
    await expect(beat).toHaveText(wanted);
    expect(await sideways(page)).toEqual([0, 0]);
  });
}

test('a finger that misses the thin line of a slider by a little still sets it @web @mobile', async ({ page }) => {
  await open(page, 360);
  const { row } = await withTrack(page, 'synths');
  await row.click();
  for (const name of [/^Volume of/, /^Pan of/]) {
    const slider = page.getByTestId('accordion-section-synths').getByRole('slider', { name }).first();
    await still(slider);
    const { x, y, width, height } = await box(slider);
    expect(height, `${name}`).toBeGreaterThanOrEqual(FINGER);
    const was = await slider.inputValue();
    await page.mouse.click(x + width * 0.25, y + 4);
    expect(await slider.inputValue(), `${name}`).not.toBe(was);
  }
});

test('while notes are made the words of it take little room, and Stop stays free @web @mobile', async ({ page }) => {
  test.setTimeout(120_000);
  await open(page, 360);
  // The service answers never: what is on the screen meanwhile is what this looks at.
  await page.evaluate(() => {
    const host = (window as unknown as { electronAPI: { pluginHost: { invoke: (plugin: string, method: string, ...rest: unknown[]) => Promise<unknown> } } }).electronAPI.pluginHost;
    const invoke = host.invoke.bind(host);
    host.invoke = (plugin, method, ...rest) => (method.startsWith('generate') ? new Promise(() => {}) : invoke(plugin, method, ...rest));
  });
  for (const id of PANELS) {
    const { panel, words } = await newTrack(page, id);
    await words.fill('warm and slow');
    await words.press('Enter');
    const bar = panel.getByTestId('sdk-generating-overlay').first();
    await expect(bar).toBeVisible();
    const over = await box(bar);
    expect(over.height, `${id}: a line or two`).toBeLessThanOrEqual(48);
    expect(await bar.evaluate(one => [...one.querySelectorAll('span')].every(s => s.getClientRects().length <= 1)), `${id}: no words are broken`).toBe(true);
    const all = await controls(panel);
    expect(all.filter(c => !c.met).map(c => c.name + c.over), `${id}: it covers no control`).toEqual([]);
    const stop = panel.getByTestId('sdk-stop-generating').first();
    expect((await box(stop)).height).toBeGreaterThanOrEqual(FINGER);
    await stop.click();
    await expect(bar).toHaveCount(0);
  }
});

test('a notice at the bottom leaves Play free @web @mobile', async ({ page }) => {
  await open(page, 360);
  const { words, make } = await newTrack(page, 'drums');
  await words.fill('warm and slow');
  // Signed out, this makes a preview and says so.
  await make.click();
  const over = await (await page.waitForFunction(() => {
    const box = document.querySelector('[data-testid="browser-toast-item"]')?.getBoundingClientRect();
    return box?.height ? { bottom: box.bottom, left: box.left, right: box.right } : null;
  }, undefined, { timeout: 15000 })).jsonValue();
  const play = await page.getByTestId('deck-play-button').boundingBox();
  expect(over && play && over.bottom <= play.y && over.left >= 0 && over.right <= 360, JSON.stringify([over, play])).toBe(true);
});

for (const [width, height] of [[320, 720], [430, 800]] as const) {
  test(`the effects of a group at ${width} px: all of the picker is in reach, and Play stays free while one is set @web @mobile`, async ({ page }) => {
    await open(page, width, height);
    const { panel } = await withTrack(page, 'drums');
    await panel.getByTestId('bus-mobile-toggle').click();
    await panel.getByTestId('bus-fx-add-button').click();
    const picker = panel.getByTestId('bus-fx-picker');
    await still(picker);
    const all = await controls(picker);
    expect(all.length, 'Refresh and the effects').toBeGreaterThan(5);
    const edge = await box(picker);
    expect(all.filter(c => !c.met || c.x < edge.x - 1 || c.right > edge.x + edge.width + 1).map(c => c.name + c.over), 'in reach').toEqual([]);
    const cut = (list: Locator) => list.locator('button span:first-child').evaluateAll(names => names.filter(one => one.scrollWidth > one.clientWidth).map(one => one.textContent));
    expect(await cut(picker), 'names one can read').toEqual([]);

    await panel.getByTestId('bus-fx-pick-web-equalizer').click();
    await panel.getByTestId('bus-fx-edit-0').click();
    const [over, play] = [await box(page.getByTestId('web-fx-editor')), await box(page.getByTestId('deck-play-button'))];
    expect(over.y + over.height, 'above Play').toBeLessThanOrEqual(play.y);
    await page.getByTestId('deck-play-button').click({ timeout: 3000 });

    await page.getByTestId('master-fx-toggle').click();
    const master = page.getByTestId('master-fx-drawer');
    await still(master);
    expect(await master.getByRole('button').count()).toBeGreaterThan(3);
    expect(await cut(master), 'names one can read for the master, too').toEqual([]);
  });
}

test('beside the panels too, what a finger has to hit is big enough, and nothing overlaps @web @mobile', async ({ page }) => {
  test.setTimeout(120_000);
  await open(page, 360);
  const seen = async (where: string) => {
    const seenNow = () => page.evaluate(() => [...document.querySelectorAll('button, select')]
      .filter(one => one.checkVisibility({ visibilityProperty: true }) && !one.closest('.arranger-timeline, .overflow-x-auto'))
      .map(one => { const { x, y, width, height } = one.getBoundingClientRect(); return { name: one.getAttribute('data-testid') || one.getAttribute('aria-label') || one.textContent?.trim() || '?', x, y, width, height }; })
      .filter(one => one.width > 0));
    // A notice slides in from beside the window; what stays there is a fault.
    await expect.poll(async () => (await seenNow()).filter(one => one.x < -1 || one.x + one.width > 361).map(one => one.name), { message: `${where}: on the screen`, timeout: 3_000 }).toEqual([]);
    const all = await seenNow();
    expect(all.length, where).toBeGreaterThan(5);
    expect(all.filter(one => one.height < 35.5 || one.width < 35.5).map(one => `${one.name} ${one.width}x${one.height}`), `${where}: big enough`).toEqual([]);
    expect((await sideways(page)).filter(over => over > 0), `${where}: nothing goes sideways`).toEqual([]);
    // An iPhone zooms into a field with smaller letters.
    expect(await page.evaluate(() => [...document.querySelectorAll('input[type="text"], textarea')].filter(one => parseFloat(getComputedStyle(one).fontSize) < 16).length), `${where}: letters`).toBe(0);
  };
  await seen('the first page');
  const [menu, status] = [await page.getByRole('button', { name: 'Project' }).first().boundingBox(), await page.getByTestId('connection-status-pill').boundingBox()];
  expect(Math.abs((menu?.y ?? 0) - (status?.y ?? 99)), 'the bar at the top is one line').toBeLessThan(10);

  await withTrack(page, 'drums');
  await page.getByTestId('accordion-section-drums').getByTestId('sdk-mobile-expand-track').click();
  await seen('the sound of a track');

  await startArrangement(page);
  await still(page.getByTestId('arrangement-pane'));
  await seen('Transitions');
});
