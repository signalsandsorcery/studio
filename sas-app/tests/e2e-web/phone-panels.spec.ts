/**
 * The panels on a phone, measured: every button of a track has one height and is big enough for a finger, the columns
 * line up, the description stands beside the button that uses it, nothing is cut off or covered, nothing goes sideways.
 */
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import type { Locator, Page } from '@playwright/test';
import { launchStudio, still } from './helpers/studio-harness';

const PANELS = ['drums', 'instruments', 'synths', 'bass', 'ensemble', 'arp', 'pads'];
const FINGER = 40;
type Box = { x: number; y: number; width: number; height: number };

async function box(one: Locator): Promise<Box> {
  await one.scrollIntoViewIfNeeded();
  const found = await one.boundingBox();
  expect(found, `${one} is on the page`).not.toBeNull();
  return found as Box;
}

/** Of each visible control: where it is, whether its words fit, and whether a finger on its middle meets it. */
const controls = (within: Locator) => within.evaluateAll(all => all.flatMap(one => [...one.querySelectorAll('button, select, input[type="text"]')])
  .filter(one => one.getBoundingClientRect().width > 0)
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

async function open(page: Page, width: number) {
  const errors = await launchStudio(page, { viewport: { width, height: 800 }, e2eTestMode: true });
  await page.getByTestId('contract-description-input').fill('4 bars minor funk 112 bpm');
  await page.getByTestId('contract-description-submit').click();
  await expect(page.getByTestId('chord-display')).toBeVisible({ timeout: 30000 });
  return errors;
}

/** Opens a panel with one track in it. Returns the panel, its description field, and the button beside that. */
async function withTrack(page: Page, id: string) {
  const panel = page.getByTestId(`accordion-section-${id}`);
  const title = panel.locator('[data-testid^="accordion-header-"]');
  await panel.getByRole('button', { name: /^add\b/i }).first().click();
  await expect(title).toHaveAttribute('aria-expanded', 'true');
  // A bassline is a group when it is more than one voice; until then it is a row as in Drums.
  const words = panel.locator('[data-group-prompt], [data-testid="sdk-prompt-input"]').first();
  await expect(words).toBeVisible({ timeout: 15000 });
  await still(words);
  return { panel, title, words, make: panel.locator('[data-group-make], [data-testid="sdk-generate-button"]').first() };
}

for (const width of [320, 360, 412]) {
  test(`every panel can be used with a finger at ${width} px @web @mobile`, async ({ page }) => {
    test.setTimeout(180_000);
    const errors = await open(page, width);
    await expect(page.getByTestId('web-metronome-toggle')).toHaveCount(0);
    const [play, meter] = await Promise.all(['deck-play-button', 'master-meter'].map(id => page.getByTestId(id).boundingBox()));
    expect(play && meter && play.x >= 0 && play.x + play.width <= meter.x, 'Play stands free').toBe(true);
    for (const id of PANELS) {
      const { panel, title, words, make } = await withTrack(page, id);

      const row = panel.getByTestId('sdk-track-row').first();
      const buttons = await controls(row.getByTestId('sdk-track-buttons'));
      expect(buttons.length, `${id}: the buttons of a track`).toBeGreaterThanOrEqual(7);
      expect([...new Set(buttons.map(b => b.height))], `${id}: one height`).toEqual([FINGER]);
      expect(new Set(buttons.map(b => b.width)).size, `${id}: one width, but for a rounded pixel`).toBeLessThanOrEqual(2);
      expect(new Set(buttons.map(b => b.x)).size, `${id}: four columns`).toBe(4);

      // In the order of the page, so that the Tab key follows what one sees
      const names = buttons.map(b => b.name).filter(n => !/generate|copy|sync/.test(n));
      expect(names, `${id}: what one plays with first, delete last`).toEqual(['mute', 'solo', 'fx', 'shuffle', 'track-freeze-badge', 'plugin', 'delete']
        .map(n => (n === 'track-freeze-badge' ? `sdk-${n}` : `sdk-${n}-button`)));
      expect(buttons.at(-1)?.x, `${id}: delete at the edge`).toBe(Math.max(...buttons.map(b => b.x)));

      const all = await controls(panel.locator('[data-group-head], [data-testid="sdk-track-row"]'));
      expect(all.filter(c => c.height < FINGER || c.width < FINGER).map(c => `${c.name} ${c.width}x${c.height}`), `${id}: big enough`).toEqual([]);
      expect(all.filter(c => !c.fits).map(c => c.name), `${id}: no word is cut off`).toEqual([]);
      expect(all.filter(c => !c.met).map(c => c.name + c.over), `${id}: nothing lies over a control`).toEqual([]);
      expect(all.filter(c => c.x < 0 || c.right > width).map(c => c.name), `${id}: all on the screen`).toEqual([]);

      const [field, button, line] = [await box(words), await box(make), await box(words.locator('xpath=ancestor::*[@data-group-head or @data-testid="sdk-track-row"][1]'))];
      const now = await box(words);
      expect(Math.abs((await box(make)).y - now.y), `${id}: the button is in the line of the words`).toBeLessThanOrEqual(1);
      expect(button.x - field.x - field.width, `${id}: right beside them`).toBeLessThanOrEqual(8);
      expect(button.x + button.width - field.x, `${id}: together they fill the width`).toBeGreaterThan(line.width - 45);
      await expect(make).toBeDisabled();
      const why = await words.evaluate(one => getComputedStyle(one.closest('[data-group-head], [data-testid="sdk-track-row"]') as Element, '::after').content);
      expect(why, `${id}: the grey button has a reason`).toContain('First write');
      await words.fill('warm and slow');
      await expect(make).toBeEnabled();

      const name = await title.evaluate(one => [...one.querySelectorAll('span')].map(s => s.scrollWidth - s.clientWidth));
      expect(name.every(over => over <= 1), `${id}: its title is whole`).toBe(true);
      expect(await sideways(page), `${id}: nothing goes sideways`).toEqual([0, 0]);
      await title.click();
      await expect(title).toHaveAttribute('aria-expanded', 'false');
    }
    await errors.assertClean();
  });
}

test('while notes are made the bar takes one line, and the words and Stop stay free @web @mobile', async ({ page }) => {
  test.setTimeout(120_000);
  await open(page, 360);
  // The service answers never: what is on the screen meanwhile is what this looks at.
  await page.evaluate(() => {
    const host = (window as unknown as { electronAPI: { pluginHost: { invoke: (plugin: string, method: string, ...rest: unknown[]) => Promise<unknown> } } }).electronAPI.pluginHost;
    const invoke = host.invoke.bind(host);
    host.invoke = (plugin, method, ...rest) => (method.startsWith('generate') ? new Promise(() => {}) : invoke(plugin, method, ...rest));
  });
  for (const id of ['drums', 'pads']) {
    const { panel, words } = await withTrack(page, id);
    await words.fill('warm and slow');
    await words.press('Enter');
    const row = panel.getByTestId('sdk-track-row').first();
    const bar = row.getByTestId('sdk-generating-overlay');
    await expect(bar).toBeVisible();
    const [over, whole] = [await box(bar), await box(row)];
    expect(over.width, `${id}: over the whole width`).toBeGreaterThan(whole.width - 45);
    expect(over.height, `${id}: one line high`).toBeLessThanOrEqual(30);
    expect(await bar.evaluate(one => [...one.querySelectorAll('span')].every(s => s.getClientRects().length === 1)), `${id}: one line of text`).toBe(true);
    const all = await controls(panel.locator('[data-group-head], [data-testid="sdk-track-row"]'));
    expect(all.filter(c => !c.met).map(c => c.name + c.over), `${id}: it covers no control`).toEqual([]);
    const stop = panel.getByTestId('sdk-stop-generating').first();
    expect((await box(stop)).height).toBeGreaterThanOrEqual(FINGER);
    await stop.click();
    await expect(bar).toHaveCount(0);
  }
});

test('a notice at the bottom leaves Play free @web @mobile', async ({ page }) => {
  await open(page, 360);
  const { words } = await withTrack(page, 'drums');
  await words.fill('warm and slow');
  // Signed out, this makes a preview and says so.
  await words.press('Enter');
  const notice = page.getByTestId('browser-toast-item').first();
  await expect(notice).toBeVisible({ timeout: 15000 });
  const [over, play] = [await notice.boundingBox(), await page.getByTestId('deck-play-button').boundingBox()];
  expect(over && play && over.y + over.height <= play.y, JSON.stringify([over, play])).toBe(true);
});

for (const [width, height] of [[320, 720], [430, 800]] as const) {
  test(`the effects of a group at ${width} px: all of the picker is in reach, and Play stays free while one is set @web @mobile`, async ({ page }) => {
    await open(page, width);
    const { panel } = await withTrack(page, 'drums');
    await panel.getByTestId('bus-fx-add-button').click();
    const picker = panel.getByTestId('bus-fx-picker');
    await still(picker);
    const all = await controls(picker);
    expect(all.length, 'Refresh and the effects').toBeGreaterThan(5);
    const edge = await box(picker);
    expect(all.filter(c => !c.met || c.x < edge.x - 1 || c.right > edge.x + edge.width + 1).map(c => c.name + c.over), 'in reach').toEqual([]);
    const cut = (list: Locator) => list.locator('button span:first-child').evaluateAll(names => names.filter(one => one.scrollWidth > one.clientWidth).map(one => one.textContent));
    expect(await cut(picker), 'names one can read').toEqual([]);

    await panel.getByTestId('bus-fx-pick-web-eq-3band').click();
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
      .filter(one => one.checkVisibility({ visibilityProperty: true }) && !one.closest('.arranger-timeline'))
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
  await page.getByTestId('accordion-section-drums').getByTestId('sdk-plugin-button').click();
  await seen('the sound of a track');

  await page.getByTestId('deck-collapse-arranger').first().click();
  const compose = page.getByRole('button', { name: 'Hide composer' }).first();
  if (await compose.isVisible()) await compose.click();
  await page.getByTestId('arrangement-start').click();
  await expect(page.locator('.arranger-timeline')).toBeVisible({ timeout: 20000 });
  await seen('the Arranger');
  const rows = await page.locator('.arranger-timeline').getByRole('button', { name: /^(mute|solo)/i }).evaluateAll(all => all.map(one => one.getBoundingClientRect()).map(({ x, y, width, height }) => ({ x, y, width, height })));
  expect(rows.some((a, i) => rows.slice(i + 1).some(b => a.x < b.x + b.width - 1 && b.x < a.x + a.width - 1 && a.y < b.y + b.height - 1 && b.y < a.y + a.height - 1)), 'M and S of the rows stand apart').toBe(false);
});
