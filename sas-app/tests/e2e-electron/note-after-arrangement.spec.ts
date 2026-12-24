import type { Locator, Page } from '@playwright/test';
import { openPanel, SYNTH } from '../flows/studio-page';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { panel, tool, type Studio } from './tones';

/**
 * A note drawn in the piano roll is heard, also after the arrangement has played: nobody has to press Play on a scene
 * first. Judged by the engine's output meter, never by what the call answers.
 * Waits for the engine that plays such notes: with the one of today they are silent until a scene has played.
 */

/** How late a drawn note may be heard, in ms. The first one after the arrangement may wait for the output to change hands. */
const LATE = 400;
const HEARD = -50, QUIET = -70;
type Heard = { loudest: number; /** From the hand's last move or press to the sound, in ms. */ after: number | null };
type Listening = Window & { heard?: Heard & { from: number; over: boolean } };

const output = (page: Page): Promise<number> => page.evaluate(async () => {
  const { leftDb, rightDb } = await (window as unknown as Studio).electronAPI.masterMonitor.getLevels();
  return Math.max(leftDb, rightDb);
});
const quiet = (page: Page, when: string): Promise<void> => expect.poll(() => output(page), `it is quiet ${when}`).toBeLessThan(QUIET);

/** Does `act` in the quiet, and says how loud the output became and how soon. */
async function hear(page: Page, when: string, act: () => Promise<void>): Promise<Heard> {
  await quiet(page, when);
  await page.evaluate((least) => {
    const probe: NonNullable<Listening['heard']> = (window as unknown as Listening).heard = { loudest: -120, after: null, from: performance.now(), over: false };
    const hand = (): void => { if (probe.after === null && !probe.over) probe.from = performance.now(); };
    for (const type of ['pointerup', 'pointermove']) window.addEventListener(type, hand, true);
    void (async () => {
      const { masterMonitor } = (window as unknown as Studio).electronAPI;
      while (!probe.over) {
        const { leftDb, rightDb } = await masterMonitor.getLevels();
        probe.loudest = Math.max(probe.loudest, leftDb, rightDb);
        if (probe.after === null && probe.loudest > least) probe.after = Math.round(performance.now() - probe.from);
        await new Promise((next) => setTimeout(next, 2));
      }
      for (const type of ['pointerup', 'pointermove']) window.removeEventListener(type, hand, true);
    })();
  }, HEARD);
  await act();
  await page.waitForTimeout(1_000);
  const { loudest, after } = await page.evaluate(() => {
    const probe = (window as unknown as Listening).heard!;
    probe.over = true;
    return probe;
  });
  console.log(`MEASURED ${when}: ${after === null ? 'silent' : `heard after ${after} ms`}, loudest ${loudest.toFixed(1)} dB`);
  return { loudest, after };
}

test.describe('A note drawn after the arrangement has played, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);

  test.fixme('it is heard without a Play on the scene', async ({ page }, info) => {
    // Setting a scene's length clears its chords, and without chords the panel of its synths does not open.
    const song = await arrangeSong(page, (name) => info.outputPath(name), ['A', 'B'], 'page', async () => {
      await tool(page, 'set_musical_context', { key: 'C major', chords: 'C - F' });
    });
    // The open arranger leaves the panels no room below the scenes: its upper edge is pulled down, as a person does.
    const handle = page.locator('[data-testid^="deck-resize-handle"]').first();
    let was = 0;
    await expect.poll(async () => { const { y } = (await handle.boundingBox())!, still = y === was; was = y; return still; }, { message: 'the arranger is open and still', intervals: [300] }).toBe(true);
    const edge = (await handle.boundingBox())!;
    await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
    await page.mouse.down();
    await page.mouse.move(edge.x + edge.width / 2, edge.y + 330, { steps: 5 });
    await page.mouse.up();
    const pianoRoll = async (name: string): Promise<Locator> => {
      const row = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${song.tracks[name]}"]`);
      await openPanel(page, 'synths');
      await row.getByTestId('sdk-plugin-button').click();
      await row.getByTestId('sdk-drawer-tab-edit').click();
      await expect(row.getByTestId('sdk-pr-note'), `${name} shows its notes`).toHaveCount(8);
      return row;
    };
    /** The middle of an empty cell above the scene's own note on that beat, one row for each semitone. */
    const cell = async (row: Locator, beat: number, above: number): Promise<{ x: number; y: number }> => {
      const note = row.locator(`[data-testid="sdk-pr-note"][data-pitch="60"][data-start-beat="${beat}"]`);
      await note.scrollIntoViewIfNeeded();
      const { x, y, height } = (await note.boundingBox())!;
      return { x: x + 2, y: y + height / 2 - above * height };
    };
    const written = async (name: string): Promise<string[]> =>
      (await panel(page, SYNTH, song.scenes[name]!, 'readMidiNotes', song.tracks[name]!) as { clips: { notes: { pitch: number; startBeat: number }[] }[] })
        .clips.flatMap(({ notes }) => notes).filter(({ pitch }) => pitch !== 60).map(({ pitch, startBeat }) => `${pitch} at ${Math.floor(startBeat)}`).sort();
    const draw = async (row: Locator, beat: number): Promise<void> => {
      const { x, y } = await cell(row, beat, 2);
      await page.mouse.click(x, y);
    };
    /** Not at once: a silent case must not hide the ones after it. */
    const sounds = ({ after }: Heard, what: string): void => {
      expect.soft(after, `${what} is heard`).not.toBeNull();
      if (after !== null) expect.soft(after, `${what} is heard in time`).toBeLessThan(LATE);
    };

    const last = await pianoRoll('B');
    sounds(await hear(page, 'before the arrangement plays', () => draw(last, 1)), 'a note drawn before');
    await expect.poll(() => written('B')).toEqual(['62 at 1']);

    const play = page.getByTestId('arrangement-play');
    await play.click();
    await expect.poll(() => output(page), 'the arrangement is heard').toBeGreaterThan(HEARD);
    await page.waitForTimeout(2_000);
    await expect(play).toHaveText('Stop');
    await play.click();
    await expect(play).toHaveText('Play');

    sounds(await hear(page, 'after the arrangement', () => draw(last, 2)), 'a note drawn after the arrangement');
    await expect.poll(() => written('B'), 'the note is drawn').toEqual(['62 at 1', '62 at 2']);
    sounds(await hear(page, 'a note moved to another pitch', async () => {
      const from = await cell(last, 2, 2), to = await cell(last, 2, 4);
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y);
      await page.mouse.up();
    }), 'a note moved after the arrangement');
    await expect.poll(() => written('B'), 'the note is moved').toEqual(['62 at 1', '64 at 2']);

    await openPanel(page, 'scenes');
    await page.locator(`[data-testid="vertical-scene-nav-scene"][data-scene-id="${song.scenes.A}"]`).click();
    const first = await pianoRoll('A');
    sounds(await hear(page, 'in another scene, opened after the arrangement', () => draw(first, 1)), 'a note drawn in another scene');
    await expect.poll(() => written('A'), 'the note is drawn').toEqual(['62 at 1']);

    const scene = page.getByTestId('deck-play-button').first();
    await scene.click();
    await expect.poll(() => output(page), 'the scene is heard').toBeGreaterThan(HEARD);
    await scene.click();
    sounds(await hear(page, 'after the scene has played', () => draw(first, 2)), 'a note drawn after a Play on the scene');
    await expect.poll(() => written('A')).toEqual(['62 at 1', '62 at 2']);
  });
});
