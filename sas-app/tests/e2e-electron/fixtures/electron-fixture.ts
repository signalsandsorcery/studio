/**
 * Playwright fixture for Electron-native testing
 *
 * Launches the full Electron app with _electron.launch() API
 * to enable testing of IPC handlers, electron-store, and file system operations.
 */

import { test as base, _electron as electron, ElectronApplication, Page } from '@playwright/test';
import * as fs from 'fs/promises';
import * as path from 'path';
import { isolated, isolatedWithPlugins } from '../isolated-profile';
import { resetDisposableDir } from './disposable-dir';
import { keepControls, watchControls } from './pressed-controls';

/** The isolated userData folder, when a test asks for one. */
// Runs side by side each need their own folder (and SAS_API_PORT).
const TEST_DATA_DIR = process.env.LAB_DATA_DIR ?? '/tmp/sas-e2e-test-data';

// Re-export expect for convenience
export { expect } from '@playwright/test';

/**
 * Custom fixture type with Electron-specific properties
 */
interface ElectronFixtures {
  electronApp: ElectronApplication;
  page: Page;
}

/**
 * Path to the built Electron main process
 * Tests require running `npm run build` first
 */
function getMainProcessPath(): string {
  // In the test directory, go up to project root, then to dist
  return path.resolve(__dirname, '../../../dist/main/index.js');
}

/**
 * Extended test with Electron fixtures
 */
export const test = base.extend<ElectronFixtures>({
  /**
   * Launch Electron app with test isolation
   */
  // eslint-disable-next-line no-empty-pattern
  electronApp: async ({}, use, testInfo) => {
    // Only the disposable native runner may launch the real app: any other machine can be a workstation with real
    // projects (isolated-profile.ts). Every spec that uses this fixture skips here, before anything is deleted or
    // started, so a spec cannot forget the guard.
    testInfo.skip(!isolated && !isolatedWithPlugins, 'Dedicated isolated native CI runner required');

    // Clean test data directory for store isolation: only a folder this fixture made (disposable-dir.ts).
    await resetDisposableDir(TEST_DATA_DIR);

    const mainPath = getMainProcessPath();
    const useIsolatedData = process.env.E2E_ISOLATED_DATA === 'true';
    console.log(`[ElectronFixture] Launching app from: ${mainPath}`);
    console.log(`[ElectronFixture] Data isolation: ${useIsolatedData ? `ENABLED (${TEST_DATA_DIR})` : 'DISABLED (using real userData)'}`);
    console.log(`[ElectronFixture] E2E test mode: ${process.env.E2E_TEST_MODE === 'true' ? 'ENABLED' : 'disabled'}`);
    if (!useIsolatedData) {
      console.log(`[ElectronFixture] NOTE: Using real user data for proper MCP/bridge initialization`);
    }

    // Check if the build exists
    try {
      await fs.access(mainPath);
    } catch {
      throw new Error(
        `Electron main process not found at ${mainPath}. ` +
          'Run "npm run build" before running E2E tests.'
      );
    }

    // Launch Electron with test environment
    // Note: NODE_ENV must be 'production' to load from dist/renderer/index.html
    // instead of trying to connect to Vite dev server at localhost:5173
    //
    // Isolated userData only when a test asks for it (useIsolatedData).
    const app = await electron.launch({
      // Chromium switches for this run, such as software WebGL on a computer without a graphics card
      args: [...(process.env.STUDIO_E2E_CHROMIUM_SWITCHES?.split(' ').filter(Boolean) ?? []), mainPath],
      env: {
        ...process.env,
        // A custom userData path only when a test asks for one
        ...(useIsolatedData ? { ELECTRON_USER_DATA_PATH: TEST_DATA_DIR } : {}),
        // Must be 'production' to use loadFile() instead of loadURL() to Vite
        NODE_ENV: 'production',
        // Disable single instance lock for testing
        ELECTRON_DISABLE_SINGLE_INSTANCE: 'true',
        // E2E test mode - checked by main process and passed to renderer
        E2E_TEST_MODE: process.env.E2E_TEST_MODE || 'false',
      },
    });

    console.log('[ElectronFixture] Electron app launched');

    await watchControls(app.context(), testInfo);
    await use(app);
    keepControls(testInfo);

    // Cleanup
    console.log('[ElectronFixture] Closing Electron app');
    await app.close();
  },

  /**
   * Get the main window's page (not DevTools)
   */
  page: async ({ electronApp }, use) => {
    // Wait for windows to appear
    // The app opens both the main window and DevTools
    // We need to find the main content window, not DevTools
    let page = await electronApp.firstWindow();

    // Check if this is DevTools (DevTools URLs contain 'devtools://')
    const url = page.url();
    console.log(`[ElectronFixture] First window URL: ${url}`);

    if (url.includes('devtools://')) {
      console.log('[ElectronFixture] First window is DevTools, waiting for main window...');
      // Wait for another window
      const windows = await electronApp.windows();
      for (const win of windows) {
        const winUrl = win.url();
        console.log(`[ElectronFixture] Checking window URL: ${winUrl}`);
        if (!winUrl.includes('devtools://')) {
          page = win;
          break;
        }
      }

      // If still no main window found, wait for it
      if (page.url().includes('devtools://')) {
        console.log('[ElectronFixture] Waiting for main window to appear...');
        page = await electronApp.waitForEvent('window', {
          predicate: (win) => !win.url().includes('devtools://'),
          timeout: 30000,
        });
      }
    }

    // Wait for the page to be ready
    await page.waitForLoadState('domcontentloaded');
    console.log('[ElectronFixture] Page loaded');
    console.log(`[ElectronFixture] Final page URL: ${page.url()}`);

    // Wait a bit more for React to render
    await page.waitForTimeout(3000);

    // Note: E2E test mode is now injected via preload script (process.env.E2E_TEST_MODE)
    // This happens before React renders, so no need to inject it here
    if (process.env.E2E_TEST_MODE === 'true') {
      console.log('[ElectronFixture] E2E test mode active (injected via preload)');
    }

    // Take a screenshot for debugging
    const screenshotPath = `${TEST_DATA_DIR}-screen.png`;
    await page.screenshot({ path: screenshotPath });
    console.log(`[ElectronFixture] Screenshot saved to: ${screenshotPath}`);

    // Log page content for debugging
    const bodyText = await page.locator('body').innerText().catch(() => 'Could not get body text');
    console.log('[ElectronFixture] Page content preview:', bodyText.substring(0, 500));

    await use(page);
  },
});

