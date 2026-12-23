import { writeFileSync } from 'node:fs';
import type { Locator, Page } from '@playwright/test';
import type { ArrangementViewState } from '../../src/shared/types/arrangement-editor.types';
import { expect } from './fixtures/electron-fixture';
import { apiReady, project, SYNTH } from '../flows/studio-page';
import { panel, tone, tool } from './tones';

/** An arranged song on Desktop, and which of its tracks sound in which bar when the Arranger plays it. */

type Levels = { positionSeconds?: number; master: { leftDb: number; rightDb: number }; tracks: Record<string, { peakDb: number }> };
type Api = { electronAPI: {
  arrangement: {
    getView(projectId: string): Promise<{ ok: boolean; data: ArrangementViewState }>;
    getPosition(): Promise<{ ok: boolean; data: { positionSeconds: number; playing: boolean } | null }>;
    seek(seconds: number): Promise<{ ok: boolean }>;
    stop(returnToStart: boolean): Promise<{ ok: boolean }>;
    setLevelStreaming(on: boolean): Promise<{ ok: boolean; error?: string }>;
    on(channel: 'engine:arrangementLevels', heard: (levels: Levels) => void): () => void;
  };
  masterMonitor: { getLevels(): Promise<{ leftDb: number; rightDb: number }> };
  projectBinding: { deleteScene(id: string): Promise<{ success: boolean }> };
} };

/** Beats a minute: a 4/4 bar is one second. */
const BPM = 240;
export interface Song { projectId: string; scenes: Record<string, string>; tracks: Record<string, string> }

/** A song of two-bar scenes, one track each, named by one letter, arranged in that order: A is loud and B is softer. */
export async function arrangeSong(page: Page, fileFor: (name: string) => string, names: readonly string[] = ['A', 'B'], start: 'page' | 'tool' = 'page',
  /** What else is in a scene, made before the song is arranged. */ also?: (name: string, sceneId: string) => Promise<void>): Promise<Song> {
  type New = { electronAPI: { binding: { newProject(): Promise<{ success: boolean }> } } };
  expect((await page.evaluate(() => (window as unknown as New).electronAPI.binding.newProject())).success).toBe(true);
  const blank = (await project(page)).scenes.map(scene => scene.id);
  const song: Song = { projectId: '', scenes: {}, tracks: {} };
  for (const [i, name] of names.entries()) {
    const sceneId = song.scenes[name] = String((await tool(page, 'scene_create', { name })).sceneId);
    await tool(page, 'scene_activate', { sceneId });
    await expect.poll(async () => (await project(page)).active_scene_id).toBe(sceneId);
    await tool(page, 'set_musical_context', { bpm: BPM, key: 'C major', chords: 'C - F', genre: 'house' });
    await tool(page, 'scene_set_bars', { sceneId, barLength: 2 });
    const file = fileFor(`${name}.wav`);
    writeFileSync(file, tone(480 + 120 * i, 0.1 / 2 ** i));
    const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name, role: 'pads' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', id, { name, zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127 }] });
    // Short notes: the engine tells the meters only when a level changes, and a bar's last note is over before its end.
    await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: Array.from({ length: 8 }, (_, startBeat) => ({ pitch: 60, startBeat, durationBeats: 0.5, velocity: 100 })) });
    song.tracks[name] = id;
    await also?.(name, sceneId);
  }
  for (const id of blank) {
    expect(await page.evaluate(scene => (window as unknown as Api).electronAPI.projectBinding.deleteScene(scene), id)).toMatchObject({ success: true });
  }
  await page.reload();
  await apiReady(page);
  song.projectId = (await project(page)).id;
  await page.getByRole('button', { name: 'Show arranger' }).click();
  if (start === 'page') await page.getByTestId('arrangement-start').click();
  else await tool(page, 'arrangement_start', {});
  await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
  return song;
}

/** The arrangement as the project has it. */
export async function arrangement(page: Page): Promise<NonNullable<ArrangementViewState['doc']>> {
  const { id } = await project(page);
  const reply = await page.evaluate(projectId => (window as unknown as Api).electronAPI.arrangement.getView(projectId), id);
  expect(reply.ok && reply.data.doc, 'the project has an arrangement').toBeTruthy();
  return reply.data.doc!;
}

export interface Bar { bar: number; heard: string; /** The loudest the arrangement's master reads in it, in dB. */ level: number; /** The same at the app's output. */ output: number;
  /** What the engine said when no level came for most of the bar: whether the song still ran and sounded. */ quiet?: string }

/**
 * Press Play and write down the bars that go by, in order, with the tracks that sound in each, read from the engine's
 * own meters: a row's meter reads before its Mute and Solo, so a bar counts only where the master sounds too. Without `seconds` it plays the song once from the start; with it, it follows a loop for that long.
 */
