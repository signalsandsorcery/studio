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

import { appendFileSync } from 'node:fs';
import { test as base, expect, type BrowserContext, type ConsoleMessage, type Page } from '@playwright/test';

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

/** What a content policy that is only reported would have blocked. It is no error of the page. */
const REPORTED = /\[Report Only\]|policy is report-only/i;

/**
 * With SAS_POLICY_LINES=<file> every such line goes there with its spec, from every page of the run, and from its workers
 * from the moment the test tool has reached them. NOT seen: what a worker does before that, and anything in an audio
 * worklet. An empty list says that the pages did nothing against the policy; it is no proof for those two.
 */
function noteReported(message: ConsoleMessage): void {
  const file = process.env.SAS_POLICY_LINES;
  if (!file || !REPORTED.test(message.text())) return;
  let spec = '?', title = '?';
  try { [spec, title] = [base.info().file.split('/').pop()!, base.info().title]; } catch { /* between two tests */ }
  const { url, lineNumber } = message.location();
  appendFileSync(file, `${JSON.stringify({ spec, title, url, line: lineNumber, text: message.text() })}\n`);
}

export const test = base.extend<WebFixtures, { policyLines: void }>({
  policyLines: [async ({ browser }, use) => {
    const newContext = browser.newContext.bind(browser);
    // Also the contexts that a spec makes for itself.
    browser.newContext = async (...options) => {
      const context = await newContext(...options);
      context.on('console', noteReported);
      if (process.env.SAS_POLICY_LINES) context.on('page', (page) => page.on('worker', (worker) => {
        worker.on('console', noteReported);
        // A browser does not write these to a console by itself. A worker that has ended meanwhile has nothing to say.
        void worker.evaluate(() => self.addEventListener('securitypolicyviolation', (event) => {
          const { effectiveDirective, blockedURI, sourceFile, lineNumber } = event as SecurityPolicyViolationEvent;
          console.info(`In a worker, ${sourceFile}:${lineNumber}: '${blockedURI}' violates the directive: "${effectiveDirective}". The policy is report-only.`);
        })).catch(() => undefined);
      }));
      return context;
    };
    await use();
    browser.newContext = newContext;
  }, { scope: 'worker', auto: true }],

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
      if (msg.type() === 'error' && !cutOff && !REPORTED.test(msg.text())) {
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
