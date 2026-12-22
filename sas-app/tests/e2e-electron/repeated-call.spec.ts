import { expect, test } from './fixtures/electron-fixture';
import type { Page } from '@playwright/test';
import { isolated } from './isolated-profile';

/*
 * Row 88: a tool call repeated with the same arguments runs again. The renderer door (`tools:execute`) once answered
 * an identical call from the last one's result for five seconds, so tempo 127, 120, 127 ended at 120 while all three
 * calls said they had worked. Every call here goes through the renderer's real IPC, and the tempo is read back from
 * the project after each one.
 */

type ToolResult = { success: boolean; changes?: Record<string, unknown>; error?: string; message?: string };
type ToolReply = { success: boolean; error?: string; result?: ToolResult };
type Studio = Window & { electronAPI: {
  binding: {
    newProject(): Promise<{ success: boolean; projectId?: string }>;
    getState(): Promise<{ boundProject?: { projectId: string; kind: string } }>;
  };
  projectBinding: { getCurrentProject(): Promise<{ success: boolean; project: { tempo: number; scenes: { id: string }[] } }> };
  tools: { execute(method: string, params?: Record<string, unknown>): Promise<ToolReply> };
} };

async function tool(page: Page, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const reply = await page.evaluate(({ m, p }) => (window as unknown as Studio).electronAPI.tools.execute(m, p), { m: method, p: params });
  const result = reply.result;
  expect(result?.success, `${method}: ${result?.error ?? result?.message ?? reply.error ?? 'refused'}`).toBe(true);
  return result?.changes ?? {};
}

async function project(page: Page): Promise<{ tempo: number; scenes: { id: string }[] }> {
  const r = await page.evaluate(() => (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject());
  expect(r.success).toBe(true);
  return r.project;
}

test.describe('A repeated tool call in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native CI runner required');
  test.setTimeout(120_000);

  test('tempo 127, 120, 127 ends at 127, and two scenes made with the same arguments are two scenes', async ({ page }) => {
    const created = await page.evaluate(async () => {
      const { binding } = (window as unknown as Studio).electronAPI;
      if ((await binding.getState()).boundProject) throw Error('Expected a blank test profile');
      return binding.newProject();
    });
    expect(created.success).toBe(true);
    await expect.poll(() => page.evaluate(async () =>
      (await (window as unknown as Studio).electronAPI.binding.getState()).boundProject,
    )).toMatchObject({ kind: 'core', projectId: created.projectId });

    // Back to back, with no wait between the calls: the old guard's window was five seconds.
    for (const bpm of [127, 120, 127]) {
      await tool(page, 'dsl_set_tempo', { bpm });
      await expect.poll(async () => (await project(page)).tempo, `after dsl_set_tempo ${bpm}`).toBe(bpm);
    }

    // The same call twice, one after the other, is two edits (only a call still running is joined).
    const before = (await project(page)).scenes.length;
    const first = String((await tool(page, 'scene_create', { name: 'Twin' })).sceneId);
    const second = String((await tool(page, 'scene_create', { name: 'Twin' })).sceneId);
    expect(second).not.toBe(first);
    await expect.poll(async () => (await project(page)).scenes.length).toBe(before + 2);
  });
});
