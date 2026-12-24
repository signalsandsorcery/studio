import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { project } from '../flows/studio-page';
import { engine } from './engine-call';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, compose, panel, PARTS, pitchOf, tool } from './tones';

/** The first Play of a long song: every layer of it is still to be rendered. */

const SCENES = 60;
type Seen = { sound: number; words: string[]; levels: [at: number, db: number][] };
type Api = { electronAPI: {
  arrangement: { getPosition(): Promise<{ data: { positionSeconds: number; playing: boolean } | null }>; seek(seconds: number): Promise<unknown> };
  projectBinding: { deleteScene(id: string): Promise<{ success: boolean }> };
  masterMonitor: { getLevels(): Promise<{ leftDb: number; rightDb: number }> };
} };

/** Presses Play and follows the song for so long, or to a place in it, or to its end: when it is first heard, what the page says, how loud it is where. */
const playAndFollow = (page: Page, ms: number, { jump, to = Infinity }: { jump?: number; to?: number } = {}): Promise<Seen> => page.evaluate(async ({ time, jump, to }) => {
  const { arrangement, masterMonitor } = (window as unknown as Api).electronAPI;
  const seen: Seen = { sound: 0, words: [], levels: [] };
  const from = performance.now();
  document.querySelector<HTMLElement>('[data-testid="arrangement-play"]')!.click();
  while (performance.now() - from < time) {
    const { leftDb, rightDb } = await masterMonitor.getLevels();
    const db = Math.max(leftDb, rightDb), at = (await arrangement.getPosition()).data;
    if (!seen.sound && db > -50) {
      seen.sound = performance.now() - from;
      if (jump !== undefined) await arrangement.seek(jump);
    }
    if (at?.playing) seen.levels.push([at.positionSeconds, db]);
    if (at?.playing ? at.positionSeconds > to : seen.levels.length > 0) break;
    for (const one of document.querySelectorAll('[role="status"], [role="alert"]')) {
      const text = one.textContent!.trim();
      if (text && !seen.words.some((had) => had.endsWith(text))) seen.words.push(`${Math.round(performance.now() - from)} ${text}`);
    }
    await new Promise((next) => setTimeout(next, 20));
  }
  return seen;
}, { time: ms, jump, to });

/** What the four layers of a scene read together, in dB; without one of the two soft ones it is 1 dB less. */
const WHOLE = -16.4;

/** The quarter seconds of this stretch in which less than a whole scene is heard. One reading of -120 only says that the meter has nothing new. */
function thinAt({ levels }: Seen, from: number, to: number): number[] {
  const loudest = new Map(Array.from({ length: Math.round((to - from) * 4) }, (_, i) => [Math.round(from * 4) + i, -120]));
  for (const [at, db] of levels) {
    const quarter = Math.floor(at * 4);
    if (loudest.has(quarter)) loudest.set(quarter, Math.max(loudest.get(quarter)!, db));
  }
  return [...loudest].filter(([, db]) => db < WHOLE - 0.5).map(([quarter]) => quarter / 4);
}

/** So many scenes like this one, and nothing else, in the Arranger. */
async function arrange(page: Page, sceneId: string, scenes = SCENES): Promise<void> {
  for (const { id } of (await project(page)).scenes) {
    if (id !== sceneId) expect(await page.evaluate(scene => (window as unknown as Api).electronAPI.projectBinding.deleteScene(scene), id)).toMatchObject({ success: true });
  }
  while ((await project(page)).scenes.length < scenes) await tool(page, 'scene_duplicate', { sceneId, nonce: Math.random() });
  expect((await project(page)).tracks).toHaveLength(scenes * 4);
  await page.getByRole('button', { name: 'Show arranger' }).click();
  await page.getByTestId('arrangement-start').click();
  await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
}

