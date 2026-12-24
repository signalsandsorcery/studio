import type { Page } from '@playwright/test';
import { project } from '../flows/studio-page';
import { engine } from './engine-call';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, panel, PARTS, tool } from './tones';

/** The first Play of a long song: every layer of it is still to be rendered. */

const SCENES = 60;
type Seen = { sound: number; words: string[]; levels: [at: number, db: number][] };
type Api = { electronAPI: {
  arrangement: { getPosition(): Promise<{ data: { positionSeconds: number; playing: boolean } | null }>; seek(seconds: number): Promise<unknown> };
  projectBinding: { deleteScene(id: string): Promise<{ success: boolean }> };
  masterMonitor: { getLevels(): Promise<{ leftDb: number; rightDb: number }> };
} };

/** Presses Play and follows the song for so long, or to its end: when it is first heard, what the page says, how loud it is where. */
const playAndFollow = (page: Page, ms: number, jump?: number): Promise<Seen> => page.evaluate(async ({ time, jump }) => {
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
    else if (seen.sound && seen.levels.length > 0) break;
    for (const one of document.querySelectorAll('[role="status"], [role="alert"]')) {
      const text = one.textContent!.trim();
      if (text && !seen.words.some((had) => had.endsWith(text))) seen.words.push(`${Math.round(performance.now() - from)} ${text}`);
    }
    await new Promise((next) => setTimeout(next, 20));
  }
  return seen;
}, { time: ms, jump });

/** The quarter seconds of this stretch in which nothing is heard. One reading of -120 only says that the meter has nothing new. */
function silentAt({ levels }: Seen, from: number, to: number): number[] {
  const loudest = new Map(Array.from({ length: Math.round((to - from) * 4) }, (_, i) => [Math.round(from * 4) + i, -120]));
  for (const [at, db] of levels) {
    const quarter = Math.floor(at * 4);
    if (loudest.has(quarter)) loudest.set(quarter, Math.max(loudest.get(quarter)!, db));
  }
  return [...loudest].filter(([, db]) => db < -40).map(([quarter]) => quarter / 4);
}

/** Sixty scenes like this one, and nothing else, in the Arranger. */
async function arrange(page: Page, sceneId: string): Promise<void> {
  for (const { id } of (await project(page)).scenes) {
    if (id !== sceneId) expect(await page.evaluate(scene => (window as unknown as Api).electronAPI.projectBinding.deleteScene(scene), id)).toMatchObject({ success: true });
  }
  while ((await project(page)).scenes.length < SCENES) await tool(page, 'scene_duplicate', { sceneId, nonce: Math.random() });
  expect((await project(page)).tracks).toHaveLength(SCENES * 4);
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
    const quiet = silentAt(seen, 0.25, SCENES - 0.25);
    console.log('MEASURED', JSON.stringify({ sound: Math.round(seen.sound), words: seen.words, quiet, read: seen.levels.length, last: seen.levels.at(-1), stemsLoading, missing: missingStems.length, lengthSeconds }));
    expect(lengthSeconds).toBeCloseTo(SCENES, 0);
    expect(seen.levels.at(-1)![0], 'the song was followed to its end').toBeGreaterThan(SCENES - 1);
    expect(quiet, 'where the song was silent').toEqual([]);
    expect(missingStems).toEqual([]);
    expect(seen.sound, 'ms from Play to the first sound').toBeLessThan(3_000);
  });

  test('a jump to the last scene, right after the first Play, is heard as soon as that scene is there', async ({ page }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), [...PARTS, ...PARTS]);
    await arrange(page, sceneId);
    const seen = await playAndFollow(page, 4_000, SCENES * 8 - 6);
    const landed = SCENES * 8 - 6, quiet = silentAt(seen, landed, landed + 3);
    console.log('MEASURED jump', JSON.stringify({ sound: Math.round(seen.sound), words: seen.words, quiet, last: seen.levels.at(-1) }));
    expect(seen.levels.at(-1)![0], 'it plays there').toBeGreaterThan(landed + 3);
    expect(quiet.filter(at => at >= landed + 1), 'where the last scene is silent').toEqual([]);
  });
});