/**
 * Helper to wait for an element to be visible and optionally click it
 */
export async function waitAndClick(
  page: Page,
  selector: string,
  options: { timeout?: number } = {}
): Promise<void> {
  const element = page.locator(selector);
  await element.waitFor({ state: 'visible', timeout: options.timeout ?? 30000 });
  await element.click();
}

/**
 * Helper to wait for text to appear on the page
 */
export async function waitForText(
  page: Page,
  text: string | RegExp,
  options: { timeout?: number } = {}
): Promise<void> {
  await page.getByText(text).waitFor({ state: 'visible', timeout: options.timeout ?? 30000 });
}

/**
 * Helper to restart the Electron app
 * Returns a new page object for continued testing
 *
 * Usage:
 * ```typescript
 * const { newApp, newPage } = await restartApp(electronApp);
 * // Use newPage for assertions
 * // Don't forget to close newApp at the end
 * ```
 */
export async function restartApp(
  currentApp: ElectronApplication
): Promise<{ newApp: ElectronApplication; newPage: Page }> {
  console.log('[ElectronFixture] Restarting app...');

  // Close current app
  await currentApp.close();

  // Wait for clean shutdown
  await new Promise((r) => setTimeout(r, 2000));

  // Get the main process path
  const mainPath = path.resolve(__dirname, '../../../dist/main/index.js');

  // Relaunch with same configuration, on the same userData folder (it is not emptied: what the app kept is the point)
  const newApp = await electron.launch({
    args: [...(process.env.STUDIO_E2E_CHROMIUM_SWITCHES?.split(' ').filter(Boolean) ?? []), mainPath],
    env: {
      ...process.env,
      ...(process.env.E2E_ISOLATED_DATA === 'true' ? { ELECTRON_USER_DATA_PATH: TEST_DATA_DIR } : {}),
      NODE_ENV: 'production',
      ELECTRON_DISABLE_SINGLE_INSTANCE: 'true',
      E2E_TEST_MODE: 'true',
    },
  });

  console.log('[ElectronFixture] App relaunched');
  await watchControls(newApp.context(), base.info());

  // Get the main window (not DevTools)
  let page = await newApp.firstWindow();
  const url = page.url();

  if (url.includes('devtools://')) {
    console.log('[ElectronFixture] First window is DevTools, waiting for main window...');
    const windows = await newApp.windows();
    for (const win of windows) {
      const winUrl = win.url();
      if (!winUrl.includes('devtools://')) {
        page = win;
        break;
      }
    }

    if (page.url().includes('devtools://')) {
      page = await newApp.waitForEvent('window', {
        predicate: (win) => !win.url().includes('devtools://'),
        timeout: 30000,
      });
    }
  }

  // Wait for page to be ready
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(3000);

  console.log('[ElectronFixture] App restarted successfully');

  return { newApp, newPage: page };
}
