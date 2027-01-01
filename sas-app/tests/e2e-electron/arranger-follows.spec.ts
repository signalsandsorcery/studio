import { readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { project, SYNTH } from '../flows/studio-page';
import { arrangeSong, listenToBars, type Song } from './arranged';
import { isolated } from './isolated-profile';
import { engineFolder } from './this-computer';
import { panel, tone, tool, type Studio } from './tones';

/** What is played changes while the arranger is open and the song runs: it is heard at the next pass, and the song does not stop. */

type Api = Studio & { electronAPI: { arrangement: {
  getPosition(): Promise<{ data?: { positionSeconds: number; playing: boolean } }>; seek(seconds: number): Promise<unknown>; stop(rewind: boolean): Promise<unknown>;
} } };
interface Passage { /** The level of each beat, in dB, in the order they went by. */ beats: { beat: number; level: number }[]; stopped: number; jumps: number[] }

/** Listen to the running song. A beat is a quarter of a second (the song's 240); its level is the loudest of its first half, where the note sounds. */
const passage = (page: Page, seconds: number): Promise<Passage> => page.evaluate(async time => {
  const { arrangement, masterMonitor } = (window as unknown as Api).electronAPI;
  const beats: { beat: number; level: number }[] = [], jumps: number[] = [];
  let stopped = 0, last = -1, at = performance.now();
  for (const end = performance.now() + time; performance.now() < end; await new Promise(next => setTimeout(next, 10))) {
    const [{ data }, { leftDb, rightDb }] = await Promise.all([arrangement.getPosition(), masterMonitor.getLevels()]);
    if (!data?.playing) { stopped++; continue; }
    const now = performance.now(), moved = data.positionSeconds - last;
    if (last >= 0 && moved > 0 && Math.abs(moved - (now - at) / 1000) > 0.15) jumps.push(moved);
    last = data.positionSeconds; at = now;
    const beat = Math.floor(last * 4), part = (last * 4) % 1;
    if (beats.at(-1)?.beat !== beat) beats.push({ beat, level: -120 });
    if (part > 0.1 && part < 0.6) beats.at(-1)!.level = Math.max(beats.at(-1)!.level, leftDb, rightDb);
  }
  return { beats, stopped, jumps };
}, seconds * 1000);

const notes = (page: Page, song: Song, played: { startBeat: number; velocity: number }[]) =>
  panel(page, SYNTH, song.scenes.A!, 'writeMidiClip', song.tracks.A!, { notes: played.map(note => ({ pitch: 60, durationBeats: 0.5, ...note })) });

test.describe('The open arranger in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(175_000);

  test('notes, sound and length changed under the running song are heard at the next pass', async ({ page }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    await page.evaluate(() => {
      const w = window as unknown as { changes: number; electronAPI: { arrangement: { on(name: string, heard: () => void): void } } };
      w.changes = 0;
      w.electronAPI.arrangement.on('arrangement:stems-status', () => { w.changes++; }); // told once for each change of files
    });
    await page.getByTestId('arrangement-play').click();
    // Play waits until the layers are ready.
    await expect.poll(() => page.evaluate(async () => (await (window as unknown as Api).electronAPI.arrangement.getPosition()).data?.playing), { timeout: 30_000 }).toBe(true);
    await tool(page, 'arrangement_loop_instance', { index: 0 });
    /** What the looped two bars sound like now, beat by beat, once the edit has had its time; the song ran all the while. */
    const heard = async (what: string): Promise<number[]> => {
      const during = await passage(page, 6), after = await passage(page, 4.5);
      expect([during.stopped, after.stopped], `${what}: the song goes on`).toEqual([0, 0]);
      expect([...during.jumps, ...after.jumps].filter(by => by > 0.3), `${what}: without a jump`).toEqual([]);
      return Array.from({ length: 8 }, (_, beat) => Math.max(...after.beats.slice(1, -1).filter(b => b.beat === beat).map(b => b.level)));
    };
    const sounds = (levels: number[]) => levels.map(level => (level > -60 ? 'x' : '-')).join('');
    const before = await heard('before');
    expect(sounds(before)).toBe('xxxxxxxx');

    await notes(page, song, [0, 1, 2, 3].map(startBeat => ({ startBeat, velocity: 100 })).concat([{ startBeat: 6, velocity: 1 }]));
    const edited = await heard('new notes');
    expect(sounds(edited), 'bar 1 and one soft note').toBe('xxxx--x-');
    expect(edited[0]! - edited[6]!, 'which is softer').toBeGreaterThan(10);

    const file = info.outputPath('softer.wav');
    writeFileSync(file, tone(480, 0.025));
    await panel(page, SYNTH, song.scenes.A!, 'setTrackInstrumentSampler', song.tracks.A!, { name: 'softer', zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127 }] });
    expect(edited[0]! - (await heard('a softer sound'))[0]!, 'a quarter of the level').toBeCloseTo(12, 0);

    // A dragged note: many writes, one change of files at the end. A write that took as long as Studio waits for the next one may bring one more.
    await page.evaluate(() => { (window as unknown as { changes: number }).changes = 0; });
    let pauses = 0;
    for (let startBeat = 0; startBeat < 20; startBeat++) {
      const begun = performance.now();
      await notes(page, song, [{ startBeat: startBeat % 8, velocity: 100 }]);
      if (startBeat > 0 && performance.now() - begun > 250) pauses++;
    }
    expect(sounds(await heard('a dragged note')), 'where it was let go').toBe('---x----');
    const changes = await page.evaluate(() => (window as unknown as { changes: number }).changes);
    expect(changes).toBeGreaterThanOrEqual(1);
    expect(changes, `after ${pauses} long writes`).toBeLessThanOrEqual(1 + pauses);

    await tool(page, 'scene_set_bars', { sceneId: song.scenes.A!, barLength: 1 });
    expect(sounds(await heard('one bar')), 'the shorter scene comes round twice in its section').toBe('---x---x');
  });

  test('an edit made while composing is heard from the first bar when the arrangement plays again, and edits are followed from there', async ({ page }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name), ['A', 'B']);
    const levelOf = async () => Math.round((await listenToBars(page, song, { bars: 4 }))[0]!.level);
    const sound = async (name: string, amplitude: number) => {
      const file = info.outputPath(`${name}.wav`);
      writeFileSync(file, tone(480, amplitude));
      await panel(page, SYNTH, song.scenes.A!, 'setTrackInstrumentSampler', song.tracks.A!, { name, zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127 }] });
    };
    const mode = page.getByTestId('arrangement-mode'), stems = page.getByTestId('arrangement-stems');
    const loud = await levelOf();
    await expect(stems).toContainText('up to date');

    await mode.click();
    await expect(mode).toHaveText('Arrange');
    await expect(stems, 'nobody looks now, so nothing is said').toHaveCount(0);
    await sound('half', 0.05);
    expect(await levelOf(), 'Play on the page').toBe(loud - 6);
    await expect(mode).toHaveText('Arranging');
    await page.waitForTimeout(400); // a press just after the end is taken for a Stop
    await page.getByTestId('arrangement-play').click();
    await expect(page.getByTestId('arrangement-play')).toHaveText('Stop');
    await tool(page, 'arrangement_loop_instance', { index: 0 });
    await sound('quarter', 0.025);
    await page.waitForTimeout(2500);
    expect(Math.round(Math.max(...(await passage(page, 2.5)).beats.map(({ level }) => level))), 'the next edit is followed as the song runs').toBe(loud - 12);
    await tool(page, 'arrangement_stop', {});

    await mode.click();
    await expect(mode).toHaveText('Arrange');
    await sound('eighth', 0.0125);
    await tool(page, 'arrangement_play', { fromSeconds: 0 });
    await expect(mode, 'an agent plays it').toHaveText('Arranging');
    await page.waitForTimeout(700);
    const heardThen = await passage(page, 0.8);
    expect(Math.round(Math.max(...heardThen.beats.map(({ level }) => level)))).toBeLessThanOrEqual(loud - 17);
    await tool(page, 'arrangement_stop', {});
  });

  test('Stop, leaving the arranger or closing the project while an edit renders: nothing plays by itself, and no part of a file stays', async ({ page }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name), ['A'], 'tool');
    const { path } = await project(page) as unknown as { path: string };
    const cache = join(engineFolder(), 'render-cache-core');
    const parts = () => readdirSync(cache).filter(name => name.includes('.tmp'));
    const files = () => (readdirSync(path, { recursive: true }) as string[]).map(name => ({ name, at: statSync(join(path, name), { throwIfNoEntry: false }) }))
      .filter(({ at }) => at?.isFile()).map(({ name, at }) => `${name} ${at!.size} ${at!.mtimeMs}`).sort();
    const listen = async () => page.evaluate(async () => {
      const { arrangement, masterMonitor } = (window as unknown as Api).electronAPI;
      let playing = 0, level = -120;
      await new Promise(next => setTimeout(next, 300)); // what was sounding at the Stop
      for (const end = performance.now() + 4000; performance.now() < end; await new Promise(next => setTimeout(next, 20))) {
        const [position, { leftDb }] = await Promise.all([arrangement.getPosition().catch(() => null), masterMonitor.getLevels()]);
        if (position?.data?.playing) playing++;
        level = Math.max(level, leftDb);
      }
      return { playing, level };
    });
    /** The first two bars of the song from its start: which beats sound. */
    const fromTheTop = async () => {
      await page.getByTestId('arrangement-play').click();
      await expect.poll(async () => page.evaluate(async () => (await (window as unknown as Api).electronAPI.arrangement.getPosition()).data?.playing), { timeout: 20_000 }).toBe(true);
      const { beats } = await passage(page, 2.2);
      return Array.from({ length: 8 }, (_, beat) => (beats.some(b => b.beat === beat && b.level > -60) ? 'x' : '-')).join('');
    };
    // Sixty-four seconds of song: its layer renders for about a second.
    await tool(page, 'scene_set_bars', { sceneId: song.scenes.A!, barLength: 64 });
    const start = async (beat: number) => {
      await expect.poll(parts, { timeout: 15_000 }).toEqual([]);
      await notes(page, song, [{ startBeat: beat, velocity: 100 }]);
      await expect.poll(() => parts().length, { timeout: 5000, intervals: [15], message: 'the edit renders' }).toBeGreaterThan(0);
    };
    const quiet = async (what: string) => {
      expect(await listen(), what).toEqual({ playing: 0, level: -120 });
      expect(parts(), `${what}: no part of a file`).toEqual([]);
    };

    await notes(page, song, [{ startBeat: 1, velocity: 100 }]);
    await page.waitForTimeout(3000);
    expect(await fromTheTop()).toBe('-x------');

    await start(3);
    await page.evaluate(() => (window as unknown as Api).electronAPI.arrangement.stop(true));
    await quiet('Stop');
    expect(await fromTheTop(), 'the edit is there at the next Play').toBe('---x----');

    await start(5);
    await tool(page, 'arrangement_stop', { leaveArrangeMode: true });
    await quiet('the arranger is left');
    await tool(page, 'arrangement_start', {});
    await page.evaluate(() => (window as unknown as Api).electronAPI.arrangement.stop(true));
    expect(await fromTheTop()).toBe('-----x--');

    await start(6);
    await tool(page, 'project_close', {});
    const closed = files();
    await quiet('the project is closed');
    expect(files(), 'nothing is written into a closed project').toEqual(closed);
    await tool(page, 'project_open', { path });
    await expect.poll(async () => (await project(page).catch(() => null) as { path?: string } | null)?.path).toBe(path);
    await page.waitForTimeout(1500);
    expect(await page.evaluate(async () => (await (window as unknown as Api).electronAPI.arrangement.getPosition()).data?.playing ?? false), 'nor after it opens again').toBe(false);
    await tool(page, 'arrangement_start', {});
    await page.evaluate(() => (window as unknown as Api).electronAPI.arrangement.stop(true));
    expect(await fromTheTop()).toBe('------x-');
  });
});
