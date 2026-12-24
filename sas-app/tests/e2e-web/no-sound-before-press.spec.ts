/** A browser refuses sound to a page that nobody has pressed, and says so in its log: Studio asks for none until then. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openNewProject } from './helpers/page-host';
import { startArrangement } from './helpers/studio-harness';

type Lab = { made: number; electronAPI: {
  pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], scene?: string): Promise<T> };
  projectBinding: { getCurrentProject(): Promise<{ project: { activeSceneId: string } }> };
} };
const SYNTH = '@signalsandsorcery/synth-generator';

test('no-sound-before-press: a loaded project, with a song in the Arranger, makes no sound context until Play is pressed @web', async ({ page }) => {
  await page.addInitScript(() => {
    const lab = window as unknown as Lab;
    lab.made = 0;
    const Audio = window.AudioContext;
    window.AudioContext = class extends Audio { constructor(options?: AudioContextOptions) { super(options); lab.made += 1; } };
  });
  await openNewProject(page, 'Quiet');
  await page.evaluate(async (synth) => {
    const { pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    const scene = (await projectBinding.getCurrentProject()).project.activeSceneId;
    const { id } = await pluginHost.invoke<{ id: string }>(synth, 'createTrack', [{ name: 'S', role: 'lead' }], scene);
    await pluginHost.invoke(synth, 'writeMidiClip', [id, { notes: [{ pitch: 60, velocity: 80, startBeat: 0, durationBeats: 8 }] }], scene);
  }, SYNTH);
  await startArrangement(page); // its lanes are drawn at the loudspeaker's rate, also after the reload
  await expect.poll(() => page.evaluate(() => (window as unknown as Lab).made)).toBe(1);
  await page.reload();
  await expect(page.getByTestId('deck-play-button')).toBeVisible();
  await page.waitForTimeout(3000); // what the page asks for by itself after it is there
  expect(await page.evaluate(() => (window as unknown as Lab).made)).toBe(0);
  await page.getByTestId('deck-play-button').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as Lab).made)).toBe(1);
});
