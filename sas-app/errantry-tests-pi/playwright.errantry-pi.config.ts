import { defineConfig } from '@playwright/test';

/**
 * Playwright config for the Errantry-PI agent-surface usability test suite.
 *
 * Sibling to errantry-tests/ but drives the chat-plugin's in-process PI
 * agent (Gemini-driven AgentLoop) instead of the `sas` CLI subprocess.
 * No outer test LLM — tests POST a natural-language message to the
 * bridge's /errantry/chat endpoint and inspect the AgentLoopEvent trace.
 *
 * Boot S&S in a separate terminal first (same boot as the CLI suite —
 * both bridge routes get installed together):
 *   ERRANTRY_TEST=1 ENABLE_TEST_SERVER=true npm run electron:dev
 *
 * Then in this terminal:
 *   npm run test:errantry-pi            # full suite (costs Gemini tokens)
 *   npm run test:errantry-pi:smoke      # wiring check only, no LLM
 *   npm run test:errantry-pi:ui         # Playwright UI mode for debugging
 *
 * See errantry-tests-pi/README.md for the friction-reduction loop and
 * sas-app/CLAUDE.md § "Errantry — agent-surface usability tests"
 * for surface-pairing guidance.
 */
export default defineConfig({
  testDir: './suites',
  testMatch: /.*\.spec\.ts$/,

  // Preflight: verify bridge + app + the AgentLoop→Gemini leg with ONE cheap
  // probe before any spec runs. A dead LLM leg (gateway auth, boot state)
  // otherwise burns ~10 min producing 120 opaque failures and an invalid
  // baseline (see the 2026-07-03 incident note in reporters/baseline-validity.ts).
  // The smoke script sets ERRANTRY_PI_SKIP_PREFLIGHT=1 — the wiring tier is
  // deliberately LLM-free and must stay runnable when the LLM leg is down.
  globalSetup: './global-setup.ts',

  // Suite-level restore: hand the live session back to the project the user
  // had open before the first fixture mount (POST /errantry/restore). See
  // global-teardown.ts for the 2026-07-25 hijack incident this prevents.
  globalTeardown: './global-teardown.ts',

  // LLM-driven tests are slow and rate-limit-sensitive — serialize them.
  fullyParallel: false,
  workers: 1,

  // Each scenario can take a minute or more (5–10 PI iterations × Gemini latency).
  timeout: 5 * 60_000,

  // Tests that hit Gemini shouldn't auto-retry — flaky retries waste tokens.
  retries: 0,

  reporter: [
    ['list'],
    ['html', { open: 'on-failure', outputFolder: 'errantry-tests-pi/.report' }],
    ['./reporters/metrics-reporter.ts'],
  ],

  use: {
    // Where the @errantry/electron-bridge listens (set in src/main/index.ts).
    // Override with ERRANTRY_BRIDGE_URL when needed (e.g. CI on a non-default port).
    // @ts-expect-error — option declared in fixtures
    errantryBridgeUrl: process.env.ERRANTRY_BRIDGE_URL ?? 'http://127.0.0.1:7656',
    // S&S HTTP API server (host the agent's tools live on). Used by the seed
    // helper to set up scene/track state directly through ToolRegistry,
    // bypassing the LLM. Defaults to the port the api-server binds to when
    // ENABLE_TEST_SERVER=true. The errantryBridgeUrl ts-expect-error above
    // covers this assignment too — both keys are declared on the fixture
    // type but neither is a built-in Playwright option.
    sasApiUrl: process.env.SAS_API_URL ?? 'http://127.0.0.1:7655',
    trace: 'on-first-retry',
    video: 'off',
  },

  // The `app` fixture additionally polls /errantry/health per-worker and
  // fails fast with a clear "boot S&S with ERRANTRY_TEST=1" message if the
  // bridge isn't reachable (belt to the globalSetup preflight's braces).
});
