import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { apiReady, openPanel } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { flac, panel, pitchOf, tone, tool, withoutOwnSounds } from './tones';

/*
 * A musician's own folder of samples becomes a library, by hand: the panel's button, the folder, the review, Import.
 * A track then plays one of its sounds, judged by the pitch of the rendered track. The folder it came from may go, and
 * so may the pack: the song keeps its own copy.
 */

const INSTRUMENTS = '@signalsandsorcery/instrument-generator';
type Pack = { packId: string; displayName: string; fileCount: number };
type App = { electronAPI: {
  binding: { newProject(): Promise<{ success: boolean }> };
  projectBinding: { getCurrentProject(): Promise<{ project: { active_scene_id: string | null } }> };
  invoke(channel: string, ...args: unknown[]): Promise<{ success: boolean; packs?: Pack[]; error?: string }>;
} };

const packs = async (page: Page) => (await page.evaluate(() => (window as unknown as App).electronAPI.invoke('user-samples:list-packs'))).packs ?? [];
const pitch = async (page: Page, trackId: string) => {
  const { audio } = await tool(page, 'sas_render_preview', { trackId, refresh: true, nonce: Math.random() });
  return pitchOf(fileURLToPath((audio as { url: string }).url));
};

test.describe('Own samples in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(110_000);

  test('a folder is imported by hand, a track plays from it, and the song keeps the sound without it', async ({ page, electronApp }, info) => {
    const name = `My sounds ${Date.now()}`, folder = info.outputPath(name), first = info.outputPath('first.wav');
    mkdirSync(join(folder, 'Bass'), { recursive: true });
    writeFileSync(join(folder, 'Bass', 'Deep C4.wav'), tone(480, 0.1));
    writeFileSync(join(folder, 'Bass', 'notes.txt'), 'no sample');
    writeFileSync(first, tone(240, 0.1));

    expect((await page.evaluate(() => (window as unknown as App).electronAPI.binding.newProject())).success).toBe(true);
    const sceneId = String((await tool(page, 'scene_create', { name: 'Verse' })).sceneId);
    await tool(page, 'scene_activate', { sceneId });
    await expect.poll(async () => (await page.evaluate(() => (window as unknown as App).electronAPI.projectBinding.getCurrentProject())).project.active_scene_id).toBe(sceneId);
    await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C - F - G - C', genre: 'house' });
    const { id } = await panel(page, INSTRUMENTS, sceneId, 'createTrack', { name: 'Low', role: 'bass' }) as { id: string };
    await panel(page, INSTRUMENTS, sceneId, 'setTrackInstrumentSampler', id, { name: 'First', zones: [{ samplePath: first, rootKey: 60, minKey: 0, maxKey: 127 }] });
    await panel(page, INSTRUMENTS, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 8, velocity: 100 }] });
    const before = await pitch(page, id);

    // The offer to import is there while one has no sounds of one's own: those of an earlier test go.
    await withoutOwnSounds(page);
    await page.reload();
    await apiReady(page);
    await openPanel(page, 'instruments');
    // Only the OS picker is replaced.
    await electronApp.evaluate(({ dialog }, picked) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as typeof dialog.showOpenDialog;
    }, folder);
    await page.getByTestId('import-own-samples-cta-instruments').click();
    await expect(page.getByLabel('Import folder Bass as')).toBeVisible();
    await page.getByRole('button', { name: 'Import 1', exact: true }).click();
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    const pack = (await packs(page)).find((one) => one.displayName === name)!;
    expect(pack).toMatchObject({ fileCount: 1 });
    const remove = () => page.evaluate((packId) => (window as unknown as App).electronAPI.invoke('user-samples:remove-pack', packId), pack.packId);
    try {
      rmSync(folder, { recursive: true });
      // The panel shuffles within a track's category, which it sets when it makes a part.
      await panel(page, INSTRUMENTS, sceneId, 'setSceneData', sceneId, `track:${id}:category`, 'basses');
      await page.reload();
      await apiReady(page);
      await openPanel(page, 'instruments');
      await expect(async () => {
        await page.getByTestId('accordion-section-instruments').getByTestId('sdk-shuffle-button').click(); // the panel may still read its library
        expect(Math.abs(await pitch(page, id) - 2 * before), 'the track plays the imported sound').toBeLessThanOrEqual(2);
      }).toPass({ timeout: 20_000 });
      // The engine plays samples itself: the panel adds a track on a computer without the synth, too.
      const count = async () => ((await panel(page, INSTRUMENTS, sceneId, 'getPluginTracks')) as unknown[]).length;
      expect(await count()).toBe(1);
      await page.getByTestId('add-instrument-track-button').click();
      await expect.poll(count, 'one more track').toBe(2);
    } catch (err) {
      await remove(); // the library is the profile's, not the project's: leave none behind
      throw err;
    }

    const removed = await remove();
    expect(removed.success, removed.error).toBe(true);
    expect((await packs(page)).map((one) => one.packId)).not.toContain(pack.packId);
    expect(Math.abs(await pitch(page, id) - 2 * before), 'the song has its own copy').toBeLessThanOrEqual(2);
  });

  test('a folder of loops is imported by hand, and one of them plays in the scene without the folder or the library', async ({ page, electronApp }, info) => {
    const name = `My loops ${Date.now()}`, folder = info.outputPath(name);
    mkdirSync(join(folder, '120'), { recursive: true });
    writeFileSync(join(folder, '120', 'Hum.wav'), tone(480, 0.1).subarray(0, 44 + 8 * 48_000 * 2)); // four bars
    flac(join(folder, '120', 'Hiss.flac'), 960);
    expect((await page.evaluate(() => (window as unknown as App).electronAPI.binding.newProject())).success).toBe(true);
    const sceneId = String((await tool(page, 'scene_create', { name: 'Verse' })).sceneId);
    await tool(page, 'scene_activate', { sceneId });
    await expect.poll(async () => (await page.evaluate(() => (window as unknown as App).electronAPI.projectBinding.getCurrentProject())).project.active_scene_id).toBe(sceneId);
    await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C - F - G - C', genre: 'house' });
    await page.reload();
    await apiReady(page);
    await openPanel(page, 'samples');
    await electronApp.evaluate(({ dialog }, picked) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as typeof dialog.showOpenDialog;
    }, folder);
    await page.getByTestId('add-sample-button').click();
    await page.getByTestId('import-loops-folder-button').click();
    await expect(page.getByLabel('Import folder 120 as')).toBeVisible();
    await page.getByRole('button', { name: 'Import 2', exact: true }).click();
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    const pack = (await packs(page)).find((one) => one.displayName === name)!;
    expect(pack).toMatchObject({ fileCount: 2 });
    const remove = () => page.evaluate((packId) => (window as unknown as App).electronAPI.invoke('user-samples:remove-pack', packId), pack.packId);
    let id = '';
    try {
      rmSync(folder, { recursive: true });
      const row = page.getByTestId('sample-picker-item').filter({ hasText: 'Hum.wav' });
      await expect(row).toContainText('120 BPM');
      await expect(page.getByTestId('sample-picker-item').filter({ hasText: 'Hiss.wav' }), 'a FLAC is there as a WAV').toContainText('120 BPM');
      await row.getByRole('button').last().click();
      await expect.poll(async () => { id = ((await panel(page, '@signalsandsorcery/loops', sceneId, 'getPluginSampleTracks')) as Array<{ track: { id: string } }>)[0]?.track.id ?? ''; return id; }, { timeout: 20_000 }).not.toBe('');
    } finally {
      expect(await remove()).toMatchObject({ success: true });
    }
    expect(Math.abs(await pitch(page, id) - 480), 'the scene has its own copy of the loop').toBeLessThanOrEqual(2);
  });
});
