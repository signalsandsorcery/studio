/**
 * What the page does about an agent's scene_create, scene_activate and dsl_set_tempo: the scene list, the active
 * scene, the announcements (UIOrchestrator), and that the musician's own Add Scene is not announced.
 * The steps and assertions are the shared flow; this file is Desktop's adapter.
 */
import { test, expect } from './_harness';
import type { ToolResult } from '../fixtures/http-helper';
import { exerciseOrchestration } from '../../flows/orchestration';

const done = (reply: ToolResult): ToolResult => {
  expect(reply, reply.action).toMatchObject({ success: true });
  return reply;
};

test.describe('CLI ↔ UI parity · UIOrchestrator', () => {
  test('an agent\u2019s scene and tempo are shown and announced; the musician\u2019s own Add Scene is not', async ({ cli, page, electronApp }) => {
    await exerciseOrchestration(page, {
      createScene: async name => String(done(await cli.execute('scene_create', { name })).changes?.sceneId),
      activate: async sceneId => { done(await cli.execute('scene_activate', { sceneId })); },
      setTempo: async bpm => { done(await cli.execute('dsl_set_tempo', { bpm })); },
      // The agent's events reach the page by themselves.
      shows: async () => {},
      // The seam is the main process's handler for the page's generate call.
      stubContractGenerator: async reply => {
        await electronApp.evaluate(({ ipcMain }, reply) => {
          const asked: unknown[] = [];
          (globalThis as { contractAsked?: unknown[] }).contractAsked = asked;
          ipcMain.removeHandler('contract-prompt:generate');
          ipcMain.handle('contract-prompt:generate', (_event, params: { sceneId?: string }) => { asked.push(params?.sceneId); return reply; });
        }, reply);
        return () => electronApp.evaluate(() => (globalThis as { contractAsked?: unknown[] }).contractAsked ?? []);
      },
      announces: true,
      newSceneBecomesActive: false,
    });
  });
});
