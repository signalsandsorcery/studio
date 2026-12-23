/** A Play in the same moment as a project is chosen plays that project once it is open. Only a Stop, or a newer Play, takes its place. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { project } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { listenAtSpeakers, loudest, type Speakers } from './helpers/speakers';

type Answer = { success: boolean };
type Lab = { electronAPI: {
  binding: { openProject(id: string): Promise<Answer> };
  deck: Record<'play' | 'stop', (deck: string) => Promise<Answer>>;
} };

/** Two songs of one long note, two octaves apart. The second is open. */
async function twoSongs(page: Page): Promise<string> {
  await listenAtSpeakers(page);
  let first = '';
  for (const [name, pitch] of [['One', 45], ['Two', 69]] as const) {
    const { plugin } = await openNewProject(page, name);
    const { id } = await plugin<{ id: string }>('createTrack', [{ name: 'Note', meta: { presetId: 'lead-soft-sine' } }]);
    await plugin('writeMidiClip', [id, { notes: [{ pitch, velocity: 110, startBeat: 0, durationBeats: 16 }] }]);
    first ||= (await project(page)).id;
  }
  return first;
}

/** How often the sound crosses zero upwards in a second: the pitch of a soft sine. */
const pitch = (page: Page) => page.evaluate(async () => {
  const recorder = (window as unknown as Speakers).record();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  recorder.close();
  const samples = recorder.read();
  return samples.filter((x, i) => i > 0 && samples[i - 1] < 0 && x >= 0).length;
});

test('play-while-opening: the project that was just chosen plays, not the one before and not silence @web', async ({ page }) => {
  test.setTimeout(90_000);
  const first = await twoSongs(page);
  const play = page.getByTestId('deck-play-button');
  await play.click();
  await expect(play).toHaveAttribute('title', 'Stop');
  const second = await pitch(page);
  const answers = await page.evaluate(async (id) => {
    const { binding, deck } = (window as unknown as Lab).electronAPI;
    return Promise.all([binding.openProject(id), deck.play('loop-a')]);
  }, first);
  expect(answers).toMatchObject([{ success: true }, { success: true }]);
  expect((await project(page)).id).toBe(first);
  await page.waitForTimeout(500);
  expect((await loudest(page, 800))[0], 'heard').toBeGreaterThan(-40);
  expect(await pitch(page) / second, 'the first song is two octaves lower').toBeCloseTo(0.25, 1);
  await expect(play).toHaveAttribute('title', 'Stop');
});

test('play-while-opening: a Stop before the project is open takes the Play back @web', async ({ page }) => {
  test.setTimeout(90_000);
  const first = await twoSongs(page);
  const answers = await page.evaluate(async (id) => {
    const { binding, deck } = (window as unknown as Lab).electronAPI;
    const opened = binding.openProject(id);
    const played = deck.play('loop-a');
    await deck.stop('loop-a');
    return Promise.all([opened, played]);
  }, first);
  expect(answers).toMatchObject([{ success: true }, { success: false, state: 'cancelled' }]);
  expect((await loudest(page, 1500))[0], 'silent').toBeLessThan(-90);
  await expect(page.getByTestId('deck-play-button')).toHaveAttribute('title', 'Play');
});
