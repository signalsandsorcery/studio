import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import type { AbletonArrangementManifest, AbletonExportManifest } from '../../src/shared/types/ableton-export.types';
import { sliderToDb } from '../../src/shared/utils/volume-conversion';
import { expect, test } from './fixtures/electron-fixture';
import { openPanel } from '../flows/studio-page';
import { arrangeSong } from './arranged';
import { isolated } from './isolated-profile';
import { allow, readWav, settled, tool } from './tones';

const loudest = (file: string): number => readWav(file).left.reduce((most, v) => Math.max(most, Math.abs(v)), 0);

/** The folder where the extension in Live looks, in this test's own home. */
async function liveFolder(app: ElectronApplication): Promise<string> {
  const home = await app.evaluate(() => String(process.platform === 'win32' ? process.env.APPDATA : process.env.HOME));
  expect(home.toLowerCase(), 'never the folder of this account')
    .not.toBe((process.platform === 'win32' ? join(userInfo().homedir, 'AppData', 'Roaming') : userInfo().homedir).toLowerCase());
  return join(home, process.platform === 'win32' ? '' : 'Library/Application Support', 'Ableton/Extensions Data/signals--sorcery.sas-ableton-extension');
}

/** For Ableton Live as a musician sends it: what is said is what is in the folder. */
test.describe('Export to Ableton Live, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(200_000);

  test('a scene, the whole project and the arrangement; what is muted is named and not sent', async ({ page, electronApp }, info) => {
    const root = await liveFolder(electronApp);
    rmSync(root, { recursive: true, force: true }); // what an earlier run sent
    const song = await arrangeSong(page, name => info.outputPath(name));
    const bundles = (): string[] => existsSync(root) ? readdirSync(root).sort() : [];
    const read = <T>(folder: string, name: string): T => JSON.parse(readFileSync(join(root, folder, name), 'utf8')) as T;

    // One scene, with the button in its row. Just after a load the Chords open over the scenes.
    await openPanel(page, 'scenes');
    await page.getByTestId(new RegExp(`-export-ableton-btn-${song.scenes.A}$`)).first().click();
    await expect(page.getByText('Sent to Ableton', { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('1 track ready. In Ableton: right-click a scene → Import S&S scene.')).toBeVisible();
    expect(bundles()).toHaveLength(1);
    const alone = bundles()[0]!, one = read<AbletonExportManifest>(alone, 'scene.json');
    expect(one.scenes.map(({ name, tempoBpm, bars }) => ({ name, tempoBpm, bars }))).toEqual([{ name: 'A', tempoBpm: 240, bars: 2 }]);
    expect(one.scenes[0]!.tracks.map(({ name, notes }) => [name, notes?.length])).toEqual([['A', 8]]);
    const sound = join(root, alone, one.scenes[0]!.tracks[0]!.audio!), full = loudest(sound);
    expect(full, 'the scene is heard').toBeGreaterThan(0.005);
    expect(readFileSync(join(root, alone, one.scenes[0]!.tracks[0]!.midi!)).subarray(0, 4).toString()).toBe('MThd');

    // The whole project, with the other scene's track muted and the first one's turned down.
    await tool(page, 'dsl_track_mute', { trackId: song.tracks.B, mute: true });
    await tool(page, 'dsl_track_volume', { trackId: song.tracks.A, volume: 0.5 });
    await page.getByTitle('Project options', { exact: true }).click();
    await page.getByRole('button', { name: 'Export to Ableton...', exact: true }).click();
    await expect(page.getByText('Sent to Ableton, but not everything', { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(/2 scenes ready.*"B" is muted, so its audio is not sent/)).toBeVisible();
    const whole = bundles().filter(name => name !== alone);
    expect(whole).toHaveLength(1);
    const both = read<AbletonExportManifest>(whole[0]!, 'scene.json');
    expect(both.scenes.map(scene => [scene.name, scene.tracks.map(track => [track.name, !!track.audio, !!track.midi])])).toEqual([
      ['A', [['A', true, true]]], ['B', [['B', false, true]]],
    ]);
    const softer = loudest(join(root, whole[0]!, both.scenes[0]!.tracks[0]!.audio!));
    expect(20 * Math.log10(softer / full), 'the fader is in the sound').toBeCloseTo(sliderToDb(0.5), 0);

    // The arrangement, chosen alone in the Export dialog: Show leads to the folder in Live's data.
    await page.getByTestId('arrangement-export').click();
    for (const box of ['mix', 'master']) await page.getByTestId(`export-${box}`).uncheck();
    await page.getByTestId('export-to-ableton').check();
    const songs = info.outputPath('songs');
    await page.getByTestId('export-destination').fill(songs);
    await page.getByTestId('export-start').click();
    await expect(page.getByTestId('export-done')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('export-ableton')).toContainText('Ready for Ableton Live');
    const mix = bundles().filter(name => name !== alone && name !== whole[0]);
    expect(mix).toHaveLength(1);
    const arranged = read<AbletonArrangementManifest>(mix[0]!, 'arrangement.json');
    expect([arranged.source, arranged.tempoBpm, arranged.totalQn, arranged.cuePoints.map(cue => cue.timeQn)]).toEqual(['local', 240, 16, [0, 8]]);
    expect(arranged.clips.length).toBeGreaterThan(0);
    for (const clip of arranged.clips) expect(readWav(join(root, mix[0]!, clip.fileRel)).left.length, clip.fileRel).toBeGreaterThanOrEqual(4 * 48_000 * 0.98);
    expect(existsSync(songs) ? readdirSync(songs) : [], 'nothing else was asked for').toEqual([]);

    // The same by an agent's tools: everything cleared, then the scene and the project sent again.
    await allow(electronApp); // an agent that cannot take it back asks first
    await tool(page, 'ableton_clear_exports', {});
    expect(bundles(), 'the folder is empty').toEqual([]);
    await settled(page, 'ableton_export_scene', { scene: 'A' });
    expect(bundles().map(name => read<AbletonExportManifest>(name, 'scene.json').scenes.map(scene => scene.name))).toEqual([['A']]);
    await tool(page, 'ableton_clear_exports', {});
    await settled(page, 'ableton_export_project', {});
    expect(bundles().map(name => read<AbletonExportManifest>(name, 'scene.json').scenes.map(scene => scene.name))).toEqual([['A', 'B']]);
  });
});
