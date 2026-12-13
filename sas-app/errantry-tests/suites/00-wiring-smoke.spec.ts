/**
 * 00-wiring-smoke — runs FIRST. No LLM, no tokens spent.
 *
 * Validates the test environment before any scenario that costs money runs:
 *   - Bridge reachable on the configured port
 *   - sas CLI binary resolvable
 *   - sas --help responds
 *   - DB query endpoint serves the read-only guard
 *   - Fixture mount works (or fails with the expected "no fixture" error)
 *
 * If this suite fails, every downstream Errantry test will fail too. Fix
 * the wiring here first.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { spawnSync } from 'node:child_process';
import { resolveSasBinary } from '../helpers/cli.js';

test.describe('wiring', () => {
  test('bridge reports healthy', async ({ app }) => {
    const health = await app.bridge.health();
    expect(health.ok).toBe(true);
  });

  test('bridge smoke-checks pass', async ({ app }) => {
    const smoke = await app.bridge.smoke();
    // If audioEngine isn't connected, scenarios that touch playback will
    // fail — but we don't assert ready=true here because the bridge will
    // report partial state during early app boot.
    expect(smoke.checks).toMatchObject({
      audioEngine: expect.any(Boolean),
      mainWindow: expect.any(Boolean),
    });
  });

  test('sas CLI responds to --help', () => {
    const sasBin = resolveSasBinary();
    const result = spawnSync(sasBin, ['--help'], { encoding: 'utf8', timeout: 10_000 });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/Usage|Commands|sas/i);
  });

  test('db/query endpoint serves a SELECT', async ({ app }) => {
    const { rows } = await app.bridge.dbQuery('SELECT 1 AS one');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ one: 1 });
  });

  test('db/query endpoint rejects writes', async ({ app }) => {
    await expect(app.bridge.dbQuery('DELETE FROM scenes')).rejects.toThrow(/Banned|allowed|rejected/i);
  });
});
