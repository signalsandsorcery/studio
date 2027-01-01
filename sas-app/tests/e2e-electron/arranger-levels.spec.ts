import { writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { SYNTH } from '../flows/studio-page';
import { arrangeSong, listenToBars, reopen, type Song } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { panel, tone } from './tones';

/*
 * What the Arranger draws in a layer, and what "Match scene levels" does to the song: judged by the picture's own
 * pixels beside the sound, and by how loud each bar plays.
 */

/** A layer of two bars in eighths: how much of the block's height the wave takes in each beat, and between two notes. */
async function wave(page: Page, song: Song, name: string): Promise<{ notes: number[]; gaps: number[] }> {
  const section = (await page.getByTestId('arrangement-pane').locator('[data-sas-part="instance"]').nth(Object.keys(song.tracks).indexOf(name)).boundingBox())!;
  const track = (await page.locator(`[data-sas-part="track"][data-track-id="${song.tracks[name]}"]`).boundingBox())!;
  return page.evaluate(({ x, width, y, height }) => {
    const canvas = [...document.querySelectorAll<HTMLCanvasElement>('[data-sas-part="lanes"] canvas')].find(one => one.getBoundingClientRect().height > 20)!;
    const box = canvas.getBoundingClientRect(), scale = canvas.width / box.width, context = canvas.getContext('2d')!;
    /** The part of one column that is not the block's own colour, which is what its lowest line shows. */
    const taken = (beat: number) => {
      const { data } = context.getImageData(Math.round((x - box.x + width * beat / 8) * scale), Math.round((y - box.y + 2) * scale), 1, Math.round((height - 4) * scale));
      const rows = data.length / 4, at = (row: number) => data[row * 4 + 1]!;
      let ink = 0;
      for (let row = 0; row < rows; row++) if (Math.abs(at(row) - at(rows - 1)) > 40) ink++;
      return ink / rows;
    };
    const beats = [1, 2, 3, 4, 5, 6];
    return { notes: beats.map(beat => taken(beat + 0.25)), gaps: beats.map(beat => taken(beat + 0.85)) };
  }, { x: section.x, width: section.width, y: track.y, height: track.height });
}

test.describe('Layers and levels in the Arranger, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  const softer = async (page: Page, song: Song, file: string) => {
    writeFileSync(file, tone(480, 0.01));
    await panel(page, SYNTH, song.scenes.A!, 'setTrackInstrumentSampler', song.tracks.A!, { name: 'softer', zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127 }] });
  };
  const levels = async (page: Page, song: Song) => (await listenToBars(page, song, { bars: 4 })).map(({ level }) => level);

  test('a layer shows the wave of its notes, and a softer sound shows a smaller one by itself', async ({ page }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name));
    const least = (all: number[]) => Math.min(...all), most = (all: number[]) => Math.max(...all);
    for (const name of ['A', 'B']) await expect.poll(async () => least((await wave(page, song, name)).notes), `each note of ${name} is drawn`).toBeGreaterThan(0.15);
    const before = await wave(page, song, 'A'), other = await wave(page, song, 'B');
    expect(most(other.notes), 'B is half as loud').toBeLessThan(least(before.notes) * 0.7);
    expect(most(before.gaps), 'and the silence between them').toBeLessThan(least(before.notes) / 2);
    await softer(page, song, info.outputPath('softer.wav'));
    await expect.poll(async () => most((await wave(page, song, 'A')).notes)).toBeLessThan(least(before.notes) * 0.7);
    expect(await wave(page, song, 'B'), 'the other layer stays').toEqual(other);
  });

  test('Match scene levels makes two scenes equally loud; heard without it, given back, and there after reopening', async ({ page }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name));
    const apart = ([a, , b]: number[]) => a! - b!;
    const before = await levels(page, song);
    expect(apart(before)).toBeCloseTo(6, 0);
    await page.getByTestId('kick-levels-run').click();
    await expect(page.getByTestId('kick-levels-result')).toContainText('Matched overall loudness: 2 scenes', { timeout: 60_000 });
    const matched = await levels(page, song);
    expect(Math.abs(apart(matched)), 'equally loud').toBeLessThan(0.5);
    await page.getByTestId('kick-levels-details').click();
    const without = page.getByTestId('kick-levels-hear-without');
    await without.click();
    expect(apart(await levels(page, song)), 'heard without').toBeCloseTo(6, 0);
    await without.click();
    expect(Math.abs(apart(await levels(page, song))), 'and with it').toBeLessThan(0.5);

    // No boost and no cut allowed: nothing is changed; a scene left out stays as it is; and one scene given back.
    const limit = async (what: string, value: string) => { await page.getByTestId(`kick-levels-${what}`).fill(value); await page.getByTestId(`kick-levels-${what}`).blur(); };
    const far = (what: string) => expect.poll(async () => Math.abs(apart(await levels(page, song))), { message: what, timeout: 60_000 });
    await limit('maxBoostDb', '0');
    await limit('maxCutDb', '0');
    await far('no change is allowed').toBeGreaterThan(5);
    await limit('maxBoostDb', '6');
    await limit('maxCutDb', '12');
    await far('and allowed again').toBeLessThan(0.5);
    for (const name of ['A', 'B']) await page.getByTestId(`kick-levels-reset-${song.scenes[name]}`).click();
    await far('each given back').toBeGreaterThan(5);
    const left = page.getByTestId(`kick-levels-exclude-${song.scenes.A}`);
    await left.click();
    await expect(left).toBeChecked();
    await left.click();
    await expect(left).not.toBeChecked();
    await far('matched once more').toBeLessThan(0.5);
    await reopen(page);
    await expect(page.getByTestId('arrangement-mode'), 'a project that opens composes').toHaveText('Arrange');
    expect(Math.abs(apart(await levels(page, song))), 'after a reopen').toBeLessThan(0.5);
  });
});
