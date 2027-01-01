import { copyFileSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { accountService, type AskedTransition } from './account-service';
import { arrangement, arrangeSong } from './arranged';
import { decodeFlac } from '../../src/main/services/arranger/__tests__/flac-decode-fixture';
import { expect, test } from './fixtures/electron-fixture';
import { howMuch } from '../e2e-web/helpers/song-by-ear';
import { project, SYNTH } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { readSong, spoiled } from './player-file';
import { allow, panel, settled, tone, tool } from './tones';

const SINGERS = '@signalsandsorcery/text2voice-generator';

type Pair = { from: string; to: string; proposals: { type: string }[]; made: { id: string; bars: number; changed?: true }[]; chosen: string[] };

const BAR = 96_000; // frames at 120 BPM

test.describe('Transitions between the scenes, by command, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('those that are missing are made, are in the song file with the scenes cut clean, and stay after a reload; one not chosen or removed is not in it', async ({ page, electronApp }, info) => {
    test.setTimeout(180_000);
    await allow(electronApp);
    await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    await tool(page, 'set_musical_context', { bpm: 120 });
    const service = await accountService(electronApp);
    const listed = async (): Promise<Pair[]> => (await tool(page, 'list_transition_pairs', { nonce: Math.random() })).pairs as Pair[];
    const exported = async (name: string) => {
      const { sasplay } = await settled(page, 'arrangement_export', { path: info.outputDir, name, outputs: ['sasplay'] }) as { sasplay: { path: string; transitions: number } };
      // To be played in the player afterwards, sample for sample.
      if (process.env.SAS_KEEP_SONG) copyFileSync(sasplay.path, path.join(process.env.SAS_KEEP_SONG, `desktop-${name}.sasplay`));
      const song = readSong(readFileSync(sasplay.path));
      expect(spoiled(song)).toEqual([]);
      // Between any two scenes lies a bridge, a hundredth of a second if nothing was made for it.
      const long = Object.entries(song.manifest.assets).filter(([key, { frames }]) => /^scene-\d+-to-scene-\d+(-\d+)?$/.test(key) && frames >= BAR).length;
      expect(long, 'as many in the file as the answer says').toBe(sasplay.transitions);
      return sasplay;
    };
    expect((await listed()).map(({ from, to, proposals, chosen }) => [from, to, proposals.length > 0, chosen])).toEqual([['A', 'B', true, []], ['B', 'A', true, []]]);
    expect((await exported('Plain')).transitions).toBe(0);

    await settled(page, 'generate_transition_options', { missing: true, count: 2 });
    const asked = service.transitions.map(({ request: { gapFrames: [from, to] } }) => to - from);
    expect(asked.map(frames => frames % BAR), 'whole bars, one request for each').toEqual([0, 0]);
    expect((await exported('Made')).transitions, 'both are in the file').toBe(2);

    await page.reload();
    expect((await listed()).map(({ made: options, chosen }) => options.length === 1 && options[0]!.id === chosen.join() && !options[0]!.changed)).toEqual([true, true]);

    const second = (await listed())[1]!.made[0]!.id;
    await tool(page, 'select_transition', { from: 'A', to: 'B', option: 'none' });
    expect((await exported('One')).transitions, 'none chosen for the first pair: only the second is in the file').toBe(1);
    await tool(page, 'remove_transition_option', { option: second });
    expect((await exported('None')).transitions, 'the second is taken away').toBe(0);
    expect((await listed()).map(({ made: options, chosen }) => [options.length, chosen]), 'the first is kept, not chosen').toEqual([[1, []], [0, []]]);

    // The same by hand: the tab's own buttons, judged by the song file.
    await page.getByTestId('arrangement-tab-transitions').click();
    const ways = page.getByTestId('transition-pair');
    await ways.nth(0).getByTestId('transition-made').getByRole('checkbox').click();
    await expect(page.getByTestId('transitions-count')).toContainText('1 with a transition');
    expect((await exported('By hand')).transitions, 'chosen in the tab').toBe(1);

    // Heard in its place: two bars before, the transition, two bars after. A bar is two seconds long.
    const { bars } = (await listed())[0]!.made[0]!;
    await ways.nth(0).getByTestId('transition-listen').click();
    const player = ways.nth(0).locator('audio');
    await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.currentTime), { timeout: 15_000 }).toBeGreaterThan(0.2);
    expect(await player.evaluate((audio: HTMLAudioElement) => audio.duration)).toBeCloseTo((4 + bars) * 2, 1);
    await ways.nth(0).getByTestId('transition-listen').click();
    await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.paused)).toBe(true);

    // While one is made, the song is neither exported nor published.
    const letGo = service.hold();
    await ways.nth(1).getByTestId('transition-make').click();
    for (const button of ['arrangement-export', 'arrangement-publish']) await expect(page.getByTestId(button)).toBeDisabled();
    letGo();
    await expect(ways.nth(1).getByTestId('transition-made')).toHaveCount(1, { timeout: 30_000 });
    for (const button of ['arrangement-export', 'arrangement-publish']) await expect(page.getByTestId(button)).toBeEnabled();
    expect((await exported('Made by hand')).transitions, 'made in the tab').toBe(2);

    // A second one for the same way goes into the song beside the first, and each can be left out by itself. Of another length, so that the stand-in makes another sound.
    await ways.nth(0).getByLabel(/^Length of the transition/).selectOption('1');
    await ways.nth(0).getByTestId('transition-make').click();
    const boxes = ways.nth(0).getByTestId('transition-made').getByRole('checkbox');
    await expect(boxes).toHaveCount(2, { timeout: 30_000 });
    await expect(boxes.nth(0)).toBeChecked();
    await expect(boxes.nth(1)).toBeChecked();
    await expect(ways.nth(0).getByTestId('transition-none')).not.toBeChecked();
    await expect(ways.nth(0).getByTestId('transition-several')).toBeVisible();
    expect((await exported('Two for one way')).transitions, 'both of the first way and the one of the second').toBe(3);
    const ids = (await listed())[0]!.made.map(({ id }) => id);
    await boxes.nth(0).click();
    await expect.poll(async () => (await listed())[0]!.chosen).toEqual([ids[1]]);
    expect((await exported('The second one')).transitions, 'the first is left out').toBe(2);
    await tool(page, 'select_transition', { from: 'A', to: 'B', option: ids.join() });
    await expect(boxes.nth(0)).toBeChecked();
    await ways.nth(0).getByTestId('transition-remove').last().click();
    await expect(boxes).toHaveCount(1);
    await expect(boxes.nth(0)).toBeChecked();

    await ways.nth(0).getByTestId('transition-remove').click();
    await expect(ways.nth(0).getByTestId('transition-made')).toHaveCount(0);
    expect((await exported('Deleted by hand')).transitions, 'deleted in the tab').toBe(1);
    await expect(page.getByTestId('transition-problem')).toHaveCount(0);
    expect(service.refused).toEqual([]);
    await service.close();
  });

  test('a copy has them too, by Save As or of its folder; one that is removed there stays in the first song, with its sound', async ({ page, electronApp }, info) => {
    test.setTimeout(180_000);
    await allow(electronApp);
    await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    await tool(page, 'set_musical_context', { bpm: 120 });
    const service = await accountService(electronApp);
    await settled(page, 'generate_transition_options', { from: 'A', to: 'B' });
    await tool(page, 'project_save', {});
    const here = async (): Promise<string> => (await project(page) as unknown as { path: string }).path;
    const made = async () => ((await tool(page, 'list_transition_pairs', { nonce: Math.random() })).pairs as Pair[])[0]!.made;
    const inFile = async (name: string): Promise<number> => (await settled(page, 'arrangement_export', { path: info.outputDir, name, outputs: ['sasplay'] }) as { sasplay: { transitions: number } }).sasplay.transitions;
    const open = async (path: string): Promise<void> => {
      await tool(page, 'project_open', { path, nonce: Math.random() });
      await expect.poll(here).toBe(path);
    };
    const first = await here();

    await tool(page, 'project_save_as', { outputPath: info.outputPath('By Save As.sasproject') });
    expect(await here()).not.toBe(first);
    // The tab reads the list for the project that is open.
    await page.getByTestId('arrangement-tab-transitions').click();
    await expect(page.getByTestId('transitions-count')).toContainText('1 with a transition');
    expect(await inFile('Copy')).toBe(1);
    await tool(page, 'remove_transition_option', { option: (await made())[0]!.id });
    expect(await inFile('Copy without')).toBe(0);
    await open(first);
    expect([(await made()).length, await inFile('First')]).toEqual([1, 1]);

    await tool(page, 'project_close', {});
    const folder = info.outputPath('Of its folder.sasproject');
    cpSync(first, folder, { recursive: true });
    await open(folder);
    expect([(await made()).length, await inFile('Folder')]).toEqual([1, 1]);
    await tool(page, 'remove_transition_option', { option: (await made())[0]!.id });
    await open(first);
    expect([(await made()).length, await inFile('First again')], 'untouched by what was done in the copies').toEqual([1, 1]);
    expect(service.refused).toEqual([]);
    await service.close();
  });

  for (const [where, singers] of [['in a panel of its own', SINGERS], ['on one bus with the band', SYNTH]] as const) test(`the singing of a scene, ${where}, is not in what the service hears, and is in the song file`, async ({ page, electronApp }, info) => {
    test.setTimeout(120_000);
    await allow(electronApp);
    const [BAND, VOICE] = [600, 1700];
    if (singers === SINGERS) await tool(page, 'plugin_enable', { pluginId: SINGERS });
    await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool', async (name, sceneId) => {
      if (name !== 'B') return;
      const file = info.outputPath('voice.wav');
      writeFileSync(file, tone(VOICE, 0.1));
      const { id } = await panel(page, singers, sceneId, 'createTrack', { name: 'Ann', role: singers === SYNTH ? 'vocals' : 'lead' }) as { id: string };
      await panel(page, singers, sceneId, 'setTrackInstrumentSampler', id, { name: 'Ann', zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127 }] });
      await panel(page, singers, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 8, velocity: 100 }] });
      // Its own level gives the panel a bus, which all its tracks go through.
      if (singers === SYNTH) await panel(page, SYNTH, sceneId, 'setPanelBusVolume', sceneId, -1);
    });
    await tool(page, 'set_musical_context', { bpm: 120 });
    const service = await accountService(electronApp);
    const before = await arrangement(page);
    await settled(page, 'generate_transition_options', { from: 'A', to: 'B' });
    expect(await arrangement(page), 'nothing was muted or changed for it').toEqual(before);

    const [{ request: { gapFrames: [, back] }, context }] = service.transitions as [AskedTransition];
    const heard = Float32Array.from({ length: BAR }, (_, i) => context.readInt16LE((back + i) * 4) / 32768);
    expect(howMuch(heard, BAND, 48_000), 'the other track of the scene is there').toBeGreaterThan(0.01);
    expect(howMuch(heard, VOICE, 48_000), 'the voice is not').toBeLessThan(0.0005);

    const { sasplay } = await settled(page, 'arrangement_export', { path: info.outputDir, name: 'Sung', outputs: ['sasplay'] }) as { sasplay: { path: string; transitions: number } };
    expect(sasplay.transitions).toBe(1);
    const { manifest, files } = readSong(readFileSync(sasplay.path));
    const scene = Object.values(manifest.song.scenes).find(({ displayName }) => displayName === 'B')!;
    const flac = info.outputPath('b.flac');
    writeFileSync(flac, files.get(manifest.assets[scene.asset]!.path)!);
    const [left] = decodeFlac(flac).samples;
    expect(howMuch(Float32Array.from({ length: BAR }, (_, i) => left![i]! / 32768), VOICE, 48_000), 'the song has it').toBeGreaterThan(0.01);
    expect(service.refused).toEqual([]);
    await service.close();
  });
});
