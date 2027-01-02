import { readFileSync, writeFileSync } from 'node:fs';
import { apiReady, openPanel, project } from '../flows/studio-page';
import { FlacFileWriter } from '../../src/main/services/arranger/flac-encoder';
import { decodeFlac } from '../../src/main/services/arranger/__tests__/flac-decode-fixture';
import { accountService, pitchLevel } from './account-service';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { readSong, spoiled } from './player-file';
import { allow, settled, tool } from './tones';

/** A musician's own stems, as other programs write them, become the scenes of a song: by hand from the disk, with transitions, to the song file. */

const BPM = 97, BARS = 8, SECONDS = (BARS * 4 * 60) / BPM;
type Stem = { file: string; hertz: number };

/** A steady tone that swells on every beat, as long as the scene to the frame. */
function sound(hertz: number, rate: number, channels: number): Float32Array {
  const frames = Math.round(SECONDS * rate), beat = (60 / BPM) * rate, all = new Float32Array(frames * channels);
  for (let n = 0; n < frames; n++) {
    const value = 0.12 * (0.4 + 0.6 * Math.exp((-4 * (n % beat)) / beat)) * Math.sin((2 * Math.PI * hertz * n) / rate);
    for (let c = 0; c < channels; c++) all[n * channels + c] = value;
  }
  return all;
}
function wav(file: string, hertz: number, rate: number, channels: number, bits: 16 | 24): Stem {
  const all = sound(hertz, rate, channels), width = bits / 8, size = all.length * width, b = Buffer.alloc(44 + size);
  b.write('RIFF', 0); b.writeUInt32LE(36 + size, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * channels * width, 28); b.writeUInt16LE(channels * width, 32); b.writeUInt16LE(bits, 34);
  b.write('data', 36); b.writeUInt32LE(size, 40);
  all.forEach((value, i) => b.writeIntLE(Math.round(value * (2 ** (bits - 1) - 1)), 44 + i * width, width));
  writeFileSync(file, b);
  return { file, hertz };
}
function flac(file: string, hertz: number): Stem {
  const all = sound(hertz, 44_100, 2), writer = new FlacFileWriter(file, { sampleRate: 44_100, channels: 2, totalFrames: all.length / 2 });
  writer.write(all);
  writer.close();
  return { file, hertz };
}

