import { writeFileSync } from 'node:fs';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { SYNTH } from '../flows/studio-page';
import { arrangement, arrangeSong, box, drag, edited, listenToBars, reopen, type Song } from './arranged';
import { isolated } from './isolated-profile';
import { panel, readWav, tone, tool } from './tones';

/*
 * The placed treatments on Desktop. Each is judged by the exported song against the same song without it: the sound
 * changes in its bars and in no other, and what plays is as loud in every bar as the file.
 */

const ASSETS = '@signalsandsorcery/mix-assets';
const DRUMS = '@signalsandsorcery/drum-generator';
const BARS = 4; // A A B B, a second each
/** Every type, by agent: the section (0: A, 1: B) and bar it is placed in, and the song's bars it may change. */
const PLACED: { type: string; at: [section: number, bar: number]; bars: number[]; more?: Record<string, unknown> }[] = [
  { type: 'fill_roll8', at: [0, 2], bars: [2] },
  { type: 'fill_roll16', at: [0, 2], bars: [2] },
  { type: 'fill_accel', at: [0, 2], bars: [2] },
  { type: 'stutter', at: [0, 2], bars: [2] },
  { type: 'reverse_bar', at: [0, 2], bars: [2] },
  { type: 'gap', at: [0, 2], bars: [2] },
  { type: 'hp_sweep', at: [0, 2], bars: [2] },
  { type: 'lp_sweep', at: [0, 2], bars: [2] },
  { type: 'tape_stop', at: [0, 2], bars: [2] },
  { type: 'loop', at: [0, 1], bars: [2], more: { bars: 2 } },
  { type: 'fill_roll16', at: [1, 1], bars: [3], more: { track: 'Kick' } },
  { type: 'asset_hit', at: [1, 1], bars: [3], more: { asset: 'Hit', params: { hit_beats: 4 } } },
  { type: 'asset_shot', at: [1, 1], bars: [3], more: { asset: 'Shot', params: { hit_beats: 4 } } },
  { type: 'asset_riser', at: [1, 2], bars: [4], more: { asset: 'Riser', params: { beats: 4 } } },
];
const NOT_YET = [['crash_wash', 'Crash wash'], ['impact_hit', 'Impact']] as const;

/** A and B, two bars each. A's bars differ in pitch and in rhythm, so that every treatment is a change; B has a kick; the hit, shot and riser sound only where they are placed. */
async function songWithAssets(page: Page, fileFor: (name: string) => string): Promise<Song> {
  const song = await arrangeSong(page, fileFor, ['A', 'B'], 'tool');
  await tool(page, 'arrangement_stop', { leaveArrangeMode: true });
  const scene = song.scenes.A!;
  // Off until a musician switches it on.
  expect(await page.evaluate(id => (window as unknown as { electronAPI: { pluginManager: { setEnabled(id: string, on: boolean): Promise<unknown> } } }).electronAPI.pluginManager.setEnabled(id, true), ASSETS)).toMatchObject({ success: true });
  await panel(page, SYNTH, scene, 'writeMidiClip', song.tracks.A!, {
    notes: [60, 62, 64, 65, 72, 60, 67, 55].map((pitch, startBeat) => ({ pitch, startBeat, durationBeats: 0.75, velocity: 110 - 8 * (startBeat % 4) })),
  });
  for (const [i, kind] of (['hit', 'shot', 'riser'] as const).entries()) {
    const name = kind[0]!.toUpperCase() + kind.slice(1);
    const file = fileFor(`${kind}.wav`);
    writeFileSync(file, tone(300 + 130 * i, 0.08));
    const { id, dbId } = await panel(page, ASSETS, scene, 'createTrack', { name, role: 'fx' }) as { id: string; dbId: string };
    await panel(page, ASSETS, scene, 'setTrackInstrumentSampler', id, { name, zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127 }] });
    await panel(page, ASSETS, scene, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 8, velocity: 100 }] });
    await panel(page, ASSETS, scene, 'setSceneData', scene, `track:${dbId}:mixAsset`, { version: 1, kind, medium: 'midi', slotIndex: i, samplePath: null, sampleName: null, locked: false, source: 'library', rootPitch: 60, appliedInSceneId: scene });
  }
  const beat = fileFor('kick.wav');
  writeFileSync(beat, tone(900, 0.05));
  const kick = await panel(page, DRUMS, song.scenes.B!, 'createTrack', { name: 'Kick', role: 'kick' }) as { id: string };
  await panel(page, DRUMS, song.scenes.B!, 'setTrackInstrumentSampler', kick.id, { name: 'Kick', zones: [{ samplePath: beat, rootKey: 60, minKey: 0, maxKey: 127 }] });
  await panel(page, DRUMS, song.scenes.B!, 'writeMidiClip', kick.id, { notes: [0, 1.5, 3, 4, 6].map(startBeat => ({ pitch: 60, startBeat, durationBeats: 0.25, velocity: 120 })) });
  await tool(page, 'arrangement_start', {});
  for (const name of ['Hit', 'Shot', 'Riser']) await tool(page, 'arrangement_set_layer', { index: 0, track: name, play: 'off' });
  await tool(page, 'arrangement_start', {});
  return song;
}

