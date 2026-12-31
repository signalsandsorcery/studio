import { copyFileSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import { arrangement, arrangeSong } from './arranged';
import { decodeFlac } from '../../src/main/services/arranger/__tests__/flac-decode-fixture';
import { expect, test } from './fixtures/electron-fixture';
import { howMuch } from '../e2e-web/helpers/song-by-ear';
import { project, SYNTH } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { readSong, spoiled } from './player-file';
import { allow, panel, settled, tone, tool } from './tones';

const SINGERS = '@signalsandsorcery/text2voice-generator';

type Pair = { from: string; to: string; proposals: { type: string }[]; made: { id: string; changed?: true }[]; chosen: string | null };

const BAR = 96_000; // frames at 120 BPM

/** Stands for the account's service: a transition of the length that was asked for, and how often one was. */
const service = (app: ElectronApplication): Promise<void> => app.evaluate((_, bar) => {
  const real = globalThis.fetch;
  const asked: number[] = (globalThis as unknown as { asked: number[] }).asked = [];
  const sent: string[] = (globalThis as unknown as { sent: string[] }).sent = [];
  process.env.CLERK_AUTH_TOKEN = 'stand-in';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith('/lyria/transitions')) return url.startsWith('http://127.0.0.1') ? real(input, init) : new Response('{}', { status: 404 });
    await (globalThis as unknown as { held?: Promise<void> }).held;
    const words = Buffer.from(init!.body as Uint8Array).toString('latin1');
    sent.push(Buffer.from(init!.body as Uint8Array).toString('base64'));
    const end = words.lastIndexOf('\r\n--');
    const { gapFrames: [from, to] } = JSON.parse(words.slice(words.lastIndexOf('\r\n\r\n', end) + 4, end)) as { gapFrames: [number, number] };
    const [first, last] = [from - bar, to + bar], frames = last - first;
    const wav = Buffer.alloc(44 + frames * 4);
    wav.write('RIFF', 0); wav.writeUInt32LE(36 + frames * 4, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22);
    wav.writeUInt32LE(48_000, 24); wav.writeUInt32LE(192_000, 28); wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(frames * 4, 40);
    const hertz = 900 + 100 * asked.push(to - from);
    for (let i = 0; i < frames * 2; i++) wav.writeInt16LE(Math.round(3000 * Math.sin((2 * Math.PI * hertz * (i >> 1)) / 48_000)), 44 + i * 2);
    return Response.json({ audio_content: wav.toString('base64'), clip_frames: [first, last], model: 'stand-in', prompt_used: 'one', result_sha256: 'a'.repeat(64),
      audio_usage_info: { daily_transitions_used: asked.length, daily_transition_limit: 30 } });
  }) as typeof fetch;
}, BAR);

