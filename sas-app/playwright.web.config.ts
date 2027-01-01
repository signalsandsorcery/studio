/**
 * Playwright configuration for Web Lab E2E tests (dual-target alongside playwright.electron.config.ts).
 *
 * Runs shared UI/workflow specs against WEB_LAB_URL (default http://127.0.0.1:12865/lab/)
 * while skipping desktop-only CLI HTTP door, native VST3, and OS filesystem specs via tags.
 *
 * Run with:
 *   WEB_STUDIO_SAMPLER=1 WEB_LAB_URL=http://127.0.0.1:12865/lab/ npx playwright test -c playwright.web.config.ts
 * The page needs the Grimoire engine: see tests/e2e-web/require-engine.ts.
 */

import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e-web',
  // Stops the run, with words, when the page has no real audio engine.
  globalSetup: './tests/e2e-web/require-engine.ts',
  timeout: 60000,
  expect: {
    timeout: 15000,
  },
  // Explicitly skip desktop-only / native plugin / CLI HTTP door / OS FS specs
  grepInvert: /@desktop-only|@cli-http|@native-vst|@os-fs/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  reporter: [
    ['html', { open: 'never', outputFolder: 'playwright-report-web' }],
    ['list'],
  ],
  use: {
    ...devices['Desktop Chrome'],
    ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
    headless: true,
    launchOptions: {
      args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
    },
  },
});
