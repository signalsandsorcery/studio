import { expect, test } from './fixtures/electron-fixture';
import { exerciseSceneCopy } from '../flows/scene-copy';
import { isolated } from './isolated-profile';
import { openPanel, project } from '../flows/studio-page';
import { compose, heard, PARTS, play, tool, type Studio } from './tones';

test.describe('Scene copy in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('a double click on Duplicate makes one copy with its tracks in the source order', async ({ page }) => {
    const made = await page.evaluate(() => (window as unknown as { electronAPI: { binding: {
      newProject(): Promise<{ success: boolean }>;
    } } }).electronAPI.binding.newProject());
    expect(made.success).toBe(true);
    await page.reload();
    await exerciseSceneCopy(page);
  });

  test('Undo of a selected copy selects the scene it came from, Redo selects the copy again', async ({ page }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    // One more scene after it: the neighbour must be the source, not just the scene before.
    await tool(page, 'scene_create', { name: 'Other' });
    await tool(page, 'scene_activate', { sceneId });
    const selected = async () => (await project(page)).active_scene_id;
    const names = async () => Object.fromEntries((await project(page)).scenes.map(scene => [scene.id, (scene as unknown as { display_name: string }).display_name]));
    await openPanel(page, 'scenes');
    const duplicate = page.getByRole('button', { name: 'Duplicate Mix', exact: true });
    await duplicate.click();
    await expect.poll(async () => (await names())[String(await selected())], 'the copy is selected').toBe('Mix (copy)');
    const copy = await selected();
    const step = (which: 'undo' | 'redo') => page.evaluate(w => (window as unknown as Studio & { electronAPI: { undo: { redo(): Promise<{ ok: boolean }> } } }).electronAPI.undo[w](), which);

    expect((await step('undo')).ok).toBe(true);
    await expect.poll(selected, 'the source is selected').toBe(sceneId);
    await expect(duplicate, 'on the page too').toBeVisible();
    await play(page);
    expect((await heard(page, 1)).level, 'and it plays').toBeGreaterThan(-40);
    await play(page);

    expect((await step('redo')).ok, 'selecting made no step: Redo is still there').toBe(true);
    await expect.poll(selected, 'the copy again').toBe(copy);
    await expect(page.getByRole('button', { name: 'Duplicate Mix (copy)', exact: true })).toBeVisible();

    // The same by the agent's tools, and while it plays.
    await play(page);
    expect((await heard(page, 1)).level).toBeGreaterThan(-40);
    await tool(page, 'user_undo', {});
    await expect.poll(selected).toBe(sceneId);
    console.log('MEASURED after Undo while it plays', JSON.stringify(await heard(page, 2)), JSON.stringify(await page.evaluate(() => (window as any).electronAPI.deck.getState?.('loop-a'))).slice(0, 300));
    await tool(page, 'user_undo', { nonce: 1 });
    expect(Object.values(await names()), 'the next Undo is the step before: the other scene').not.toContain('Other');
    expect(await selected()).toBe(sceneId);
  });
});
