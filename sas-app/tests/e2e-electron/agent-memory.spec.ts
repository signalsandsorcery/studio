import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { apiReady, openPanel, project } from '../flows/studio-page';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, tool } from './tones';

/** What an agent notes down on Desktop is there after the app is started again: goals, decisions, memories, runs, the log switch, a panel switched off. */

const LOOPS = '@signalsandsorcery/loops';
type Api = { electronAPI: {
  logging: { getPath(): Promise<string>; enable(): Promise<unknown> };
  pluginManager: { setEnabled(id: string, on: boolean): Promise<unknown> };
} };

test.describe('What an agent keeps, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('goals, decisions, memories and a run are kept after a restart', async ({ page, electronApp }) => {
    const { sceneId } = await compose(page, name => name, []);
    const goalOf = (changes: Record<string, unknown>) => String(changes.goalId);
    const { path } = await project(page) as unknown as { path: string };
    const { runId, dir } = await tool(page, 'run_start', { label: 'first pass' }) as { runId: string; dir: string };
    const warm = goalOf(await tool(page, 'goal_create', { brief: 'Make the verse warmer', scenes: [sceneId] }));
    await tool(page, 'goal_update', { goal: warm, title: 'A warm verse' });
    await tool(page, 'goal_decide', { goal: warm, choice: 'softer hats', why: 'they were harsh', alternatives: ['no hats'] });
    await tool(page, 'goal_park', { goal: warm, note: 'the bass is next' });
    const idea = goalOf(await tool(page, 'goal_create', { brief: 'A bridge', activate: false }));
    await tool(page, 'goal_activate', { goal: idea });
    const wrong = goalOf(await tool(page, 'goal_create', { brief: 'A drop', activate: false }));
    await tool(page, 'goal_abandon', { goal: wrong, reason: 'not this song' });
    const remember = async (statement: string) => (await tool(page, 'memory_write', { statement, kind: 'preference', source: 'user_said' }) as { memory: { id: string } }).memory.id;
    const kept = await remember('No crash cymbals'), old = await remember('Only minor keys');
    await tool(page, 'memory_retire', { memory: old });
    await tool(page, 'run_end', { runId, status: 'completed', note: 'done' });
    expect(readFileSync(join(dir, 'timeline.jsonl'), 'utf8'), 'the run tells what was done').toContain('A drop');
    expect(JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8'))).toMatchObject({ runId, status: 'completed' });
    await tool(page, 'project_save', {});
    await tool(page, 'project_close', {});

    const { newApp, newPage } = await restartApp(electronApp);
    try {
      await apiReady(newPage);
      await tool(newPage, 'project_open', { path });
      const all = async () => ((await tool(newPage, 'goal_list', { nonce: Math.random() })) as { goals: { id: string; title: string; status: string }[] }).goals
        .map(({ id, title, status }) => [id, title, status]).sort();
      const wanted = [[warm, 'A warm verse', 'paused'], [idea, 'A bridge', 'active'], [wrong, 'A drop', 'abandoned']].sort();
      expect(await all()).toEqual(wanted);
      const warmNow = JSON.stringify(await tool(newPage, 'goal_show', { goal: warm }));
      for (const word of ['Make the verse warmer', 'softer hats', 'they were harsh', 'no hats', 'the bass is next']) expect(warmNow).toContain(word);
      await tool(newPage, 'goal_rebuild', {});
      expect(await all(), 'the same, counted again from what happened').toEqual(wanted);
      const { memories } = await tool(newPage, 'memory_query', {}) as { memories: { id: string }[] };
      expect(memories.map(({ id }) => id)).toEqual([kept]);
    } finally {
      await newApp.close();
    }
  });

  test('the log file stops and starts, and a panel goes and comes, by tools, and the page shows it', async ({ page }) => {
    await compose(page, name => name, []);
    try {
      await logAndPanel(page);
    } finally {
      // Both are kept in the profile, which the next spec of the run shares.
      await page.evaluate(async id => {
        const { logging, pluginManager } = (window as unknown as Api).electronAPI;
        await logging.enable();
        await pluginManager.setEnabled(id, true);
      }, LOOPS);
    }
  });
});

async function logAndPanel(page: Page): Promise<void> {
  const log = await page.evaluate(() => (window as unknown as Api).electronAPI.logging.getPath());
  /** How much the log grows while the app does something that it writes down. */
  const grows = async (page: Page) => {
    const size = () => existsSync(log) ? statSync(log).size : 0, before = size();
    await tool(page, 'scene_create', { name: `Scene ${Math.random()}` });
    await page.waitForTimeout(500);
    return size() - before;
  };
  const shown = async () => {
    await page.keyboard.press('ControlOrMeta+,');
    await page.getByText('General Settings').click();
    const on = await page.getByRole('checkbox', { name: /Enable Application Logs/ }).isChecked();
    await page.keyboard.press('Escape');
    return on;
  };
  expect(await grows(page)).toBeGreaterThan(0);
  await tool(page, 'settings_set', { key: 'loggingEnabled', value: false });
  expect(await grows(page), 'nothing is written').toBe(0);
  expect(await shown()).toBe(false);
  await tool(page, 'settings_set', { key: 'loggingEnabled', value: true });
  expect(await grows(page)).toBeGreaterThan(0);
  expect(await shown()).toBe(true);

  const section = page.getByTestId('accordion-section-samples');
  const listed = async () => ((await tool(page, 'plugin_list', { nonce: Math.random() })) as { plugins: { id: string; enabled: boolean }[] }).plugins.find(({ id }) => id === LOOPS)?.enabled;
  await openPanel(page, 'samples');
  expect(await listed()).toBe(true);
  await tool(page, 'plugin_disable', { pluginId: LOOPS });
  await expect(section, 'the panel is gone').toHaveCount(0);
  expect(await listed()).toBe(false);
  await tool(page, 'plugin_enable', { pluginId: LOOPS });
  await expect(section, 'and back').toBeVisible();
  expect(await listed()).toBe(true);
}
