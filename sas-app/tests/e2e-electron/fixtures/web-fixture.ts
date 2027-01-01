/**
 * Dual-target Playwright fixture for Web Lab (/lab/).
 *
 * Mirrors tests/e2e-electron/fixtures/electron-fixture.ts exports (test, expect,
 * waitAndClick, waitForText) so shared UI/workflow specs can run unchanged
 * against a deployed or locally served Web Lab build.
 *
 * Environment variables:
 *   WEB_LAB_URL               Target URL (default: http://127.0.0.1:12865/lab/)
 *   WEB_LAB_CLERK_TEST_TOKEN  Optional bearer token for authenticated cloud runs.
 *                             Never hardcoded and never logged.
 */

import { appendFileSync, readFileSync } from 'node:fs';
import { _android, test as base, expect, type Browser, type BrowserContext, type BrowserContextOptions, type ConsoleMessage, type Page } from '@playwright/test';

export { expect };

export const preloadedFixturePages = new WeakSet<Page>();

export const DEFAULT_WEB_LAB_URL = 'http://127.0.0.1:12865/lab/';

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

/** With ANDROID_SERIAL the specs run in the Chrome of that device (playwright.android.config.ts): each context is that Chrome, cleared. */
async function chromeOnDevice(serial: string): Promise<{ browser: Browser; close(): Promise<void> }> {
  const device = (await _android.devices({ port: Number(process.env.ANDROID_ADB_SERVER_PORT ?? 5037) })).find((one) => one.serial() === serial);
  if (!device) throw new Error(`No Android device ${serial} answers.`);
  const ask = async (command: string): Promise<string> => String(await device.shell(command));
  const newContext = async ({ serviceWorkers, viewport }: Pick<BrowserContextOptions, 'serviceWorkers' | 'viewport'> = {}): Promise<BrowserContext> => {
    // A page on a device is as wide as the screen, whatever a spec asks for: an emulator gets the screen of that phone.
    if (serial.startsWith('emulator-')) {
      const dots = Number(/density: (\d+)/.exec(await ask('wm density'))![1]) / 160;
      await ask(viewport && viewport.width < 600 ? `wm size ${Math.floor((viewport.width - 0.5) * dots)}x${Math.round(viewport.height * dots)}` : 'wm size reset');
    }
    await device.shell('pm clear com.android.chrome');
    await new Promise((next) => { setTimeout(next, 3000); }); // Android ends it once more after that
    await device.shell('pm grant com.android.chrome android.permission.POST_NOTIFICATIONS'); // else Chrome's own question lies over the page
    return device.launchBrowser({ serviceWorkers, hasTouch: true });
  };
  return { browser: { newContext } as unknown as Browser, close: async () => { if (serial.startsWith('emulator-')) await ask('wm size reset'); await device.close(); } };
}

/** What a press saves, by name and bytes. Playwright hears of no download in the Chrome of a device: there it is read from its Download folder. */
export async function savedBy(page: Page, press: () => Promise<void>): Promise<{ name: string; bytes: Buffer }> {
  const serial = process.env.ANDROID_SERIAL;
  if (!serial) {
    const [file] = await Promise.all([page.waitForEvent('download'), press()]);
    return { name: file.suggestedFilename(), bytes: readFileSync(await file.path()) };
  }
  const device = (await _android.devices({ port: Number(process.env.ANDROID_ADB_SERVER_PORT ?? 5037) })).find((one) => one.serial() === serial)!;
  const folder = '/sdcard/Download';
  const names = async (): Promise<string[]> => String(await device.shell(`ls -1 ${folder}`)).split('\n').map((name) => name.trim().replace(/\\ /g, ' ')).filter((name) => name && !name.endsWith('.crdownload'));
  const before = await names();
  await press();
  let name: string | undefined;
  await expect.poll(async () => (name = (await names()).find((one) => !before.includes(one))), { message: 'the device saved a file', timeout: 30_000 }).toBeTruthy();
  return { name: name!, bytes: await device.shell(`cat '${folder}/${name}'`) };
}

const onDevice = process.env.ANDROID_SERIAL ? base.extend<object, { browser: Browser }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright wants the braces
  browser: [async ({}, use) => {
    const { browser, close } = await chromeOnDevice(process.env.ANDROID_SERIAL!);
    await use(browser);
    await close();
  }, { scope: 'worker' }],
}) : base;

export const test = onDevice.extend<WebFixtures, { policyLines: void }>({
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
