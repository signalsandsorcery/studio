/** Every word on the page can be read: 4.5:1 against what is behind it, 3:1 where it is large (docs/UI-STYLE-GUIDE.md, D-1094). */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { cloudProjects } from './helpers/pretended-services';
import { describeScene, model, signedIn } from './helpers/described-scene';
import { launchStudio } from './helpers/studio-harness';

/** The words that are too faint, with their contrast. What is disabled is left out. The engraving behind some windows is not counted: it is fainter than any word. */
const faint = (page: Page): Promise<{ measured: number; found: string[] }> => page.evaluate(() => {
  type Colour = [number, number, number, number];
  const parse = (value: string): Colour => {
    const [r = 0, g = 0, b = 0, a = 1] = (value.match(/[\d.]+/g) ?? []).map(Number);
    return [r, g, b, a];
  };
  const over = (top: Colour, ground: Colour, opacity = 1): Colour => {
    const a = top[3] * opacity;
    return [0, 1, 2].map((i) => top[i]! * a + ground[i]! * (1 - a)).concat(1) as Colour;
  };
  const light = (colour: Colour): number => {
    const [r, g, b] = colour.slice(0, 3).map((c) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (one: Colour, other: Colour): number => {
    const [high, low] = [light(one), light(other)].sort((a, b) => b - a);
    return (high! + 0.05) / (low! + 0.05);
  };
  const found = new Set<string>();
  let measured = 0;
  const look = (element: Element, words: string, style: CSSStyleDeclaration): void => {
    if (element.closest(':disabled, [aria-disabled="true"], [aria-hidden="true"], .cursor-not-allowed, .cursor-wait')) return;
    const box = element.getBoundingClientRect();
    if (box.width < 2 || box.height < 2 || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
    const parents: Element[] = [];
    for (let at: Element | null = element; at; at = at.parentElement) parents.unshift(at);
    let ground: Colour = [5, 6, 8, 1];
    let opacity = 1;
    for (const at of parents) {
      const own = getComputedStyle(at);
      opacity *= Number(own.opacity);
      ground = over(parse(own.backgroundColor), ground, opacity);
    }
    measured += 1;
    const ratio = contrast(over(parse(style.color), ground, opacity), ground);
    const size = parseFloat(style.fontSize);
    const enough = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
    if (ratio < enough) found.add(`${ratio.toFixed(1)}:1 "${words.slice(0, 40)}" ${element.closest('[data-testid]')?.getAttribute('data-testid') ?? element.tagName}`);
  };
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const words = node.textContent!.trim();
    if (/[\p{L}\p{N}]/u.test(words) && !/^(SCRIPT|STYLE|NOSCRIPT|OPTION)$/.test(node.parentElement!.tagName)) look(node.parentElement!, words, getComputedStyle(node.parentElement!));
  }
  for (const field of document.querySelectorAll<HTMLInputElement>('input, textarea')) if (field.value && !/^(range|checkbox|radio|file|hidden|color)$/.test(field.type)) look(field, field.value, getComputedStyle(field));
  return { measured, found: [...found] };
});

test('readable-words: the page, its menus, its windows and each part\'s drawer, in a window and on a phone @web', async ({ page, webLabUrl }) => {
  test.setTimeout(240_000);
  await signedIn(page);
  await cloudProjects(page);
  await model(page);
  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  const wrong: Record<string, string[]> = {};
  const places: string[] = [];
  const see = async (place: string): Promise<void> => {
    let { measured, found } = await faint(page);
    for (let again = 0; again < 8 && (again === 0 || found.length > 0); again++) { // something may be fading in
      await page.waitForTimeout(400);
      ({ measured, found } = await faint(page));
    }
    places.push(`${place} ${measured}`);
    expect(measured, `${place}: there are words to measure`).toBeGreaterThan(10);
    if (found.length) wrong[place] = found;
  };
  await see('an empty song');
  const menu = page.getByTitle('Project options', { exact: true });
  await menu.click();
  await see('the project menu');
  await page.getByTestId('project-menu-new').click();
  await see('New');
  await page.getByTestId('new-project-cancel-button').click();
  await describeScene(page);
  await see('chords');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { section: 'About' } })));
  await page.getByTestId('open-source-notices-toggle').click();
  await expect(page.locator('[data-testid^="oss-notice-"]').first()).toBeVisible();
  const folded = page.getByRole('dialog').locator('button[aria-expanded="false"]');
  for (let left = await folded.count(); left > 0; left--) await folded.first().click();
  await see('Settings, all of it');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 360, height: 800 });
  for (const tab of ['scenes', 'chords', 'drums', 'synths']) {
    await page.getByTestId(`mobile-stage-tab-${tab}`).click();
    await see(`phone: ${tab}`);
  }
  for (const panel of ['drums', 'synths']) {
    await page.getByTestId(`mobile-stage-tab-${panel}`).click();
    await page.getByTestId(`mobile-empty-add-${panel.slice(0, -1)}-button`).click();
    const track = page.getByTestId(`accordion-section-${panel}`).getByTestId('sdk-track-row-wrapper').last();
    await see(`phone: a new part of ${panel}`);
    await track.getByTestId('sdk-prompt-input').fill('slow and low');
    await track.getByTestId('sdk-generate-button').click();
    await expect(track.locator('[data-mobile-card="compact"]').or(track.getByText('Regenerate')).first(), 'it is made').toBeVisible({ timeout: 20_000 });
    await see(`phone: a part of ${panel}`);
  }
  if (process.env.ANDROID_SERIAL) { // its screen does not become a window
    expect(wrong).toEqual({});
    return;
  }
  // The same part in a window: every tab of its drawer, and the effects of its panel.
  await page.setViewportSize({ width: 1280, height: 900 });
  const part = page.getByTestId('accordion-section-synths');
  await see('a part');
  await part.getByTestId('sdk-plugin-button').first().click();
  const tabs = part.locator('[data-testid^="sdk-drawer-tab-"]');
  await expect(tabs.first()).toBeVisible();
  for (let at = 0; at < await tabs.count(); at++) {
    await tabs.nth(at).click();
    await see(`the drawer: ${await tabs.nth(at).textContent()}`);
  }
  await part.getByTestId('bus-fx-add-button').click();
  await see('the effects of a panel');
  expect(wrong).toEqual({});
});
