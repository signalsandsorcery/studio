import { writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { openPanel, project, rows, standsStill, SYNTH } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, heard, master, panel, PARTS, play, reopen, silent, tone, tool } from './tones';

/*
 * What a musician does by hand many times a day and only tools did in the other specs: naming and deleting a scene,
 * copying a track, listening to a loop before it is taken, and making a transition scene.
 */

const LOOPS = '@signalsandsorcery/loops';
type Scene = { id: string; length_bars: number };
const scenes = async (page: Page) => (await project(page)).scenes as Scene[];
const step = (page: Page, which: 'undo' | 'redo') => page.evaluate(which =>
  (window as unknown as { electronAPI: { undo: Record<'undo' | 'redo', () => Promise<{ ok: boolean }>> } }).electronAPI.undo[which](), which);
const names = (page: Page) => page.getByLabel('Scene name').evaluateAll(all => all.map(field => (field as HTMLInputElement).value));

test.describe('The everyday work by hand in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(170_000);

  test('a scene named and deleted, a track copied, a loop listened to, a transition scene made: heard, or there after a reopen', async ({ page }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const chorus = String((await tool(page, 'scene_create', { name: 'Chorus' })).sceneId);
    await tool(page, 'scene_activate', { sceneId: chorus });
    await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C - F - G - C', genre: 'house' });
    await tool(page, 'scene_activate', { sceneId });
    await expect.poll(() => names(page)).toEqual(expect.arrayContaining(['Mix', 'Chorus']));

    // Its name, typed over the old one.
    const name = page.getByLabel('Scene name').nth((await names(page)).indexOf('Mix'));
    await name.fill('Verse');
    await name.press('Enter');
    await expect.poll(async () => ((await tool(page, 'scene_get_all', { nonce: Math.random() })).scenes as { name: string; displayName?: string }[])
      .map(scene => scene.displayName ?? scene.name)).toContain('Verse');

    // Copy on a track: as loud again, with the sound of the first.
    await openPanel(page, 'synths');
    await play(page);
    const one = (await heard(page)).level;
    expect(one, 'the track is heard').toBeGreaterThan(-40);
    const copy = page.getByTestId('sdk-copy-button').first();
    await standsStill(copy);
    await copy.click();
    await expect.poll(async () => (await rows(page)).length, 'the copy has its row').toBe(2);
    await expect.poll(async () => (await heard(page)).level - one, { message: 'two equal tracks', timeout: 20_000 }).toBeGreaterThan(5);
    await play(page);
    await silent(page, 'stopped');

    // A loop, listened to in the list and stopped again. It is not in the scene.
    const file = info.outputPath('Tone loop 120bpm.wav');
    writeFileSync(file, tone(600, 0.1));
    await panel(page, LOOPS, sceneId, 'importSamples', [file]);
    await openPanel(page, 'loops');
    await page.getByTestId('add-sample-button').click();
    const listen = page.getByTestId('sample-picker').getByTestId('sample-preview-button').first();
    await standsStill(listen);
    await listen.click();
    await expect.poll(() => master(page), 'the loop is heard').toBeGreaterThan(-40);
    await listen.click();
    await silent(page, 'the loop is stopped');
    expect(await panel(page, LOOPS, sceneId, 'getPluginTracks'), 'only listened to').toEqual([]);

    // A transition scene from one to the other.
    const before = (await scenes(page)).map(scene => scene.id);
    await openPanel(page, 'chords');
    await page.getByTestId('create-transition-btn').click();
    await page.getByTestId('create-transition-modal-source-select').selectOption(sceneId);
    await page.getByTestId('create-transition-modal-target-select').selectOption(chorus);
    await page.getByTestId('create-transition-modal-bars-option-8').click();
    await page.getByTestId('create-transition-modal-create-btn').click();
    await expect(page.getByTestId('create-transition-modal'), 'made').toHaveCount(0, { timeout: 40_000 });
    const made = (await scenes(page)).filter(scene => !before.includes(scene.id));
    expect(made.map(scene => scene.length_bars), 'one scene, as long as asked').toEqual([8]);
    const badge = page.getByTestId('vertical-scene-nav-transition-badge');
    await expect(badge, 'the page shows it as a transition').toHaveCount(1);

    // Deleted by hand, brought back by Undo, deleted again by Redo.
    await tool(page, 'scene_activate', { sceneId: made[0]!.id });
    const there = async () => (await scenes(page)).some(scene => scene.id === made[0]!.id);
    await page.getByTestId('vertical-scene-nav-delete-btn').click();
    await expect(page.getByTestId('scene-delete-confirm-message')).toContainText('Undo brings it back');
    await page.getByTestId('scene-delete-confirm-confirm').click();
    await expect.poll(there, 'deleted').toBe(false);
    await expect(badge).toHaveCount(0);
    expect(await step(page, 'undo')).toMatchObject({ ok: true });
    await expect.poll(there, 'one Undo').toBe(true);
    await expect(badge).toHaveCount(1);
    expect(await step(page, 'redo')).toMatchObject({ ok: true });
    await expect.poll(there).toBe(false);

    await reopen(page, sceneId);
    await expect.poll(async () => (await names(page)).sort(), 'the names, and no transition').toEqual(['Chorus', 'Verse']);
    expect(await panel(page, SYNTH, sceneId, 'getPluginTracks'), 'the copy is saved').toHaveLength(2);
  });
});