type Sound = { left: Float64Array; rate: number };
type File = { kind: string; label: string; path: string };
let files = 0;
async function exportSong(page: Page, app: ElectronApplication, folder: string, outputs: string[]): Promise<File[]> {
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const { buttons = [] } = args[args.length - 1] as { buttons?: string[] };
      return { response: buttons.indexOf('Allow'), checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  });
  const { jobId } = await tool(page, 'arrangement_export', { outputs, path: folder, name: `song${++files}`, tail: '0' });
  type Job = { status: string; error?: string; result?: { changes?: { files?: File[] } } };
  let job = { status: 'running' } as Job;
  await expect.poll(async () => {
    job = (await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 })) as Job;
    return job.error ?? job.status;
  }, { timeout: 60_000, message: 'the song is exported' }).toBe('completed');
  return job.result!.changes!.files!;
}
const exported = async (page: Page, app: ElectronApplication, folder: string): Promise<Sound> =>
  readWav((await exportSong(page, app, folder, ['mix'])).find(f => f.kind === 'mix')!.path);
/** Bar by bar, in dB: how much the two files differ, after a bar's first 10 ms: a layer comes back from a treatment with a 5 ms fade. */
const differences = (a: Sound, b: Sound) => Array.from({ length: BARS }, (_, bar) => {
  let peak = 0;
  for (let i = (bar + 0.01) * a.rate; i < (bar + 1) * a.rate; i++) peak = Math.max(peak, Math.abs((a.left[i] ?? 0) - (b.left[i] ?? 0)));
  return Math.round(20 * Math.log10(Math.max(peak, 1e-6)));
});
/** Bar by bar, in dB: the file's peak after the first fifth of the bar, as the meters are read. */
const peaks = ({ left, rate }: Sound) => Array.from({ length: BARS }, (_, bar) =>
  20 * Math.log10(Math.max(1e-6, left.subarray(Math.round((bar + 0.2) * rate), (bar + 1) * rate).reduce((p, v) => Math.max(p, Math.abs(v)), 0))));

/** The bars that sound different. */
const changedBars = (a: Sound, b: Sound) => differences(a, b).flatMap((d, i) => (d > -60 ? [i + 1] : []));

