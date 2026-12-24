import type { Page } from '@playwright/test';
import { SYNTH } from '../flows/studio-page';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { panel, type Studio } from './tones';

/**
 * The arrangement's line starts with the sound, also on the first Play of an app that was just started. The sound is read
 * from the engine's output meter, which tells a note some 20 ms before it leaves the speaker, give or take a block: at the first
 * note the line still waits at the beginning, and at the later ones it is a little behind.
 */

/** Seconds between two notes: four beats of the song's 240 a minute. */
const EVERY = 1;
type Seen = { notes: number[]; line: [at: number, x: number][] };

/** Plays from the beginning by the button, and says for each note how far the line is past it when the meter shows it, in ms. */
async function pastTheNotes(page: Page, begin: number, beat: number): Promise<number[]> {
  const listening = page.evaluate(async () => {
    const { masterMonitor } = (window as unknown as Studio).electronAPI;
    const seen: Seen = { notes: [], line: [] };
    const look = (): void => {
      const line = document.querySelector('[data-sas-part="playhead"]');
      if (line) seen.line.push([performance.now(), line.getBoundingClientRect().left]);
      if (seen.notes.length < 5) requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
    const lately: [number, number][] = [];
    for (const end = performance.now() + 20_000; performance.now() < end && seen.notes.length < 5; await new Promise((next) => setTimeout(next, 2))) {
      const { leftDb } = await masterMonitor.getLevels();
      const now = performance.now();
      while (lately[0] && now - lately[0][0] > 300) lately.shift();
      const least = Math.min(...lately.map(([, db]) => db));
      if (leftDb > -50 && leftDb > least + 10 && now - (seen.notes.at(-1) ?? 0) > 500) seen.notes.push(now);
      lately.push([now, leftDb]);
    }
    return seen;
  });
  await page.waitForTimeout(400);
  await page.getByTestId('arrangement-play').click();
  const { notes, line } = await listening;
  await page.getByTestId('arrangement-play').click();
  await expect(page.getByTestId('arrangement-play')).toHaveText('Play');
  expect(notes, 'five notes are heard').toHaveLength(5);
  return notes.slice(0, 4).map((time, n) => {
    const next = line.findIndex(([at]) => at >= time);
    const [[t0, x0], [t1, x1]] = [line[next - 1]!, line[next]!];
    return Math.round((((x0 + ((x1 - x0) * (time - t0)) / (t1 - t0) - begin) / beat / 4) - n * EVERY) * 1000);
  });
}

test.describe('The arrangement\'s line in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);

  test('it is with the sound from the first note of the first Play on', async ({ page }, info) => {
    // One short note a second. Both scenes are two bars of a second.
    await arrangeSong(page, (name) => info.outputPath(name), ['A', 'B', 'C'], 'page', async (name, sceneId) => {
      const [{ id }] = await panel(page, SYNTH, sceneId, 'getPluginTracks') as { id: string }[] as [{ id: string }];
      await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: [0, 4].map((startBeat) => ({ pitch: 60, startBeat, durationBeats: 0.5, velocity: 100 })) });
    });
    const blocks = page.locator('[data-instance-id]');
    await expect(blocks).toHaveCount(3);
    const [begin, second] = await blocks.evaluateAll((all) => all.map((one) => one.getBoundingClientRect().left).sort((a, b) => a - b));
    const beat = (second! - begin!) / 8;
    for (const which of ['first', 'second']) {
      if (which === 'second') {
        await page.evaluate(() => (window as unknown as { electronAPI: { arrangement: { seek(at: number): Promise<unknown> } } }).electronAPI.arrangement.seek(0));
        await page.waitForTimeout(600);
      }
      const past = await pastTheNotes(page, begin!, beat);
      console.log(`MEASURED ${which} Play: the line past each note as the meter shows it, ms: ${past.join(' ')}`);
      expect(past[0], `${which} Play: the line does not start before the sound: ${past.join(' ')}`).toBeLessThan(15);
      for (const ms of past) expect(Math.abs(ms), `${which} Play: ${past.join(' ')}`).toBeLessThan(100);
    }
  });
});
