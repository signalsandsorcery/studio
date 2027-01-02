import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { readSong } from './player-file';
import { settled } from './tones';

/**
 * A song gets a film in the Video tab and is exported with it: the real app, its own ffmpeg, and a film this test
 * makes. The song file names the pictures; the folder beside the project holds exactly the files it names.
 */

const FFMPEG = path.resolve(__dirname, '..', '..', 'resources', 'ffmpeg', process.arch === 'arm64' ? 'arm64' : 'x64', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const VISUAL = 'runepact.visual.v1';
type Scene = { posterUri?: string; nodeLoopUri?: string; stage?: { asset: string; inMs: number; outMs: number } };
type WithPictures = { extensionsUsed?: string[]; [VISUAL]?: { stageAssets: Record<string, { uris: string[]; durationMs: number }> }; song: { scenes: Record<string, { [VISUAL]?: Scene }> } };
type Calls = { electronAPI: { songVisuals: { read(): Promise<{ ok: boolean; data: { packFolder: string; storyboard: { clips: Record<string, unknown> } } }> } } };

test.describe('A film for a song, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.skip(!existsSync(FFMPEG), 'The ffmpeg that comes with the app is not staged here');

  test('the Video tab takes a film cut to the song, shows every scene its stretch, and the exported song names the pictures', async ({ page, electronApp }, info) => {
    test.setTimeout(240_000);
    // three scenes of two bars at a second a bar: a song of six seconds, and a film a little longer
    await arrangeSong(page, (name) => info.outputPath(name), ['A', 'B', 'C']);
    const film = info.outputPath('Night Film.mov');
    execFileSync(FFMPEG, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=7', '-c:v', 'mpeg4', '-q:v', '4', film]);
    await electronApp.evaluate(({ dialog }, chosen) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [chosen] })) as unknown as typeof dialog.showOpenDialog;
    }, film);

    await page.getByTestId('arrangement-tab-video').click();
    await expect(page.getByTestId('video-empty')).toContainText('This song has no film.');
    await expect(page.getByTestId('video-rows').locator('li')).toHaveCount(3);
    await page.screenshot({ path: info.outputPath('video-tab-empty.png') });
    await info.attach('no film yet', { path: info.outputPath('video-tab-empty.png'), contentType: 'image/png' });

    await page.getByTestId('video-choose').click();
    await expect(page.getByTestId('video-film')).toContainText(/^night-film-stage-[0-9a-f]{8}\.mp4 · 1280 × 720 · 0:07\.[01] · /, { timeout: 120_000 });
    const times = async (): Promise<string[]> => Promise.all(['scene-1', 'scene-2', 'scene-3'].flatMap((id) => [page.getByTestId(`video-from-${id}`).inputValue(), page.getByTestId(`video-to-${id}`).inputValue()]));
    expect(await times()).toEqual(['0:00.0', '0:02.0', '0:02.0', '0:04.0', '0:04.0', '0:06.0']);
    for (const id of ['scene-1', 'scene-2', 'scene-3']) {
      await expect.poll(() => page.getByTestId(`video-still-${id}`).evaluate((img: HTMLImageElement) => img.naturalWidth), 'the still of the clip is shown').toBeGreaterThan(100);
    }
    await expect(page.getByTestId('video-reveal')).toHaveText('Show the 7 files');
    await expect(page.getByTestId('video-address-help')).toContainText('exported and published without its pictures');

    // without an address the song goes out as before, and the export says why
    const bare = await settled(page, 'arrangement_export', { path: info.outputPath('bare'), name: 'No address', outputs: ['sasplay'] }) as { sasplay: { path: string }; warnings?: string[] };
    expect(JSON.stringify(readSong(readFileSync(bare.sasplay.path)).manifest)).not.toContain(VISUAL);
    expect(bare.warnings ?? []).toContain('The song was written without its pictures: say where the pictures will stand, then export again.');

    await page.getByTestId('video-address').fill('https://media.example.org/night');
    await page.getByTestId('video-address').blur();
    await expect(page.getByTestId('video-address-help')).toContainText('Put the files at this address before you publish the song.');
    // the second scene starts half a second later in the film
    await page.getByTestId('video-from-scene-2').fill('2.5');
    await page.getByTestId('video-to-scene-2').fill('4.5');
    await page.getByTestId('video-to-scene-2').blur();
    await expect.poll(times).toEqual(['0:00.0', '0:02.0', '0:02.5', '0:04.5', '0:04.0', '0:06.0']);
    await expect(page.getByTestId('video-busy')).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('video-tab-film.png') });
    await info.attach('with a film', { path: info.outputPath('video-tab-film.png'), contentType: 'image/png' });

    const kept = await page.evaluate(() => (window as unknown as Calls).electronAPI.songVisuals.read());
    const folder = kept.data.packFolder;
    const made = readdirSync(folder).filter((name) => name !== 'storyboard.json').sort();
    expect(made).toHaveLength(7);

    const out = await settled(page, 'arrangement_export', { path: info.outputPath('with'), name: 'With a film', outputs: ['sasplay'] }) as { sasplay: { path: string }; warnings?: string[] };
    const manifest = readSong(readFileSync(out.sasplay.path)).manifest as unknown as WithPictures;
    expect(manifest.extensionsUsed).toContain(VISUAL);
    const assets = manifest[VISUAL]!.stageAssets;
    expect(Object.values(assets)).toHaveLength(1);
    expect(Math.abs(Object.values(assets)[0]!.durationMs - 7050)).toBeLessThanOrEqual(60);
    const scenes = Object.values(manifest.song.scenes).map((scene) => scene[VISUAL]!);
    expect(scenes.map(({ stage }) => [stage!.inMs, stage!.outMs])).toEqual([[0, 2000], [2500, 4500], [4000, 6000]]);
    // every address the song names is a file of the folder under the address given, and the folder holds no other
    const named = [...Object.values(assets).flatMap(({ uris }) => uris), ...scenes.flatMap(({ posterUri, nodeLoopUri }) => [posterUri!, nodeLoopUri!])];
    expect(named.every((address) => address.startsWith('https://media.example.org/night/'))).toBe(true);
    expect(named.map((address) => address.slice('https://media.example.org/night/'.length)).sort()).toEqual(made);
    expect(out.warnings ?? []).toContainEqual(expect.stringMatching(/^The song names 7 picture files at https:\/\/media\.example\.org\/night\./));

    // the pictures are taken away: the tab is as it began, the folder is empty, the next song has none
    await page.getByTestId('video-forget').click();
    await expect(page.getByTestId('video-empty')).toBeVisible();
    expect(existsSync(folder) ? readdirSync(folder) : []).toEqual([]);
    const after = await settled(page, 'arrangement_export', { path: info.outputPath('after'), name: 'Afterwards', outputs: ['sasplay'] }) as { sasplay: { path: string } };
    expect(JSON.stringify(readSong(readFileSync(after.sasplay.path)).manifest)).not.toContain(VISUAL);
  });
});