test.describe('Treatments in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(170_000);

  test('each one changes the sound in its bars only, plays as it exports, and is gone when it is taken away', async ({ page, electronApp }, info) => {
    const song = await songWithAssets(page, name => info.outputPath(name));
    const plain = await exported(page, electronApp, info.outputDir);
    const before = await arrangement(page);
    const table: string[] = [];
    for (const { type, at: [index, bar], bars, more } of PLACED) {
      const layer = more?.asset ? { asset: more.asset } : { track: more?.track ?? 'A' };
      const { treatmentId } = await tool(page, 'arrangement_place_treatment', { index, ...layer, type, bar, ...more });
      const file = await exported(page, electronApp, info.outputDir);
      const heard = await listenToBars(page, song, { bars: BARS });
      const changed = differences(plain, file);
      const levels = peaks(file);
      table.push(`${type} on ${Object.values(layer)}: changed by ${changed} dB, file ${levels.map(Math.round)} dB, playing ${heard.map(b => Math.round(b.level))} dB`);
      expect.soft(changedBars(plain, file), `${type} changes its bars and no other`).toEqual(bars);
      expect.soft(file.left.length, `${type} leaves the length`).toBe(plain.left.length);
      for (const { bar: at, level } of heard) expect.soft(Math.abs(level - levels[at - 1]!), `${type}: bar ${at} plays as loud as the file`).toBeLessThan(3);
      await tool(page, 'arrangement_remove_treatment', { index, ...layer, treatmentId });
      expect.soft((await arrangement(page)).instances, `${type} is out of the project`).toEqual(before.instances);
    }
    console.log(table.join('\n'));
    expect(differences(plain, await exported(page, electronApp, info.outputDir)), 'the song is as it was').toEqual([-120, -120, -120, -120]);
  });

  test('a placed one is selected, moved and deleted by hand, stays with the project, and is in the stems and the stem package', async ({ page, electronApp }, info) => {
    const song = await songWithAssets(page, name => info.outputPath(name));
    page.setDefaultTimeout(15_000);
    const plain = await exported(page, electronApp, info.outputDir);
    await tool(page, 'arrangement_place_treatment', { index: 0, track: 'A', type: 'stutter', bar: 2 });
    await tool(page, 'arrangement_place_treatment', { index: 1, asset: 'Hit', type: 'asset_hit', bar: 1, params: { hit_beats: 4 } });
    expect(changedBars(plain, await exported(page, electronApp, info.outputDir))).toEqual([2, 3]);

    const pane = page.getByTestId('arrangement-pane');
    const row = pane.locator(`[data-sas-part="track"][data-track-id="${song.tracks.A}"]`);
    await row.scrollIntoViewIfNeeded();
    const section = await box(pane.locator('[data-sas-part="instance"]').first());
    const lane = await box(row);
    const bar = (n: number) => ({ x: section.x + (n - 1 + 0.15) * section.width / 2, y: lane.y + lane.height / 2 });
    await edited(page, 'the move', () => drag(page, bar(2), bar(1)));
    expect(changedBars(plain, await exported(page, electronApp, info.outputDir)), 'it sounds where it was put').toEqual([1, 3]);
    await page.mouse.click(bar(1).x, bar(1).y);
    await expect(page.getByRole('dialog', { name: 'Stutter · A' })).toBeVisible();
    await edited(page, 'deleting it', () => page.keyboard.press('Backspace'));
    expect(changedBars(plain, await exported(page, electronApp, info.outputDir)), 'it is gone').toEqual([3]);
    await page.getByTestId('arrangement-undo').click();
    await expect.poll(async () => JSON.stringify(await arrangement(page))).toContain('stutter');

    const kept = await arrangement(page);
    await reopen(page);
    expect(await arrangement(page), 'the project kept both').toEqual(kept);
    const out = await exportSong(page, electronApp, info.outputDir, ['mix', 'stems', 'editableStems', 'stempack']);
    const mix = readWav(out.find(f => f.kind === 'mix')!.path);
    expect(changedBars(plain, mix), 'and they sound as before').toEqual([1, 3]);
    console.log(out.map(f => `${f.kind}: ${f.label}`).join('\n'));
    const stems = out.filter(f => f.kind === 'stem').map(f => readWav(f.path));
    const sum = { rate: mix.rate, left: mix.left.map((_, i) => stems.reduce((all, stem) => all + (stem.left[i] ?? 0), 0)) };
    expect(changedBars(mix, sum), 'the stems together are the song').toEqual([]);
    expect(out.map(f => f.label).join(), 'a treatment is no layer of its own').not.toContain('#');
    expect(out.filter(f => f.kind === 'stempack-manifest')).toHaveLength(1);
    expect(out.filter(f => f.kind === 'stempack-stem')).toHaveLength(stems.length);
  });

  test('the two that are not played yet say so, and leave the song as it was', async ({ page }, info) => {
    await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    const before = await arrangement(page);
    for (const [type, name] of NOT_YET) {
      const reply = await page.evaluate(t => (window as unknown as { electronAPI: { tools: { execute(name: string, params: object): Promise<{ result: unknown }> } } }).electronAPI.tools.execute('arrangement_place_treatment', { index: 0, track: 'A', type: t, bar: 2 }), type);
      expect(reply.result).toMatchObject({ success: false, message: `${name} is not available yet: this engine does not play it.` });
    }
    expect((await arrangement(page)).instances).toEqual(before.instances);
  });
});
