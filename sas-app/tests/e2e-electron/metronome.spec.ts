import { expect, restartApp, test } from './fixtures/electron-fixture';
import type { Page } from '@playwright/test';
import { exerciseMetronome, type MetronomeHost } from '../flows/metronome';

/*
 * The metronome's switch on Desktop. The steps and assertions are the shared flow
 * (tests/flows/metronome.ts); this file is Desktop's adapter: the door is the agent tools `metronome_get` and
 * `metronome_set` through the renderer's real IPC, the same tools the button calls.
 *
 * On an engine that has no click yet the flow takes its other branch: the button is shown disabled and says why, a
 * switch is refused, nothing is faked. With an engine that clicks it runs the whole flow.
 */

type Result = { success: boolean; changes?: Record<string, unknown>; error?: string; message?: string };
/** `tools:execute` wraps the tool's own answer in `result`; a call that threw has none. */
type Reply = { success: boolean; error?: string; result?: Result };
type Studio = { electronAPI: {
  binding: {
    newProject(): Promise<{ success: boolean; projectId?: string }>;
    getState(): Promise<{ boundProject?: { projectId: string; kind: string } }>;
  };
  tools: { execute(method: string, params?: Record<string, unknown>): Promise<Reply> };
} };

/** One tool call through the renderer's real IPC: the tool's own answer, a refusal included. */
async function tool(page: Page, method: string, params: Record<string, unknown> = {}): Promise<Result> {
  const reply = await page.evaluate(({ m, p }) => (window as unknown as Studio).electronAPI.tools.execute(m, p), { m: method, p: params });
  expect(reply.result, `${method}: ${reply.error ?? 'no answer'}`).toBeDefined();
  return reply.result ?? { success: false };
}

const apiReady = (page: Page) => page.waitForFunction(() => !!(window as unknown as Partial<Studio>).electronAPI?.tools);

const host = (page: Page): MetronomeHost => ({
  toggle: () => page.getByTestId('desktop-metronome-toggle'),
  supported: async () => (await tool(page, 'metronome_get')).changes?.supported === true,
  enabled: async () => (await tool(page, 'metronome_get')).changes?.enabled === true,
  set: async enabled => {
    const r = await tool(page, 'metronome_set', { enabled });
    return { ok: r.success && r.changes?.enabled === enabled, ...(r.message ? { message: r.message } : {}) };
  },
  reload: async () => {
    await page.reload();
    await apiReady(page);
    await expect(page.getByTestId('desktop-metronome-toggle')).toBeVisible();
  },
  // An agent's switch reaches the button by the setting's event.
  buttonFollowsDoor: true,
  // The test window keeps its size.
  sizes: [],
});

test.describe('the metronome on Desktop', () => {
  test('off by default, switched by the tools and by the button, kept across a reload; or, without a click in the engine, says so', async ({ page }) => {
    const created = await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject());
    expect(created.success).toBe(true);
    await expect.poll(() => page.evaluate(async () =>
      (await (window as unknown as Studio).electronAPI.binding.getState()).boundProject,
    )).toMatchObject({ kind: 'core', projectId: created.projectId });

    await exerciseMetronome(page, host(page));
  });

  test('the switch is kept when the app is quit and started again, on and off', async ({ page, electronApp }) => {
    // Two restarts of the whole app, each with its own engine.
    const created = await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject());
    expect(created.success).toBe(true);
    test.skip(!(await host(page).supported()), 'this engine has no click to keep');
    expect(await host(page).set(true), 'switched on').toMatchObject({ ok: true });

    let app = electronApp;
    for (const kept of [true, false]) {
      const next = await restartApp(app);
      app = next.newApp;
      try {
        await apiReady(next.newPage);
        const again = host(next.newPage);
        await expect.poll(() => again.supported(), 'the new engine is up').toBe(true);
        // `metronome_get` answers with the engine's own state, and the engine is a new process: off unless it was told.
        expect(await again.enabled(), `the engine is ${kept ? 'on' : 'off'} after a restart`).toBe(kept);
        await expect(again.toggle(), 'the button agrees').toHaveAttribute('aria-pressed', String(kept));
        if (kept) expect(await again.set(false), 'switched off').toMatchObject({ ok: true });
      } catch (error) {
        await app.close();
        throw error;
      }
    }
    await app.close();
  });
});
