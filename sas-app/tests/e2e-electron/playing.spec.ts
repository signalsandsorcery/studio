import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { openPanel, standsStill, SYNTH } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, panel, PARTS, type Studio } from './tones';

/*
 * What a musician moves while a scene plays, by hand on the page and heard at the master output of the real engine: a
 * track's pan, and the loop brackets on a scene's bar track.
 */

/** For `ms`: the loudest each side reads, and the longest time without sound. */
const listen = (page: Page, ms: number) => page.evaluate(async time => {
  const { masterMonitor } = (window as unknown as Studio).electronAPI;
  await new Promise(resolve => setTimeout(resolve, 1500)); // the change before it, and the meter's fall
  const peak = { left: -120, right: -120, quiet: 0 };
  let sound = performance.now();
  for (const end = sound + time; performance.now() < end; await new Promise(resolve => setTimeout(resolve, 25))) {
    const now = await masterMonitor.getLevels();
    peak.left = Math.max(peak.left, now.leftDb);
    peak.right = Math.max(peak.right, now.rightDb);
    if (Math.max(now.leftDb, now.rightDb) > -60) sound = performance.now();
    peak.quiet = Math.max(peak.quiet, performance.now() - sound);
  }
  return peak;
}, ms);

const drag = async (page: Page, from: { x: number; y: number }, to: number) => {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to, from.y, { steps: 8 });
  await page.mouse.up();
};

test.describe('A playing scene in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(100_000);

  test('a track panned by hand to one side is silent on the other, and even again after Undo', async ({ page }, info) => {
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await page.getByTestId('deck-play-button').first().click();
    await openPanel(page, 'synths');
    const slider = page.getByTestId('sdk-track-row').first().locator('[title^="Pan:"] input[type=range]').first();
    await standsStill(slider);
    const even = await listen(page, 1500);
    expect(even.left, 'the tone is heard').toBeGreaterThan(-40);
    expect(Math.abs(even.left - even.right), 'in the middle').toBeLessThan(1);

    const box = (await slider.boundingBox())!;
    const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await drag(page, middle, box.x);
    const left = await listen(page, 1500);
    expect(left.left, 'heard on the left').toBeGreaterThan(-40);
    expect(left.right, 'silent on the right').toBeLessThan(left.left - 40);

    const undone = await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo());
    expect(undone).toMatchObject({ ok: true, label: 'Change track pan' });
    await expect.poll(async () => Number(await slider.inputValue()), 'the slider is back in the middle').toBeCloseTo(0, 2);
    const again = await listen(page, 1500);
    expect(Math.abs(again.left - again.right), 'even again').toBeLessThan(1);
  });

  test('loop brackets dragged on the bar track loop only those bars, and a double-click clears them', async ({ page }, info) => {
    const { sceneId, ids } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    // Four bars at 120 BPM, two seconds each: sound in the first bar only.
    await panel(page, SYNTH, sceneId, 'writeMidiClip', ids[0], { notes: [{ pitch: 60, startBeat: 0, durationBeats: 4, velocity: 100 }] });
    await page.getByTestId('deck-play-button').first().click();
    expect((await listen(page, 9000)).quiet, 'three of the four bars are silent').toBeGreaterThan(3000);

    const scenes = page.getByTestId('accordion-header-scenes');
    if ((await scenes.getAttribute('aria-expanded')) === 'false') await scenes.click();
    // The new project has a scene of its own beside this one.
    const card = page.locator(`[data-testid="vertical-scene-nav-scene"][data-scene-id="${sceneId}"]`);
    const [start, end] = [card.getByTestId(/-loop-start$/), card.getByTestId(/-loop-end$/)];
    await standsStill(end);
    const [a, b] = [(await start.boundingBox())!, (await end.boundingBox())!];
    const [from, to] = [a.x + a.width / 2, b.x + b.width / 2];
    await drag(page, { x: to, y: b.y + b.height / 2 }, from + (to - from) / 4);
    await page.waitForTimeout(6000); // the pass that was playing ends first
    expect((await listen(page, 6000)).quiet, 'the first bar sounds again and again').toBeLessThan(900);

    await card.getByTestId(/-window$/).dblclick();
    await page.waitForTimeout(2000);
    expect((await listen(page, 9000)).quiet, 'the whole scene plays again, with its silent bars').toBeGreaterThan(3000);
  });
});
