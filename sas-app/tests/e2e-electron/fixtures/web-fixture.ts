/**
 * Dual-target Playwright fixture for Web Lab (/studio/).
 *
 * Mirrors tests/e2e-electron/fixtures/electron-fixture.ts exports (test, expect,
 * waitAndClick, waitForText) so shared UI/workflow specs can run unchanged
 * against a deployed or locally served Web Lab build.
 *
 * Environment variables:
 *   WEB_LAB_URL               Target URL (default: http://127.0.0.1:12865/studio/)
 *   WEB_LAB_CLERK_TEST_TOKEN  Optional bearer token for authenticated cloud runs.
 *                             Never hardcoded and never logged.
 */

import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';

export { expect };

export const preloadedFixturePages = new WeakSet<Page>();

export const DEFAULT_WEB_LAB_URL = 'http://127.0.0.1:12865/studio/';

export interface WebLabDiagnostics {
  pageErrors: string[];
  consoleErrors: string[];
  httpErrors: Array<{ url: string; status: number }>;
}

interface WebFixtures {
  webContext: BrowserContext;
  page: Page;
  diagnostics: WebLabDiagnostics;
  webLabUrl: string;
}

function getTargetUrl(): string {
  return (process.env.WEB_LAB_URL || DEFAULT_WEB_LAB_URL).trim();
}

function getTargetOrigin(targetUrl: string): string {
  return new URL(targetUrl).origin;
}

export const test = base.extend<WebFixtures>({
  // eslint-disable-next-line no-empty-pattern -- Playwright wants the braces
  webLabUrl: async ({}, use) => {
    await use(getTargetUrl());
  },

  webContext: async ({ browser, webLabUrl }, use) => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: 'block',
    });

    // Optional authenticated cloud run token (never hardcoded, never logged)
    const testToken = process.env.WEB_LAB_CLERK_TEST_TOKEN?.trim();
    if (testToken) {
      const origin = getTargetOrigin(webLabUrl);
      await context.route(`${origin}/v1/**`, async (route) => {
        const headers = {
          ...route.request().headers(),
          authorization: `Bearer ${testToken}`,
        };
        await route.continue({ headers });
      });
    }

    await use(context);
    await context.close();
  },

  // eslint-disable-next-line no-empty-pattern -- Playwright wants the braces
  diagnostics: async ({}, use) => {
    await use({ pageErrors: [], consoleErrors: [], httpErrors: [] });
  },

  page: async ({ webContext, webLabUrl, diagnostics }, use) => {
    const origin = getTargetOrigin(webLabUrl);
    const page = await webContext.newPage();

    // WebKit refuses a read of stored bytes, or of the sign-in settings, that a closing page cuts off, and reports it as an error. It is taken
    // back only when the page's reload follows at once: the same error in a page that stays is a sound that did not load.
    const refusedReads: Array<{ at: number; text: string }> = [];
    page.on('pageerror', (err) => {
      const text = err.message || String(err);
      diagnostics.pageErrors.push(text);
      console.log('[page error]', text, err.stack?.split('\n').slice(0, 6).join(' < ') || 'without a stack');
      if (/^((blob:h)?ttp:\/)?\/[^/ ]+\/([0-9a-f-]{36}|s\/_\/config\.json) due to access control checks\.$/.test(text)) refusedReads.push({ at: Date.now(), text });
    });
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return;
      for (const { at, text } of refusedReads.splice(0)) {
        if (Date.now() - at < 1000) diagnostics.pageErrors.splice(diagnostics.pageErrors.indexOf(text), 1);
      }
    });
    page.on('console', (msg) => {
      // Firefox logs a font download that a reload cut off as an error; this status is its NS_BINDING_ABORTED. A font
      // that is missing or broken has another status, and ../../flows/own-fonts.ts loads every face.
      const cutOff = msg.text().includes('downloadable font: download failed') && msg.text().includes('status=2152398850');
      if (msg.type() === 'error' && !cutOff) {
        diagnostics.consoleErrors.push(msg.text());
      }
    });
    page.on('response', (res) => {
      if (res.url().startsWith(origin) && res.status() >= 400) {
        diagnostics.httpErrors.push({ url: res.url(), status: res.status() });
      }
    });

    await page.goto(webLabUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => {
        const txt = (document.body?.innerText || '').toUpperCase();
        return txt.includes('SCENES') && txt.includes('DRUMS') && (txt.includes('LOOPS') || txt.includes('SYNTHS'));
      },
      { timeout: 30000 },
    );

    preloadedFixturePages.add(page);
    await use(page);

    // Strict zero-error assertions after every spec
    expect(diagnostics.pageErrors, `Unexpected pageerror(s): ${diagnostics.pageErrors.join(' | ')}`).toEqual([]);
    expect(diagnostics.httpErrors, `Unexpected HTTP >=400 response(s): ${JSON.stringify(diagnostics.httpErrors)}`).toEqual([]);
    expect(diagnostics.consoleErrors, `Unexpected console.error(s): ${diagnostics.consoleErrors.join(' | ')}`).toEqual([]);

    await page.close();
  },
});

export async function waitAndClick(
  page: Page,
  selector: string,
  options: { timeout?: number } = {},
): Promise<void> {
  const element = page.locator(selector);
  await element.waitFor({ state: 'visible', timeout: options.timeout ?? 30000 });
  await element.click();
}

export async function waitForText(
  page: Page,
  text: string | RegExp,
  options: { timeout?: number } = {},
): Promise<void> {
  await page.getByText(text).waitFor({ state: 'visible', timeout: options.timeout ?? 30000 });
}
