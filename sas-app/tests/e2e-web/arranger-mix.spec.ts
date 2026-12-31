/**
 * The Arranger plays each layer through its own scene's mix, as Desktop does: the track's effects and volume curve, its panel's effects,
 * ducking, Motion and level, and the scene's level. A panel muted in Compose stays heard: the Arranger's rows have their own Mute.
 */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

const BASS = '@signalsandsorcery/bass-generator';
type Reply = { ok: boolean; error?: string };
type Lab = {
  electronAPI: {
    projectBinding: { getCurrentProject(): Promise<{ project: { id: string } }> };
    pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<unknown> };
    scene: { setLevel(scene: string, db: number): Promise<{ success: boolean }> };
    arrangement: {
      enterMode(id: string): Promise<Reply>;
      play(): Promise<Reply>;
      stop(rewind?: boolean): Promise<unknown>;
      setLevelStreaming(on: boolean): Promise<unknown>;
      on(channel: 'engine:arrangementLevels', cb: (event: { master: { leftDb: number } }) => void): () => void;
    };
  };
};

const call = (page: Page, method: string, ...args: unknown[]): Promise<unknown> =>
  page.evaluate(([plugin, m, a]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(plugin, m, a), [BASS, method, args] as const);

/** The mean power at the Arranger's output over its first three seconds, in dB. */
const heard = (page: Page): Promise<number> => page.evaluate(async () => {
  const { arrangement } = (window as unknown as Lab).electronAPI;
  let sum = 0;
  let count = 0;
  const off = arrangement.on('engine:arrangementLevels', ({ master }) => { sum += 10 ** (master.leftDb / 10); count += 1; });
  await arrangement.setLevelStreaming(true);
  try {
    const play = await arrangement.play();
    if (!play.ok) throw new Error(play.error);
    await new Promise((resolve) => setTimeout(resolve, 3000));
  } finally {
    off();
    await arrangement.stop(true);
    await arrangement.setLevelStreaming(false);
  }
  return 10 * Math.log10(sum / count);
});

test("the Arranger plays the track's effects, the panel's effects and level, and the scene's level @web", async ({ page }) => {
  test.setTimeout(120_000);
  await bootstrapWorkstation(page);
  const { id, sceneId } = (await call(page, 'createTrack', { name: 'Low', meta: { presetId: 'bass-funky-pluck' } })) as { id: string; sceneId: string };
  const notes = Array.from({ length: 16 }, (_, i) => ({ pitch: 33, velocity: 110, startBeat: i, durationBeats: 0.9 }));
  await call(page, 'writeMidiClip', id, { notes });
  await page.evaluate(async () => {
    const { arrangement, projectBinding } = (window as unknown as Lab).electronAPI;
    const view = await arrangement.enterMode((await projectBinding.getCurrentProject()).project.id);
    if (!view.ok) throw new Error(view.error);
  });
  const plain = await heard(page);
  expect(plain).toBeGreaterThan(-40);
  const near = async (db: number, what: string): Promise<void> => {
    expect(Math.abs((await heard(page)) - (plain + db)), what).toBeLessThan(1.5);
  };
  await near(0, 'two plays are alike');

  await call(page, 'setPanelBusVolume', sceneId, -9);
  await near(-9, "the panel's level");
  await page.evaluate((scene) => (window as unknown as Lab).electronAPI.scene.setLevel(scene, -6), sceneId);
  await near(-15, "the scene's level on top of it");
  await call(page, 'setPanelBusMute', sceneId, true);
  await near(-15, "Compose's Mute is not the Arranger's");
  await call(page, 'setPanelBusMute', sceneId, false);
  await call(page, 'setPanelBusVolume', sceneId, 0);
  await page.evaluate((scene) => (window as unknown as Lab).electronAPI.scene.setLevel(scene, 0), sceneId);

  await call(page, 'setPanelBusSidechain', sceneId, 1, 'hard', 'eighths');
  expect(await heard(page), "the panel's ducking").toBeLessThan(plain - 3);
  await call(page, 'setPanelBusSidechain', sceneId, 0, 'hard', 'eighths');
  // Closed for the first two bars of each cycle and open for the next two: at first nothing is heard.
  await call(page, 'setPanelBusMotion', sceneId, { amount: 1, target: 'amp', shape: 'square', rateQn: 16, phase01: 0.5 });
  expect(await heard(page), "the panel's Motion").toBeLessThan(plain - 20);
  await call(page, 'setPanelBusMotion', sceneId, { amount: 0 });
  await near(0, 'without ducking or Motion');

  await call(page, 'setTrackVolumeAutomation', id, [{ time: 0, db: -12 }]);
  await near(-12, "the track's volume curve");
  // In Compose a curve stands in for the fader. In a song Desktop plays the fader on top of it, and so does Web: a change
  // would alter songs already made.
  await call(page, 'setTrackVolume', id, 0.5625);
  await near(-18, 'the fader at -6 dB on top of the curve');
  await call(page, 'setTrackVolume', id, 0.75);
  await call(page, 'setTrackVolumeAutomation', id, []);
  await near(0, 'without the curve');

  const animate = (method: string, ...args: unknown[]): Promise<unknown> => page.evaluate(([m, a]) =>
    (window as unknown as Lab).electronAPI.pluginHost.invoke('@signalsandsorcery/animate', m, a), [method, args] as const);
  await animate('setAnimation', sceneId, {
    id: 'pump', type: 'duck', enabled: true, targets: [id], listen: { sources: [], derive: 'ghost-eighths' }, params: { amount: 1 },
  });
  expect(await heard(page), "Animate's duck on the track").toBeLessThan(plain - 3);
  await animate('removeAnimation', sceneId, 'pump');
  await near(0, 'without the animation');

  // Play is pressed at once after each change: it waits until the song has the change.
  // The bass is almost all low, so one closed band is heard whichever chain holds it.
  const closeLow = async (): Promise<void> => {
    const low = page.getByTestId('web-fx-editor').getByRole('slider', { name: 'Low' });
    await expect(low).toHaveValue('0');
    await low.focus();
    await low.press('Home');
    await expect(low).toHaveValue('-24');
  };
  await call(page, 'loadPanelBusFx', sceneId, 'web-eq-3band');
  await near(0, 'a flat EQ');
  await call(page, 'showPanelBusFxEditor', sceneId, 0);
  await closeLow();
  expect(await heard(page), "the panel's EQ").toBeLessThan(plain - 3);
  await call(page, 'removePanelBusFx', sceneId, 0);
  await expect(page.getByTestId('web-fx-editor')).toBeHidden();
  await near(0, "without the panel's EQ");
  await call(page, 'loadTrackExternalFx', id, 'web-eq-3band');
  await call(page, 'showTrackExternalFxEditor', id, 0);
  await closeLow();
  expect(await heard(page), "the track's EQ").toBeLessThan(plain - 3);
});