test.describe('A song from stems, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('stems from the disk sound as they are in three scenes, transitions are made from them at the same time, and the song file has both', async ({ page, electronApp }, info) => {
    test.setTimeout(400_000);
    await allow(electronApp);
    const made = await page.evaluate(() => (window as unknown as { electronAPI: { binding: { newProject(): Promise<{ success: boolean }> } } }).electronAPI.binding.newProject());
    expect(made.success).toBe(true);
    const blank = (await project(page)).scenes.map(({ id }) => id);
    const at = (name: string): string => info.outputPath(name);
    const scenes: Record<string, Stem[]> = {
      Intro: [wav(at('01 Night Drive (Intro) - Bass.wav'), 110, 44_100, 2, 24), flac(at('01 Night Drive (Intro) - Pad.flac'), 660)],
      Verse: [wav(at('01 Night Drive (Verse) - Bass.wav'), 147, 48_000, 2, 24), wav(at('01 Night Drive (Verse) - Gitarre, schön.wav'), 880, 44_100, 1, 16)],
      Chorus: [wav(at('01 Night Drive (Chorus) - Bass.wav'), 196, 96_000, 2, 24), flac(at('01 Night Drive (Chorus) - Keys.flac'), 990)],
    };
    const tracks = async (sceneId: string) => (await tool(page, 'sample_track_list', { sceneId, nonce: Math.random() })).tracks as unknown[];
    for (const [name, stems] of Object.entries(scenes)) {
      const sceneId = String((await tool(page, 'scene_create', { name })).sceneId);
      await tool(page, 'scene_activate', { sceneId });
      await expect.poll(async () => (await project(page)).active_scene_id).toBe(sceneId);
      // The length first: another length takes the chords away, and only a scene with chords takes sounds from the disk.
      await tool(page, 'scene_set_bars', { sceneId, barLength: BARS });
      await tool(page, 'set_musical_context', { bpm: BPM, key: 'A minor', chords: 'Am - F - C - G', genre: 'house' });
      await page.reload();
      await apiReady(page);
      await electronApp.evaluate(({ dialog }, filePaths) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths })) as typeof dialog.showOpenDialog; }, stems.map(({ file }) => file));
      await openPanel(page, 'samples');
      await expect(page.getByTestId('accordion-section-samples'), 'the scene is described').not.toContainText(/describe your scene|select a scene/);
      await page.getByTestId('import-sample-button').click();
      await expect.poll(async () => (await tracks(sceneId)).length, { message: `the stems of ${name}`, timeout: 90_000 }).toBe(stems.length);
    }
    for (const id of blank) await page.evaluate((scene) => (window as unknown as { electronAPI: { projectBinding: { deleteScene(id: string): Promise<unknown> } } }).electronAPI.projectBinding.deleteScene(scene), id);
    await page.reload();
    await apiReady(page);
    await page.getByRole('button', { name: 'Show arranger' }).click();
    await page.getByTestId('arrangement-start').click();
    await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');

    const service = await accountService(electronApp);
    await page.getByTestId('arrangement-tab-transitions').click();
    const rows = page.getByTestId('transition-pair'), takes = page.getByTestId('transition-made');
    await expect(rows).toHaveCount(6, { timeout: 30_000 });
    const turns = service.oneByOne();
    await rows.nth(0).getByTestId('transition-make').click();
    await rows.nth(1).getByTestId('transition-make').click();
    await expect.poll(() => turns.waiting.length, { message: 'two at the same time', timeout: 120_000 }).toBe(2);
    turns.letGo();
    await expect(takes).toHaveCount(2, { timeout: 60_000 });
    await page.getByTestId('transitions-generate-all').click();
    await page.getByTestId('transitions-make-yes').click();
    await expect(takes).toHaveCount(8, { timeout: 180_000 });
    await expect(page.getByTestId('transition-problem')).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('transitions.png') });

    // What the service heard are the stems on both sides, at their own pitch.
    for (const [i, { request: { gapFrames: [before, after] }, context }] of service.transitions.entries()) {
      for (const [what, from] of [['before', before - 48_000], ['after', after]] as const) {
        const heard = Object.entries(scenes).filter(([, stems]) => stems.every(({ hertz }) => pitchLevel(context, hertz, from, from + 48_000) > -45)).map(([name]) => name);
        expect(heard, `request ${i + 1}, ${what} the gap`).toHaveLength(1);
      }
    }

    const { sasplay } = await settled(page, 'arrangement_export', { path: info.outputDir, name: 'Night Drive', outputs: ['sasplay'] }) as { sasplay: { path: string; transitions: number } };
    expect(sasplay.transitions, 'two of the six ways have two, and both are chosen').toBe(8);
    const song = readSong(readFileSync(sasplay.path));
    expect(spoiled(song)).toEqual([]);
    for (const scene of Object.values(song.manifest.song.scenes)) {
      const asset = song.manifest.assets[scene.asset]!;
      // A hundredth of a second more, for the fade into what follows.
      expect(Math.abs(asset.frames / 48_000 - SECONDS), `${scene.displayName} is as long as its bars`).toBeLessThan(0.02);
      const file = info.outputPath(`${scene.displayName}.flac`);
      writeFileSync(file, song.files.get(asset.path)!);
      const [left] = decodeFlac(file).samples;
      const sent = Buffer.alloc(left!.length * 4);
      left!.forEach((value, n) => { sent.writeInt16LE(value, n * 4); });
      for (const { hertz } of scenes[scene.displayName!]!) {
        // In each bar, the last too: a stem that was stretched or cut short is not there, or beside its pitch.
        const levels = Array.from({ length: BARS }, (_, bar) => { const from = Math.round((bar * 4 * 60 * 48_000) / BPM); return Math.round(pitchLevel(sent, hertz, from, from + 48_000)); });
        expect(Math.min(...levels), `${scene.displayName}: ${hertz} Hz in every bar`).toBeGreaterThan(-45);
        expect(Math.max(...levels) - Math.min(...levels), `${scene.displayName}: ${hertz} Hz is even`).toBeLessThanOrEqual(3);
      }
    }
    expect(service.refused).toEqual([]);
    await service.close();
  });
});