test.describe('Transitions between the scenes, by command, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('those that are missing are made, are in the song file with the scenes cut clean, and stay after a reload; one not chosen or removed is not in it', async ({ page, electronApp }, info) => {
    test.setTimeout(180_000);
    await allow(electronApp);
    await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    await tool(page, 'set_musical_context', { bpm: 120 });
    await service(electronApp);
    const listed = async (): Promise<Pair[]> => (await tool(page, 'list_transition_pairs', { nonce: Math.random() })).pairs as Pair[];
    const exported = async (name: string) => {
      const { sasplay } = await settled(page, 'arrangement_export', { path: info.outputDir, name, outputs: ['sasplay'] }) as { sasplay: { path: string; transitions: number } };
      // To be played in the player afterwards, sample for sample.
      if (process.env.SAS_KEEP_SONG) copyFileSync(sasplay.path, path.join(process.env.SAS_KEEP_SONG, `desktop-${name}.sasplay`));
      const song = readSong(readFileSync(sasplay.path));
      expect(spoiled(song)).toEqual([]);
      // Between any two scenes lies a bridge, a hundredth of a second if nothing was made for it.
      const long = Object.entries(song.manifest.assets).filter(([key, { frames }]) => /^scene-\d+-to-scene-\d+$/.test(key) && frames >= BAR).length;
      expect(long, 'as many in the file as the answer says').toBe(sasplay.transitions);
      return sasplay;
    };
    expect((await listed()).map(({ from, to, proposals, chosen }) => [from, to, proposals.length > 0, chosen])).toEqual([['A', 'B', true, null], ['B', 'A', true, null]]);
    expect((await exported('Plain')).transitions).toBe(0);

    await settled(page, 'generate_transition_options', { missing: true, count: 2 });
    const asked = await electronApp.evaluate(() => (globalThis as unknown as { asked: number[] }).asked);
    expect(asked.map(frames => frames % BAR), 'whole bars, one request for each').toEqual([0, 0]);
    expect((await exported('Made')).transitions, 'both are in the file').toBe(2);

    await page.reload();
    expect((await listed()).map(({ made: options, chosen }) => options.length === 1 && options[0]!.id === chosen && !options[0]!.changed)).toEqual([true, true]);

    const second = (await listed())[1]!.made[0]!.id;
    await tool(page, 'select_transition', { from: 'A', to: 'B', option: 'none' });
    expect((await exported('One')).transitions, 'none chosen for the first pair: only the second is in the file').toBe(1);
    await tool(page, 'remove_transition_option', { option: second });
    expect((await exported('None')).transitions, 'the second is taken away').toBe(0);
    expect((await listed()).map(({ made: options, chosen }) => [options.length, chosen]), 'the first is kept, not chosen').toEqual([[1, null], [0, null]]);

    // The same by hand: the tab's own buttons, judged by the song file.
    await page.getByTestId('arrangement-tab-transitions').click();
    const ways = page.getByTestId('transition-pair');
    await ways.nth(0).getByTestId('transition-made').getByRole('radio').click();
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
    const wait = (on: boolean): Promise<void> => electronApp.evaluate((_, on) => {
      const held = globalThis as unknown as { held?: Promise<void>; go?: () => void };
      if (on) held.held = new Promise(resolve => { held.go = resolve; }); else held.go!();
    }, on);
    await wait(true);
    await ways.nth(1).getByTestId('transition-make').click();
    for (const button of ['arrangement-export', 'arrangement-publish']) await expect(page.getByTestId(button)).toBeDisabled();
    await wait(false);
    await expect(ways.nth(1).getByTestId('transition-made')).toHaveCount(1, { timeout: 30_000 });
    for (const button of ['arrangement-export', 'arrangement-publish']) await expect(page.getByTestId(button)).toBeEnabled();
    expect((await exported('Made by hand')).transitions, 'made in the tab').toBe(2);
    await ways.nth(0).getByTestId('transition-remove').click();
    await expect(ways.nth(0).getByTestId('transition-made')).toHaveCount(0);
    expect((await exported('Deleted by hand')).transitions, 'deleted in the tab').toBe(1);
    await expect(page.getByTestId('transition-problem')).toHaveCount(0);
  });

  test('a copy has them too, by Save As or of its folder; one that is removed there stays in the first song, with its sound', async ({ page, electronApp }, info) => {
    test.setTimeout(180_000);
    await allow(electronApp);
    await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    await tool(page, 'set_musical_context', { bpm: 120 });
    await service(electronApp);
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
    await service(electronApp);
    const before = await arrangement(page);
    await settled(page, 'generate_transition_options', { from: 'A', to: 'B' });
    expect(await arrangement(page), 'nothing was muted or changed for it').toEqual(before);

    const body = Buffer.from((await electronApp.evaluate(() => (globalThis as unknown as { sent: string[] }).sent))[0]!, 'base64');
    const { gapFrames: [, back] } = JSON.parse(/\{.*\}/.exec(body.subarray(-2000).toString('latin1'))![0]) as { gapFrames: [number, number] };
    const wav = body.subarray(body.indexOf('RIFF') + 44);
    const heard = Float32Array.from({ length: BAR }, (_, i) => wav.readInt16LE((back + i) * 4) / 32768);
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
  });
});
