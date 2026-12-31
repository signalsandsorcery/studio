/** What Studio on the Web is, next to Desktop (WEB_VS_ELECTRON.md): its panels and no others, and a Glyph on each scene's card that shows its tracks. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio, studioStarted } from './helpers/studio-harness';

const SYNTH = '@signalsandsorcery/synth-generator';
const DRUMS = '@signalsandsorcery/drum-generator';
/** The Contract panel's name on the page is `chords`. */
const SHOWN = ['scenes', 'chords', 'drums', 'synths'];
type Lab = { electronAPI: {
  pluginManager: { list(): Promise<Array<{ id: string; displayName: string; enabled: boolean }>>; setEnabled(id: string, on: boolean): Promise<{ success: boolean }> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string): Promise<unknown> };
  projectBinding: { getCurrentProject(): Promise<{ project: { activeSceneId: string } }>; createScene(name: string): Promise<{ sceneId: string }> };
} };

const panels = (page: Page): Promise<string[]> => page.locator('[data-testid^="accordion-section-"]').evaluateAll((all) =>
  all.map((panel) => panel.getAttribute('data-testid')!.replace('accordion-section-', '')));

test('web-profile: the page has Scenes, Contract, Drums and Synths, and only Animate and the Recorder to turn on @web', async ({ page, webLabUrl }) => {
  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  await expect.poll(() => panels(page), { timeout: 20_000 }).toEqual(SHOWN);
  const listed = await page.evaluate(() => (window as unknown as Lab).electronAPI.pluginManager.list());
  expect(listed.map(({ id, enabled }) => [id, enabled])).toEqual([
    [DRUMS, true], [SYNTH, true], ['@signalsandsorcery/animate', false], ['@signalsandsorcery/recorder', false],
  ]);
  // A panel that only Desktop has cannot be turned on by a call either.
  const turned = await page.evaluate(() => (window as unknown as Lab).electronAPI.pluginManager.setEnabled('@signalsandsorcery/bass-generator', true));
  expect(turned.success).toBe(false);
  await page.reload();
  await studioStarted(page);
  await expect.poll(() => panels(page), { timeout: 20_000 }).toEqual(SHOWN);
});

test("web-profile: the Glyph on a scene's card has one layer for each of its tracks, and is the same after a reload @web", async ({ page, webLabUrl }) => {
  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  const { first, second } = await page.evaluate(async () => {
    const { projectBinding } = (window as unknown as Lab).electronAPI;
    return { first: (await projectBinding.getCurrentProject()).project.activeSceneId, second: (await projectBinding.createScene('Drop')).sceneId };
  });
  const add = (panel: string, name: string, pitch: number): Promise<void> => page.evaluate(async ([panel, name, pitch, scene]) => {
    const { pluginHost } = (window as unknown as Lab).electronAPI;
    const { id } = await pluginHost.invoke(panel, 'createTrack', [{ name }], scene) as { id: string };
    await pluginHost.invoke(panel, 'writeMidiClip', [id, { notes: [0, 4, 8, 12].map((startBeat) => ({ pitch, velocity: 100, startBeat, durationBeats: 1 })) }], scene);
  }, [panel, name, pitch, first] as const);
  const card = (scene: string) => page.locator(`[data-glyph-kind="scene"][data-testid$="-glyph-badge-${scene}"]`);
  const empty = await card(second).getAttribute('data-glyph-digest');

  await expect(card(first)).toHaveAttribute('title', /• 0 layers$/);
  await add(DRUMS, 'Beat', 36);
  await expect(card(first)).toHaveAttribute('title', /• 1 layer$/);
  await add(SYNTH, 'Low', 40);
  await expect(card(first)).toHaveAttribute('title', /• 2 layers$/);
  await expect(card(first).locator('img')).toHaveAttribute('src', /^(data:image|blob:)/);
  // The other scene has none of them.
  await expect(card(second)).toHaveAttribute('data-glyph-digest', empty!);

  const made = await card(first).getAttribute('data-glyph-digest');
  await page.reload();
  await studioStarted(page);
  await expect(card(first)).toHaveAttribute('data-glyph-digest', made!);
});
