/**
 * What the page does about an agent's scene_create, scene_activate and dsl_set_tempo: the scene list, the active
 * scene, the announcements (UIOrchestrator), and that the musician's own Add Scene is not announced.
 * The steps and assertions are the shared flow; this file is Desktop's adapter.
 */
import { test, expect } from './_harness';
import type { ToolResult } from '../fixtures/http-helper';
import type { ElectronApplication } from '@playwright/test';
import { exerciseContractOneUndo, exerciseOrchestration, exerciseRefusedContract, exerciseTempoLock, type ContractHost } from '../../flows/orchestration';

const done = (reply: ToolResult): ToolResult => {
  expect(reply, reply.action).toMatchObject({ success: true });
  return reply;
};

/** Desktop's seams are the main process's handlers for the page's calls. */
const contractSeams = (electronApp: ElectronApplication): ContractHost => ({
  stubContractGenerator: async reply => {
    await electronApp.evaluate(({ ipcMain }, reply) => {
      const asked: unknown[] = [];
      (globalThis as { contractAsked?: unknown[] }).contractAsked = asked;
      ipcMain.removeHandler('contract-prompt:generate');
      ipcMain.handle('contract-prompt:generate', (_event, params: { sceneId?: string }) => { asked.push(params?.sceneId); return reply; });
    }, reply);
    return () => electronApp.evaluate(() => (globalThis as { contractAsked?: unknown[] }).contractAsked ?? []);
  },
  refuseContractPrompt: error => electronApp.evaluate(({ ipcMain }, error) => {
    ipcMain.removeHandler('project-binding:save-scene-contract-prompt');
    ipcMain.handle('project-binding:save-scene-contract-prompt', () => ({ success: false, error }));
  }, error),
});

test.describe('CLI ↔ UI parity · UIOrchestrator', () => {
  test('an agent\u2019s scene and tempo are shown and announced; the musician\u2019s own Add Scene is not', async ({ cli, page, electronApp }) => {
    await exerciseOrchestration(page, {
      createScene: async name => String(done(await cli.execute('scene_create', { name })).changes?.sceneId),
      activate: async sceneId => { done(await cli.execute('scene_activate', { sceneId })); },
      setTempo: async bpm => { done(await cli.execute('dsl_set_tempo', { bpm })); },
      ...contractSeams(electronApp),
      announces: true,
    });
  });

  test('a contract whose prompt the store refuses leaves the scene as it was, and says so once', async ({ page, electronApp }) => {
    await exerciseRefusedContract(page, contractSeams(electronApp));
  });

  test('a refused description that also set the length and the meter is taken back whole', async ({ page, electronApp }) => {
    await exerciseRefusedContract(page, contractSeams(electronApp), 'length and meter too');
  });

  test('one description is one Undo: it restores key, chords, genre, prompt, length, meter and tempo, and one Redo returns them', async ({ page, electronApp }) => {
    await exerciseContractOneUndo(page, contractSeams(electronApp));
  });

  test('the second scene holds the tempo, whatever its description asks for, and deleting it frees the tempo', async ({ page, electronApp }) => {
    await exerciseTempoLock(page, contractSeams(electronApp));
  });
});