export async function listenToBars(page: Page, song: Song, { bars, seconds }: { bars: number; seconds?: number }): Promise<Bar[]> {
  const names = Object.fromEntries(Object.entries(song.tracks).map(([name, id]) => [id, name]));
  const play = page.getByTestId('arrangement-play');
  await expect(play).toHaveText('Play');
  await expect(play).toBeEnabled();
  if (seconds === undefined) await page.evaluate(() => (window as unknown as Api).electronAPI.arrangement.seek(0));
  const listening = page.evaluate(async ({ names, bars, seconds }) => {
    const { arrangement, masterMonitor } = (window as unknown as Api).electronAPI;
    const passed: { bar: number; heard: string[]; level: number; output: number; quiet?: string }[] = [];
    let over = false, last = -1, output = -120, reports = 0;
    let bar: (typeof passed)[number] | undefined, before = 0;
    // A silent bar has no levels to tell, so the bars come from the playhead too.
    const at = (position: number) => {
      const bar = Math.floor(position) + 1;
      const back = last - position;
      if (seconds === undefined && (back > 0.5 || bar > bars)) over = true;
      if (over || (back > 0 && back <= 0.5)) return undefined; // the end, or a level that comes late
      last = position;
      if (passed.at(-1)?.bar !== bar) passed.push({ bar, heard: [], level: -120, output: -120 });
      return passed.at(-1);
    };
    const off = arrangement.on('engine:arrangementLevels', ({ positionSeconds, tracks, master }) => {
      reports++;
      const now = positionSeconds === undefined ? undefined : at(positionSeconds);
      // The start of a bar still holds the peak of the bar before it.
      if (!now || positionSeconds! % 1 < 0.2) return;
      now.level = Math.max(now.level, master.leftDb, master.rightDb);
      for (const [key, { peakDb }] of Object.entries(tracks)) {
        const name = names[key.slice(key.indexOf('|') + 1)] ?? '?';
        if (peakDb > -50 && !now.heard.includes(name)) now.heard.push(name);
      }
    });
    const limit = (seconds ?? bars + 6) * 1000;
    for (const begun = performance.now(); !over && performance.now() - begun < limit; await new Promise(next => setTimeout(next, 25))) {
      const { leftDb, rightDb } = await masterMonitor.getLevels();
      output = Math.max(output, leftDb, rightDb);
      const { data } = await arrangement.getPosition();
      const now = data?.playing ? at(data.positionSeconds) : undefined;
      if (now && data!.positionSeconds % 1 > 0.3) now.output = Math.max(now.output, leftDb, rightDb);
      if (now && now !== bar) { bar = now; before = reports; }
      if (now && !now.quiet && reports === before && data!.positionSeconds % 1 > 0.6) {
        const first = data!;
        await new Promise(next => setTimeout(next, 60));
        const second = (await arrangement.getPosition()).data;
        const subscribed = await arrangement.setLevelStreaming(true);
        now.quiet = JSON.stringify({ first, second, output: now.output, reportsBefore: before, subscribed });
      }
    }
    off();
    return { output, passed: passed.map(({ bar, heard, level, output, quiet }) => ({ bar, level, output, quiet, heard: (level > -50 && heard.sort().join('')) || '-' })) };
  }, { names, bars, seconds });
  // A press within 250 ms of the song's own end counts as a Stop that came late.
  await page.waitForTimeout(300);
  await play.click();
  const { passed, output } = await listening;
  if (seconds !== undefined) expect(await play.textContent(), 'a loop goes on').toBe('Stop');
  // Not by the button: when the song has just ended, that press would start it again.
  await page.evaluate(() => (window as unknown as Api).electronAPI.arrangement.stop(false));
  await expect(play).toHaveText('Play');
  expect(output, `the master output hears it: ${JSON.stringify(passed)}`).toBeGreaterThan(-40);
  return passed;
}

/**
 * The bars that go by, in one line: `1A 2A 3B 4-` is two bars of A, one of B and one of silence. Now and then the
 * engine's level reports pause: a bar that sounds at the output without a report is listened to once more, and a
 * failure says what the engine told about each bar without a report, and the audio device it plays on.
 */
export async function expectBars(page: Page, song: Song, what: string, wanted: string | RegExp, how: { bars: number; seconds?: number }): Promise<void> {
  let bars = await listenToBars(page, song, how);
  if (bars.some(({ heard, output }) => heard === '-' && output > -50)) {
    console.log(`Level reports paused, listening again: ${JSON.stringify(bars)}`);
    bars = await listenToBars(page, song, how);
  }
  const line = bars.map(({ bar, heard }) => `${bar}${heard}`).join(' ');
  if (typeof wanted === 'string' ? line === wanted : wanted.test(line)) return;
  const device = await tool(page, 'audio_get_current_device', {}).then(JSON.stringify, String);
  const told = bars.filter(({ quiet }) => quiet).map(({ bar, quiet }) => `\n  bar ${bar}: ${quiet}`).join('');
  expect(line, `${what}; bars without a level report:${told || ' none'}\n  device: ${device}`).toMatch(wanted);
  expect(line, what).toBe(wanted);
}

export const box = async (control: Locator) => (await control.boundingBox())!;

export async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 5 });
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
}

/** Make one edit by hand: the arrangement changes, one Undo gives back what was there, and Redo the edit. */
export async function edited(page: Page, what: string, edit: () => Promise<void>): Promise<void> {
  const before = await arrangement(page);
  await edit();
  await expect.poll(() => arrangement(page), `${what} changes the arrangement`).not.toEqual(before);
  const after = await arrangement(page);
  await page.getByTestId('arrangement-undo').click();
  await expect.poll(() => arrangement(page), `one Undo takes ${what} back`).toEqual(before);
  await page.getByTestId('arrangement-redo').click();
  await expect.poll(() => arrangement(page), `Redo makes ${what} again`).toEqual(after);
}

/** Close the project and open it again. */
export async function reopen(page: Page): Promise<void> {
  const { path } = await project(page) as unknown as { path: string };
  await tool(page, 'project_close', {});
  await tool(page, 'project_open', { path });
  await expect.poll(async () => (await project(page).catch(() => null) as { path?: string } | null)?.path).toBe(path);
}
