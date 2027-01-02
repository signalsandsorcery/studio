import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { readSong } from './player-file';
import { allow, settled, tool } from './tones';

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
    await allow(electronApp); // an export writes outside the project: the app asks first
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

    // an https address can be asked for the files: here one of this computer where nothing listens, and that is said
    await page.getByTestId('video-address').fill('https://127.0.0.1:12997/night');
    await page.getByTestId('video-address').blur();
    await page.getByTestId('video-check-address').click();
    await expect(page.getByTestId('video-address-check')).toHaveText('The address did not answer (ECONNREFUSED). Is it written right, and is the server up?');
    await page.screenshot({ path: info.outputPath('video-tab-address.png') });
    await info.attach('what asking the address found', { path: info.outputPath('video-tab-address.png'), contentType: 'image/png' });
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

  test('the film tools do what the tab does, on the same storyboard, and a drop that is no file of the disk is said', async ({ page, electronApp }, info) => {
    test.setTimeout(240_000);
    await allow(electronApp); // taking the pictures away cannot be undone: the app asks first
    const song = await arrangeSong(page, (name) => info.outputPath(name), ['A', 'B', 'C']);
    const film = info.outputPath('Tool Film.mov');
    execFileSync(FFMPEG, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=9', '-c:v', 'mpeg4', '-q:v', '4', film]);
    type Facts = { film: { fileName: string; width: number } | null; baseAddress: string; files: number; joinStyle: string; scenes: { sceneId: string; name: string; clip: { inMs: number; outMs: number; overflow: string; ownClip: boolean } | null }[] };

    const none = await tool(page, 'song_visuals_get', {}) as unknown as Facts;
    expect([none.film, none.files, none.scenes.map(({ name, clip }) => [name, clip])]).toEqual([null, 0, [['A', null], ['B', null], ['C', null]]]);

    const made = await settled(page, 'song_visuals_set_film', { path: film }) as unknown as Facts;
    expect(made.film!.fileName).toMatch(/^tool-film-stage-[0-9a-f]{8}\.mp4$/);
    expect([made.files, made.scenes.map(({ clip }) => [clip!.inMs, clip!.outMs])]).toEqual([7, [[0, 2000], [2000, 4000], [4000, 6000]]]);

    const kept = await settled(page, 'song_visuals_update', { baseAddress: 'visuals', joinStyle: 'cut', clips: { 'scene-3': { inMs: 4500, outMs: 6500, overflow: 'fit-rate' } } }) as unknown as Facts;
    expect([kept.baseAddress, kept.joinStyle, kept.scenes[2]!.clip]).toEqual(['visuals', 'cut', { film: 'film', inMs: 4500, outMs: 6500, overflow: 'fit-rate', ownClip: false }]);

    // the tab shows what the tools did
    await page.getByTestId('arrangement-tab-video').click();
    await expect(page.getByTestId('video-address')).toHaveValue('visuals');
    // a folder beside the song cannot be asked for its files before the song is published: the tool says so
    const asked = await page.evaluate(() => (window as unknown as { electronAPI: { tools: { execute(m: string, p: object): Promise<{ result?: { success: boolean; message?: string; changes?: { ok: boolean } } }> } } }).electronAPI.tools.execute('song_visuals_check_address', {}));
    expect(asked.result).toMatchObject({ success: true, message: 'This is a folder beside the song on its own server: it can be looked at only when the song is published.', changes: { ok: false } });
    await expect(page.getByTestId('video-join')).toHaveValue('cut');
    await expect(page.getByTestId('video-from-scene-3')).toHaveValue('0:04.5');
    await expect(page.getByTestId('video-overflow-scene-3')).toHaveValue('fit-rate');

    // while a time is written the tab shows the frame of the film at that time, from the app's own ffmpeg
    await page.getByTestId('video-from-scene-1').focus();
    const looked = page.getByTestId('video-look-frame-scene-1');
    await expect.poll(() => looked.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight, img.dataset.at]).catch(() => null)).toEqual([320, 180, '0']);
    const first = await looked.getAttribute('src');
    await page.getByTestId('video-from-scene-1').fill('0:01.5');
    await expect.poll(() => looked.getAttribute('data-at')).toBe('1500');
    expect(await looked.getAttribute('src')).not.toBe(first);
    await page.screenshot({ path: info.outputPath('video-tab-frame.png') });
    await info.attach('the frame a clip begins with', { path: info.outputPath('video-tab-frame.png'), contentType: 'image/png' });
    await page.getByTestId('video-from-scene-1').fill('0:00');
    await page.getByTestId('video-address').focus();
    await expect(page.getByTestId('video-look-scene-1')).toHaveCount(0);

    // a click on the still shows the whole frame; a click in it says where the middle of the picture is, and the still is cut anew
    const stillBefore = await page.getByTestId('video-still-scene-1').getAttribute('src');
    await page.getByTestId('video-middle-scene-1').click();
    await expect.poll(() => page.getByTestId('video-look-frame-scene-1').evaluate((img: HTMLImageElement) => img.naturalWidth).catch(() => 0)).toBe(320);
    await page.screenshot({ path: info.outputPath('video-tab-middle.png') });
    await info.attach('choosing the middle of a picture', { path: info.outputPath('video-tab-middle.png'), contentType: 'image/png' });
    const box = (await page.getByTestId('video-look-frame-scene-1').boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.2, box.y + box.height * 0.5);
    await expect(page.getByTestId('video-look-scene-1')).toHaveCount(0);
    // to a hundredth, as the pointer's whole pixels allow
    const middleNow = async (): Promise<number[]> => ((await page.evaluate(() => (window as unknown as Calls).electronAPI.songVisuals.read())).data.storyboard.clips['scene-1'] as { focalPoint: number[] }).focalPoint.map((n) => Math.round(n * 20) / 20);
    await expect.poll(middleNow).toEqual([0.2, 0.5]);
    await expect.poll(() => page.getByTestId('video-still-scene-1').getAttribute('src')).not.toBe(stillBefore);

    // a scene gets a clip of its own by tool; the tab reads it when it is opened again
    const own = await settled(page, 'song_visuals_set_film', { path: film, sceneId: 'scene-2' }) as unknown as Facts;
    expect([own.files, own.scenes[1]!.clip]).toEqual([8, { film: 'clip-scene-2', inMs: 0, outMs: 2000, overflow: 'crossfade-loop', ownClip: true }]);
    await page.getByTestId('arrangement-tab-arrangement').click();
    await page.getByTestId('arrangement-tab-video').click();
    await expect(page.getByTestId('video-own-scene-2')).toHaveText('a clip of its own');

    // a file made in the page has no place on the disk: the window's own bridge says so, and nothing is asked
    await page.getByTestId('video-card').evaluate((card) => {
      const carried = new DataTransfer();
      carried.items.add(new File(['not a film'], 'made-in-the-page.mp4', { type: 'video/mp4' }));
      card.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: carried }));
      card.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: carried }));
    });
    await expect(page.getByTestId('video-error')).toHaveText('That is not a file of this computer. Drop a video file from a folder.');

    const refused = await page.evaluate(() => (window as unknown as { electronAPI: { tools: { execute(m: string, p: object): Promise<{ result?: { success: boolean; error?: string } }> } } }).electronAPI.tools.execute('song_visuals_update', { clips: { 'scene-1': { outMs: 999_999 } } }));
    expect(refused.result).toMatchObject({ success: false });

    const gone = await tool(page, 'song_visuals_clear', {}) as unknown as Facts;
    expect([gone.film, gone.files]).toEqual([null, 0]);
    await page.getByTestId('arrangement-tab-arrangement').click();
    await page.getByTestId('arrangement-tab-video').click();
    await expect(page.getByTestId('video-empty')).toBeVisible();

    // The song gets a short way in: one bar of A with its track resting, before the whole A. Each scene is now
    // published once, and A's stretch of film is under the place where it is whole and sounds, not under the way in.
    expect((await tool(page, 'arrangement_insert_instance', { sceneId: song.scenes.A, index: 0, lengthBars: 1 })).success).not.toBe(false);
    expect((await tool(page, 'arrangement_set_layer', { index: 0, trackId: song.tracks.A, play: 'off' })).success).not.toBe(false);
    const laid = await settled(page, 'song_visuals_set_film', { path: film }) as unknown as Facts;
    expect(laid.scenes.map(({ name, clip }) => [name, clip!.inMs, clip!.outMs])).toEqual([['A', 1000, 3000], ['B', 3000, 5000], ['C', 5000, 7000]]);

    // The way in now sounds, as long as A itself, but rises from nothing: it still yields to the A that sounds in full.
    await tool(page, 'arrangement_set_layer', { index: 0, trackId: song.tracks.A, play: 'on' });
    await tool(page, 'arrangement_resize_instance', { index: 0, lengthBars: 2 });
    await tool(page, 'arrangement_fade_section', { index: 0, edge: 'in', beats: 4 });
    const risen = await settled(page, 'song_visuals_update', { layAlong: true }) as unknown as Facts;
    expect(risen.scenes.map(({ name, clip }) => [name, clip!.inMs])).toEqual([['A', 2000], ['B', 4000], ['C', 6000]]);
  });
});
