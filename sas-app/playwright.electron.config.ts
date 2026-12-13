/**
 * Playwright configuration for Electron-native E2E tests
 *
 * This config uses Playwright's _electron.launch() API to test the full Electron app
 * instead of just the renderer via web server: the CLI / UI parity specs
 * (tests/e2e-electron/cli-ui-parity) drive the app through IPC and the HTTP door.
 *
 * Run with: npm run test:e2e:electron (after npm run build).
 */

import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e-electron',

  // Long timeout: the app boots and the parity specs run real tool calls
  timeout: 300000, // 5 minutes per test

  expect: {
    timeout: 60000, // 1 minute for assertions
  },

  // CRITICAL: Tests must run serially - they modify global state
  fullyParallel: false,
  workers: 1,

  // Never retry destructive tests
  retries: 0,

  // Don't fail on CI even if tests skip (they should skip on CI)
  forbidOnly: false,

  reporter: [
    ['html', { open: 'never', outputFolder: 'playwright-report-electron' }],
    ['list'],
  ],

  // No webServer config - we launch Electron directly via _electron.launch()
  // in the electron-fixture.ts
});
