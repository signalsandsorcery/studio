/** The Lyrics tab of the arranger, by hand: the words of each section and what the song is about. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { apiReady } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { startArrangement } from './helpers/studio-harness';
import { onlyOnDesktop } from './helpers/web-surface';

onlyOnDesktop('The Lyrics tab', 'lyrics-tab.spec.ts');

const VOICE = '@signalsandsorcery/text2voice-generator';
type Lab = { electronAPI: { pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<unknown> } } };
const call = <T>(page: Page, method: string, ...args: unknown[]): Promise<T> => page.evaluate(
  ([p, name, list]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(p, name, list), [VOICE, method, args] as const) as Promise<T>;

test('song lyrics: words typed for a section are kept, repeat with their role, and come back with a deleted section @web', async ({ page }) => {
  test.setTimeout(90_000);
  page.setDefaultTimeout(15_000);
  await openNewProject(page, 'Words');
  const pane = page.getByTestId('arrangement-pane');
  const blocks = pane.locator('[data-sas-part="instance"]');
  const tab = (name: string) => pane.getByTestId(`arrangement-tab-${name}`);
  await startArrangement(page);
  await blocks.first().click();
  await page.keyboard.press('ControlOrMeta+d');
  await expect(blocks).toHaveCount(2);

  await tab('lyrics').click();
  const words = page.locator('[data-testid^="lyrics-lines-"]');
  const roles = page.locator('[data-testid^="lyrics-role-"]');
  await expect(words).toHaveCount(2);
  await words.first().fill('night falls\nI wait');
  await page.getByTestId('lyrics-description').fill('a late confession');
  await page.getByTestId('lyrics-description').blur();
  await roles.first().fill('chorus');
  await roles.first().blur();
  await expect(page.locator('[data-status="written"]')).toHaveCount(1);
  await roles.nth(1).fill('chorus');
  await roles.nth(1).blur();
  // The second chorus sings the first one's words, until it is given its own.
  await expect(page.locator('[data-testid^="lyrics-repeats-"]')).toHaveCount(1);
  await page.locator('[data-testid^="lyrics-own-words-"]').click();
  await expect(words).toHaveCount(2);
  await words.nth(1).fill('morning comes');
  await words.nth(1).blur();
  await expect(page.locator('[data-status="written"]')).toHaveCount(2);

  // A panel writes, and the open tab shows it.
  const doc = await call<{ description: string; sections: Record<string, { lines: string[] }> }>(page, 'getSongLyrics');
  expect(doc.description).toBe('a late confession');
  const [first] = Object.entries(doc.sections).find(([, s]) => s.lines[0] === 'night falls')!;
  await call(page, 'setSectionLyrics', first, { lines: ['dusk falls'] });
  await expect(words.first()).toHaveValue('dusk falls');
  await call(page, 'setSongDescription', 'an early confession');
  await expect(page.getByTestId('lyrics-description')).toHaveValue('an early confession');

  await tab('arrangement').click();
  await blocks.nth(1).click();
  await page.keyboard.press('Delete');
  await expect(blocks).toHaveCount(1);
  await tab('lyrics').click();
  await expect(words).toHaveCount(1);
  await tab('arrangement').click();
  await page.getByTestId('arrangement-undo').click();
  await expect(blocks).toHaveCount(2);

  await page.reload();
  await apiReady(page);
  await page.getByRole('button', { name: 'Show arranger' }).click();
  await tab('lyrics').click();
  await expect(words).toHaveCount(2);
  expect(await words.evaluateAll(all => all.map(one => (one as HTMLTextAreaElement).value))).toEqual(['dusk falls', 'morning comes']);
  await expect(page.getByTestId('lyrics-description')).toHaveValue('an early confession');
});
