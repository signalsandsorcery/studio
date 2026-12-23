import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { apiReady, openPanel, project, standsStill, SYNTH } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { exerciseArrangementPlayback } from '../flows/arranger-flow';
import { heard } from '../flows/mixer';
import { compose, master, panel, PARTS, tool, type Studio } from './tones';

/*
 * What a musician does while a scene or an arrangement plays, by hand on the page and heard at the master output of the
 * real engine: a track's pan and Solo, an animation, the loop brackets on a scene's bar track, and the Arranger's Play.
 */

const undo = (page: Page) => page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo());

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

    expect(await undo(page)).toMatchObject({ ok: true, label: 'Change track pan' });
    await expect.poll(async () => Number(await slider.inputValue()), 'the slider is back in the middle').toBeCloseTo(0, 2);
    const again = await listen(page, 1500);
    expect(Math.abs(again.left - again.right), 'even again').toBeLessThan(1);
  });

  test('Solo on a track silences the track beside it, and Solo off brings it back', async ({ page }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    // A second track in the same panel, far quieter, with the same steady tone file.
    const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'quiet', role: 'pads' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', id, { name: 'quiet', zones: [{ samplePath: info.outputPath('synth.wav'), rootKey: 60, minKey: 0, maxKey: 127 }] });
    await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 16, velocity: 100 }] });
    await panel(page, SYNTH, sceneId, 'setTrackVolume', id, 0.1);
    await page.reload(); // the page shows a track made behind its back only when it reads the scene again
    await apiReady(page);
    await page.getByTestId('deck-play-button').first().click();
    await openPanel(page, 'synths');
    const row = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${id}"]`);
    const solo = row.getByTestId('sdk-solo-button');
    await standsStill(solo);
    const listener = { master: () => master(page) };
    const both = await heard(page, listener);
    expect(both, 'the two tones are heard').toBeGreaterThan(-40);
    await solo.click();
    const alone = await heard(page, listener);
    expect(both - alone, 'only the quiet track is left').toBeGreaterThan(12);
    expect(alone, 'and it is heard').toBeGreaterThan(-70);
    await solo.click();
    expect(Math.abs(await heard(page, listener) - both), 'Solo off: both again').toBeLessThan(1.5);
  });

  test('an Autopan added by hand swings the sound from side to side, and Undo takes it away', async ({ page }, info) => {
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await tool(page, 'plugin_enable', { pluginId: '@signalsandsorcery/animate' }); // it ships switched off
    await page.getByTestId('deck-play-button').first().click();
    /** For six seconds: how far the left side gets above the right, and the right above the left, in dB. */
    const swing = () => page.evaluate(async () => {
      const { masterMonitor } = (window as unknown as Studio).electronAPI;
      await new Promise(resolve => setTimeout(resolve, 1500));
      const far = { left: 0, right: 0, loudest: -120 };
      for (const end = performance.now() + 6000; performance.now() < end; await new Promise(resolve => setTimeout(resolve, 25))) {
        const { leftDb, rightDb } = await masterMonitor.getLevels();
        far.loudest = Math.max(far.loudest, leftDb, rightDb);
        if (Math.max(leftDb, rightDb) < -60) continue;
        far.left = Math.max(far.left, leftDb - rightDb);
        far.right = Math.max(far.right, rightDb - leftDb);
      }
      return far;
    });
    const still = await swing();
    expect(still.loudest, 'the tone is heard').toBeGreaterThan(-40);
    expect(Math.max(still.left, still.right), 'and stays in the middle').toBeLessThan(1);

    const animate = page.getByTestId('accordion-section-animate');
    await openPanel(page, 'animate');
    await animate.getByRole('button', { name: /Add/ }).click();
    await animate.getByRole('button', { name: /Autopan/ }).click();
    const card = page.getByTestId('animation-card-autopan');
    await card.getByTestId('picker-targets').getByRole('button').first().click();
    const moving = await swing();
    expect(moving.left, 'it swings left').toBeGreaterThan(3);
    expect(moving.right, 'and right').toBeGreaterThan(3);

    const undone = await undo(page);
    expect(undone.ok).toBe(true);
    const after = await swing();
    expect(after.loudest, 'the tone is still heard').toBeGreaterThan(-40);
    expect(Math.max(after.left, after.right), 'in the middle again').toBeLessThan(1);
    await expect(card, 'and its card is gone').toHaveCount(0);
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

  test('the Arranger plays the arranged track: its playhead moves, the master hears it, and Stop is silence', async ({ page }, info) => {
    const { sceneId, ids } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    // Short notes: the engine tells the track meters only when a level changes, and one long tone never does.
    await panel(page, SYNTH, sceneId, 'writeMidiClip', ids[0], { notes: Array.from({ length: 16 }, (_, startBeat) => ({ pitch: 60, startBeat, durationBeats: 0.5, velocity: 100 })) });
    const { id: projectId, scenes } = await project(page);
    // The new project's own blank scene would come first in the arrangement, eight seconds of silence.
    for (const { id } of scenes) if (id !== sceneId) {
      expect(await page.evaluate(blank => (window as unknown as { electronAPI: { projectBinding: { deleteScene(id: string): Promise<{ success: boolean }> } } })
        .electronAPI.projectBinding.deleteScene(blank), id)).toMatchObject({ success: true });
    }
    await page.getByRole('button', { name: 'Show arranger' }).click();
    await page.getByTestId('arrangement-start').click();
    await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
    expect(await master(page), 'nothing plays yet').toBeLessThan(-90);
    const loudest = page.evaluate(async () => {
      const { masterMonitor } = (window as unknown as Studio).electronAPI;
      let peak = -120;
      for (const end = performance.now() + 12_000; performance.now() < end && peak < -40; await new Promise(resolve => setTimeout(resolve, 25))) {
        const { leftDb, rightDb } = await masterMonitor.getLevels();
        peak = Math.max(peak, leftDb, rightDb);
      }
      return peak;
    });
    await exerciseArrangementPlayback(page, projectId, ids[0]);
    expect(await loudest, 'the master output hears it').toBeGreaterThan(-40);
    await expect.poll(() => master(page), 'Stop is silence').toBeLessThan(-90);
  });
});
