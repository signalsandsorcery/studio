import { expect, type Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const FAMILIES = ['JetBrains Mono', 'Rye'];

/** The app's own font files. Until they are in the repository the fonts come from Google and the flow is skipped. */
export const fontsShipped = ['JetBrainsMono.woff2', 'Rye.woff2']
  .every(file => existsSync(join(__dirname, '../../src/renderer/assets/fonts', file)));

/** Studio starts the same with no network: it asks no outside host for anything, and draws in its own fonts. */
export async function startsOfflineInItsOwnFonts(page: Page): Promise<void> {
  const outside: string[] = [];
  await page.route(url => /^https?:$/.test(url.protocol) && !['127.0.0.1', 'localhost'].includes(url.hostname), route => {
    outside.push(route.request().url());
    return route.abort();
  });
  await page.reload();
  // fonts.check() answers true for a family that nobody declared, so load each one and count the faces.
  const loaded = await page.evaluate(async families => {
    const faces = families.map(async family => {
      const found = await document.fonts.load(`16px "${family}"`).catch(() => []);
      return [family, found.length > 0 && found.every(face => face.status === 'loaded')] as const;
    });
    return Object.fromEntries(await Promise.all(faces));
  }, FAMILIES);
  expect(loaded).toEqual(Object.fromEntries(FAMILIES.map(family => [family, true])));
  expect(outside, 'No request to an outside host at start').toEqual([]);
}
