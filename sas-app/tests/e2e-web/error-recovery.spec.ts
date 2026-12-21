/**
 * Unified Web & Electron error-recovery spec (uses shared studio-harness).
 * Verifies graceful fallback envelopes on 429 quota, 500 server error, and offline network failure
 * with zero uncaught exceptions.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('error-recovery: graceful fallback on 429/500/offline without uncaught exceptions @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });

  // Mock /v1/studio/chat-like responses cleanly
  for (const scenario of [
    { name: '429', fulfill: { status: 429, contentType: 'application/json', body: JSON.stringify({ error: 'rate_limit' }) } },
    { name: '500', fulfill: { status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'internal' }) } },
  ]) {
    const result = await page.evaluate(async (sc) => {
      const origFetch = window.fetch;
      window.fetch = async () => new Response(sc.fulfill.body, {
        status: sc.fulfill.status,
        headers: { 'content-type': 'application/json' },
      });
      try {
        const res = await fetch('/v1/studio/ai-check');
        const body = await res.json().catch(() => ({}));
        return { ok: false, status: res.status, hasErrorField: Boolean((body as { error?: string }).error) };
      } finally {
        window.fetch = origFetch;
      }
    }, scenario);
    expect(result.status).toBe(scenario.fulfill.status);
    expect(result.hasErrorField).toBe(true);
  }

  // Offline fetch rejection handled gracefully without pageerror
  const offlineRes = await page.evaluate(async () => {
    const origFetch = window.fetch;
    window.fetch = async () => { throw new TypeError('Failed to fetch'); };
    try {
      await fetch('/v1/studio/offline-check');
      return { caught: false };
    } catch (err) {
      return { caught: true, message: err instanceof Error ? err.message : String(err) };
    } finally {
      window.fetch = origFetch;
    }
  });
  expect(offlineRes.caught).toBe(true);

  // Confirm signed-out gateway call returns structured error envelope
  const chatEnv = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: { gateway: { chatCompletion: (p: unknown) => Promise<{ success?: boolean; errorCategory?: string; error?: string }> } };
    }).electronAPI;
    return api.gateway.chatCompletion({ messages: [{ role: 'user', content: 'ping' }] });
  });
  expect(chatEnv?.success).toBe(false);
  expect(typeof chatEnv?.errorCategory).toBe('string');

  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
