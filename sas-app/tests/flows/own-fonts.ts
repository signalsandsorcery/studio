import { expect, type Page } from '@playwright/test';

/** Every family and weight the app draws with, as CSS font shorthands. */
const FONTS = ['400 16px "JetBrains Mono"', '500 16px "JetBrains Mono"', '600 16px "JetBrains Mono"', '700 16px "JetBrains Mono"', '16px "Rye"'];

/** Studio starts the same with no network: it asks no outside host for anything, and draws in its own fonts. */
export async function startsOfflineInItsOwnFonts(page: Page): Promise<void> {
  const outside: string[] = [];
  await page.route(url => /^https?:$/.test(url.protocol) && !['127.0.0.1', 'localhost'].includes(url.hostname), route => {
    outside.push(route.request().url());
    return route.abort();
  });
  await page.reload();
  // fonts.check() answers true for a family that nobody declared, so load each one and look at the faces.
  const loaded = await page.evaluate(async fonts => {
    const faces = fonts.map(async font => {
      const found = await document.fonts.load(font).catch(() => []);
      const weight = /^\d{3} /.test(font) ? font.slice(0, 3) : null;
      return [font, found.length > 0 && found.every(face => face.status === 'loaded' && (!weight || face.weight === weight))] as const;
    });
    return Object.fromEntries(await Promise.all(faces));
  }, FONTS);
  expect(loaded).toEqual(Object.fromEntries(FONTS.map(font => [font, true])));
  expect(outside, 'No request to an outside host at start').toEqual([]);
}
