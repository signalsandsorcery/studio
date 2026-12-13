import { defineConfig } from '@playwright/test';

/**
 * Playwright config for the Errantry agent-CLI usability test suite.
 *
 * Boot S&S in a separate terminal first:
 *   ERRANTRY_TEST=1 ENABLE_TEST_SERVER=true npm run electron:dev
 *
 * Then in this terminal:
 *   npm run test:errantry            # full suite
 *   npm run test:errantry:smoke      # just the wiring check
 *   npm run test:errantry:ui         # Playwright UI mode for debugging
 */
export default defineConfig({
  testDir: './suites',
  testMatch: /.*\.spec\.ts$/,

  // LLM-driven tests are slow and rate-limit-sensitive — serialize them.
  fullyParallel: false,
  workers: 1,

  // Each scenario can take a minute or more (10–15 turns × API latency).
  timeout: 5 * 60_000,

  // Tests that hit OpenAI shouldn't auto-retry — flaky retries waste tokens.
  retries: 0,

  // Suite-level restore: hand the live session back to the project the user
  // had open before the first fixture mount (POST /errantry/restore). Same
  // hijack-prevention as the PI suite — see global-teardown.ts.
  globalTeardown: './global-teardown.ts',

  reporter: [
    ['list'],
    ['html', { open: 'on-failure', outputFolder: 'errantry-tests/.report' }],
    ['./reporters/metrics-reporter.ts'],
  ],

  use: {
    // Where the @errantry/electron-bridge listens (set in src/main/index.ts).
    // Override with ERRANTRY_BRIDGE_URL when needed (e.g. CI on a non-default port).
    // @ts-expect-error — option declared in @errantry/playwright fixtures
    errantryBridgeUrl: process.env.ERRANTRY_BRIDGE_URL ?? 'http://127.0.0.1:7656',
    trace: 'on-first-retry',
    video: 'off',
  },

  // The `app` fixture polls /errantry/health per-worker and fails fast with a
  // clear "boot S&S with ERRANTRY_TEST=1" message if the bridge isn't reachable.
});
