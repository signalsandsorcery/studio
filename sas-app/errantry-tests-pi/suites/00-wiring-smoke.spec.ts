/**
 * 00-wiring-smoke — runs FIRST. No LLM, no tokens spent.
 *
 * Validates the PI test environment before any scenario that costs money runs:
 *   - Errantry bridge reachable on the configured port
 *   - Bridge smoke checks (including chatPlugin) pass
 *   - S&S API server reachable for direct-seed setup
 *   - PI-CLI tool-surface parity: `/api/v1/actions?scope=scene` is non-empty.
 *     (The full parity check — comparing the chat-plugin's view to the API
 *     view tool-by-tool — is asserted by
 *     `src/main/__tests__/tool-surface-parity.test.ts`, which runs in npm test.
 *     We don't duplicate it here; we just sanity-check that the API is
 *     reachable and producing the same shape the chat-plugin's listAppTools
 *     pulls from at run time.)
 *
 * If this suite fails, every downstream Errantry-PI test will fail too. Fix
 * the wiring here first.
 */
import { test, expect } from '../helpers/playwright-ext.js';

test.describe('wiring', () => {
  test('bridge reports healthy', async ({ app }) => {
    const health = await app.bridge.health();
    expect(health.ok).toBe(true);
  });

  test('bridge smoke-checks pass (includes chatPlugin readiness)', async ({ app }) => {
    const smoke = await app.bridge.smoke();
    // chatPlugin smoke check is registered in src/main/index.ts and checks
    // that PluginRegistry has the '@signalsandsorcery/chat-panel' plugin
    // active. Without this, /errantry/chat would 500 on every test.
    expect(smoke.checks).toMatchObject({
      audioEngine: expect.any(Boolean),
      mainWindow: expect.any(Boolean),
      chatPlugin: expect.any(Boolean),
    });
    // Hard-require chatPlugin to be ready — every PI test depends on it.
    expect(smoke.checks.chatPlugin).toBe(true);
  });

  test('api server /actions reachable and non-empty (scene scope)', async ({ seed }) => {
    const actions = await seed.listActions('scene');
    // Every scene-scoped tool the chat-plugin's PI agent sees is included
    // here. If this is empty the agent's tool list will be empty too.
    expect(actions.length).toBeGreaterThan(0);
    expect(actions[0]).toHaveProperty('name');
  });

  test('db/query endpoint serves a SELECT', async ({ app }) => {
    const { rows } = await app.bridge.dbQuery('SELECT 1 AS one');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ one: 1 });
  });

  test('db/query endpoint rejects writes', async ({ app }) => {
    await expect(app.bridge.dbQuery('DELETE FROM scenes')).rejects.toThrow(
      /Banned|allowed|rejected/i,
    );
  });
});