test.describe('A long song in the Arranger, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(175_000);

  test('the first Play begins with its first scenes, and every scene is there when the song gets to it', async ({ page }, info) => {
    const { sceneId, ids } = await compose(page, name => info.outputPath(name), [...PARTS, ...PARTS]);
    // A bar is one second, and a scene has one.
    await tool(page, 'dsl_set_tempo', { bpm: 240 });
    await tool(page, 'scene_set_bars', { sceneId, barLength: 1 });
    for (const [i, id] of ids.entries()) {
      await panel(page, `@signalsandsorcery/${PARTS[i % 2]![0]}-generator`, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 4, velocity: 100 }] });
    }
    await arrange(page, sceneId);
    const seen = await playAndFollow(page, 80_000);
    const { stemsLoading, missingStems, lengthSeconds } = await engine('arrangement.getState');
    const quiet = thinAt(seen, 0.25, SCENES - 0.25);
    console.log('MEASURED', JSON.stringify({ sound: Math.round(seen.sound), words: seen.words, quiet, read: seen.levels.length, last: seen.levels.at(-1), stemsLoading, missing: missingStems.length, lengthSeconds }));
    expect(lengthSeconds).toBeCloseTo(SCENES, 0);
    expect(seen.levels.at(-1)![0], 'the song was followed to its end').toBeGreaterThan(SCENES - 1);
    expect(quiet, 'where a layer is missing in the song').toEqual([]);
    expect(missingStems).toEqual([]);
    expect(seen.sound, 'ms from Play to the first sound').toBeLessThan(3_000);
  });

  test('a jump to the last scene, right after the first Play, is heard as soon as that scene is there', async ({ page }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), [...PARTS, ...PARTS]);
    await arrange(page, sceneId);
    const seen = await playAndFollow(page, 4_000, { jump: SCENES * 8 - 6 });
    const landed = SCENES * 8 - 6, quiet = thinAt(seen, landed, landed + 3);
    console.log('MEASURED jump', JSON.stringify({ sound: Math.round(seen.sound), words: seen.words, quiet, last: seen.levels.at(-1) }));
    expect(seen.levels.at(-1)![0], 'it plays there').toBeGreaterThan(landed + 3);
    expect(quiet.filter(at => at >= landed + 1), 'where a layer of the last scene is missing').toEqual([]);
  });

  test('layers that take long: Play waits for its first scene, Stop and Play again does not, and an edit and the export have the whole song', async ({ page, electronApp }, info) => {
    const [scenes, seconds] = [6, 64];
    const { sceneId } = await compose(page, name => info.outputPath(name), [...PARTS, ...PARTS]);
    await tool(page, 'dsl_set_tempo', { bpm: 60 });
    await tool(page, 'scene_set_bars', { sceneId, barLength: seconds / 4 });
    await arrange(page, sceneId, scenes);
    const first = await playAndFollow(page, 30_000, { to: 3 });
    await page.evaluate(() => (window as unknown as Api).electronAPI.arrangement.stop(true));
    const again = await playAndFollow(page, 5_000, { to: 1.5 });
    const last = (await project(page)).scenes.at(-1)!.id;
    const synth = `@signalsandsorcery/${PARTS[0][0]}-generator`;
    const tracks = await panel(page, synth, last, 'getPluginTracks') as { id: string }[];
    for (const { id } of tracks) await panel(page, synth, last, 'writeMidiClip', id, { notes: [{ pitch: 72, startBeat: 0, durationBeats: 16, velocity: 100 }] });
    await page.evaluate(() => (window as unknown as Api).electronAPI.arrangement.stop(true));
    await allow(electronApp);
    const folder = info.outputPath('out');
    mkdirSync(folder);
    const asked = await tool(page, 'arrangement_export', { outputs: ['mix'], path: folder, name: 'Slow' });
    await tool(page, 'wait_for_job', { jobId: asked.jobId, timeoutSeconds: 100 });
    const mix = join(folder, readdirSync(folder, { recursive: true }).map(String).find(name => name.endsWith('.wav'))!);
    const pitches = Array.from({ length: scenes }, (_, i) => Math.round(pitchOf(mix, i * seconds + 8)));
    console.log('MEASURED slow', JSON.stringify({ sound: Math.round(first.sound), words: first.words, quiet: thinAt(first, 0, 2), began: first.levels[0], again: Math.round(again.sound), quietAgain: thinAt(again, 0.25, 1), pitches }));
    expect(thinAt(first, 0, 2), 'where a layer of the first scene is missing').toEqual([]);
    expect(thinAt(again, 0.25, 1), 'the same after Stop and Play').toEqual([]);
    expect(again.sound, 'ms from the second Play to its sound').toBeLessThan(1_000);
    expect(pitches, 'what the file has in each scene').toEqual([480, 480, 480, 480, 480, 960]);
  });
});
