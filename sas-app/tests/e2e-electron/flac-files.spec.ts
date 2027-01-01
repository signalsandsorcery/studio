import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { apiReady, openPanel } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { flac, panel, pitchOf, tool } from './tones';

/** A person's FLAC files: a loop chosen by hand and the sound of an instrument, judged by the pitch that is heard. */

const INSTRUMENTS = '@signalsandsorcery/instrument-generator';

const pitch = async (page: Page, trackId: string) => {
  const { audio } = await tool(page, 'sas_render_preview', { trackId, refresh: true, nonce: Math.random() });
  return pitchOf(fileURLToPath((audio as { url: string }).url));
};

test.describe('FLAC files in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(110_000);

  test('a loop brought in before there are chords is found in the panel\'s own list, and placed from there', async ({ page, electronApp }, info) => {
    const loop = flac(info.outputPath('Early 120bpm.flac'), 480);
    const made = await page.evaluate(() => (window as unknown as { electronAPI: { binding: { newProject(): Promise<{ success: boolean }> } } }).electronAPI.binding.newProject());
    expect(made.success).toBe(true);
    await electronApp.evaluate(({ dialog }, picked) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as typeof dialog.showOpenDialog;
    }, loop);
    // A scene without chords opens its Contract section first, over any other.
    await expect(page.getByTestId('accordion-header-chords').first()).toHaveAttribute('aria-expanded', 'true');
    await page.getByTestId('import-sample-button').click();
    await expect(page.getByTestId('sample-picker').getByText('Early 120bpm.flac')).toBeVisible();

    await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C - F', genre: 'house' });
    await page.reload();
    await apiReady(page);
    await openPanel(page, 'samples');
    await page.getByTestId('accordion-section-samples').getByTestId('add-sample-button').click();
    await page.getByTestId('sample-picker').getByRole('button', { name: /Early 120bpm\.flac/ }).last().click();
    const tracks = async () => (await tool(page, 'sample_track_list', {})).tracks as Array<{ id: string }>;
    await expect.poll(async () => (await tracks()).length, { timeout: 30_000 }).toBe(1);
    expect(Math.abs(await pitch(page, (await tracks())[0]!.id) - 480)).toBeLessThanOrEqual(3);
  });

  test('a FLAC loop is chosen, placed and heard at its pitch, a damaged one is named, and an instrument plays a FLAC', async ({ page, electronApp }, info) => {
    const loop = flac(info.outputPath('Steady 120bpm.flac'), 480), low = flac(info.outputPath('Low.flac'), 240);
    const damaged = info.outputPath('Damaged.flac');
    const bytes = readFileSync(loop);
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    writeFileSync(damaged, bytes);

    const made = await page.evaluate(() => (window as unknown as { electronAPI: { binding: { newProject(): Promise<{ success: boolean }> } } }).electronAPI.binding.newProject());
    expect(made.success).toBe(true);
    const sceneId = String((await tool(page, 'scene_create', { name: 'Verse' })).sceneId);
    await tool(page, 'scene_activate', { sceneId });
    await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C - F', genre: 'house' });
    await page.reload(); // the panel starts with the scene and its chords
    await apiReady(page);
    await openPanel(page, 'samples');
    // Only the OS picker is replaced; it keeps what it was asked to offer.
    await electronApp.evaluate(({ dialog }, picked) => {
      dialog.showOpenDialog = (async (...asked: unknown[]) => {
        (globalThis as { offered?: unknown }).offered = (asked.at(-1) as { filters?: unknown }).filters;
        return { canceled: false, filePaths: picked };
      }) as typeof dialog.showOpenDialog;
    }, [damaged, loop]);
    await page.getByTestId('import-sample-button').click();

    const tracks = async () => (await tool(page, 'sample_track_list', { sceneId })).tracks as Array<{ trackId?: string; id?: string }>;
    await expect.poll(async () => (await tracks()).length, { message: 'the whole file is a track', timeout: 40_000 }).toBe(1);
    await expect(page.getByText(/Damaged/).first(), 'the damaged one is named').toBeVisible();
    const placed = (await tracks())[0]!;
    expect(Math.abs(await pitch(page, String(placed.trackId ?? placed.id)) - 480), 'the loop at its pitch').toBeLessThanOrEqual(3);
    expect(await electronApp.evaluate(() => (globalThis as { offered?: unknown }).offered), 'only what can be used is offered')
      .toEqual([{ name: 'Audio', extensions: ['wav', 'aiff', 'aif', 'flac'] }]);

    const { id } = await panel(page, INSTRUMENTS, sceneId, 'createTrack', { name: 'Low', role: 'bass' }) as { id: string };
    await panel(page, INSTRUMENTS, sceneId, 'setTrackInstrumentSampler', id, { name: 'Low', zones: [{ samplePath: low, rootKey: 60, minKey: 0, maxKey: 127 }] });
    await panel(page, INSTRUMENTS, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 4, velocity: 100 }] });
    expect(Math.abs(await pitch(page, id) - 240), 'the instrument at its pitch').toBeLessThanOrEqual(3);
  });
});
