/** The Animate panel, by hand: turned on in Settings, aimed at another panel's track, and heard on that track's own meter. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';
import { openPanel } from '../flows/studio-page';

const ANIMATE = '@signalsandsorcery/animate';
const SYNTH = '@signalsandsorcery/synth-generator';
const DRUMS = '@signalsandsorcery/drum-generator';
type State = { animations: Array<{ spec: { type: string; params: { amount: number } }; targets: Array<{ name: string; missing: boolean }>; onsetCount?: number }> };
type Lab = {
  electronAPI: {
    pluginHost: { invoke: (pluginId: string, method: string, args?: unknown[], sceneId?: string) => Promise<unknown> };
    undo: { undo: () => Promise<unknown> };
    projectBinding: { duplicateScene: (id: string) => Promise<{ sceneId?: string }> };
  };
  __SAS_BROWSER_AUDIO__: { play: () => Promise<{ success: boolean }>; setMuted: (muted: boolean) => unknown; getState: () => { positionBeats: number } };
};
const state = (page: Page, scene: string): Promise<State> => page.evaluate(([p, s]) =>
  (window as unknown as Lab).electronAPI.pluginHost.invoke(p, 'getAnimateState', [s]) as Promise<State>, [ANIMATE, scene] as const);

/** The bass's meter by beat, in dB: the loudest reading of each, because the engines show a note's attack at different points of it. */
const levels = (page: Page, sceneId: string, beats: number): Promise<number[]> => page.evaluate(async ([plugin, scene, length]) => {
  const lab = window as unknown as Lab;
  await new Promise((resolve) => setTimeout(resolve, 400));
  const seen: number[][] = Array.from({ length }, () => []);
  // Long enough for each beat to come round.
  for (const until = performance.now() + Math.max(4000, length * 1000); performance.now() < until;) {
    const at = lab.__SAS_BROWSER_AUDIO__.getState().positionBeats % length;
    const { leftDb } = (await lab.electronAPI.pluginHost.invoke(plugin, 'getPanelBusLevels', [scene])) as { leftDb: number };
    seen[Math.floor(at)].push(leftDb);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return seen.map((all) => Math.max(...all));
}, [SYNTH, sceneId, beats] as const);

test('animate panel: turned on in Settings, a duck and a fade made by hand are heard, copied, undone and kept @web', async ({ page }) => {
  test.setTimeout(150_000);
  page.setDefaultTimeout(15_000);
  await bootstrapWorkstation(page);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { section: 'Manage Plugins' } })));
  await page.locator('label').filter({ has: page.getByTestId(`plugin-toggle-${ANIMATE}`) }).click();
  await page.getByTestId('settings-done').click();

  const sceneId = await page.evaluate(async ([bass, drums]) => {
    const lab = window as unknown as Lab;
    const { invoke } = lab.electronAPI.pluginHost;
    const add = async (plugin: string, name: string, role: string, notes: unknown[]) => {
      const track = (await invoke(plugin, 'createTrack', [{ name, role, ...(role === 'kick' ? {} : { meta: { presetId: 'bass-acid-saw' } }) }])) as { id: string; sceneId: string };
      await invoke(plugin, 'writeMidiClip', [track.id, { notes }]);
      return track.sceneId;
    };
    const scene = await add(bass, 'Low', 'bass', Array.from({ length: 16 }, (_, i) => ({ pitch: 40, velocity: 110, startBeat: i, durationBeats: 1 })));
    await add(drums, 'Kick', 'kicks', Array.from({ length: 8 }, (_, i) => ({ pitch: 36, velocity: 100, startBeat: i * 2, durationBeats: 0.25 })));
    lab.__SAS_BROWSER_AUDIO__.setMuted(false);
    if (!(await lab.__SAS_BROWSER_AUDIO__.play()).success) throw new Error('Play refused');
    return scene;
  }, [SYNTH, DRUMS] as const);

  const section = page.getByTestId('accordion-section-animate');
  // A page that starts opens the project's Contract panel, in place of the one that was open.
  const open = async () => {
    await expect(page.getByTestId('accordion-section-chords').locator('[aria-expanded]').first()).toHaveAttribute('aria-expanded', 'true');
    await openPanel(page, 'animate');
    await expect(section.getByTestId('animate-panel')).toBeVisible();
  };
  await openPanel(page, 'animate');
  // The tracks are other panels': the picker reads them as the panel opens.
  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  await open();
  const play = () => page.evaluate(async () => {
    const audio = (window as unknown as Lab).__SAS_BROWSER_AUDIO__;
    audio.setMuted(false);
    if (!(await audio.play()).success) throw new Error('Play refused');
  });
  await play();
  const add = async (name: RegExp) => {
    await section.getByRole('button', { name: '+ Add animation' }).click();
    await section.getByTestId('animate-add-menu').getByRole('button', { name }).click();
  };
  const [plainOn, plainOff] = await levels(page, sceneId, 2);
  expect(Math.abs(plainOn - plainOff)).toBeLessThan(2.5);

  await add(/^Duck/);
  const duck = section.getByTestId('animation-card-duck');
  await duck.getByTestId('picker-listen').getByRole('button', { name: 'Kick' }).click();
  await duck.getByTestId('picker-targets').getByRole('button', { name: 'Low' }).click();
  await duck.getByRole('button', { name: /hard/i }).click();
  await duck.getByLabel('amount').focus();
  await duck.getByLabel('amount').press('End');
  await expect.poll(async () => (await state(page, sceneId)).animations[0]).toMatchObject({ spec: { type: 'duck', params: { amount: 1, presetId: 'hard' } }, targets: [{ name: 'Low' }], onsetCount: 8 });
  const [on, off] = await levels(page, sceneId, 2);
  expect(off - on).toBeGreaterThan(4);

  // A frozen track is its instrument alone: the duck plays over it once, not twice and not never.
  const freeze = (method: string) => page.evaluate(async ([plugin, scene, m]) => {
    const { invoke } = (window as unknown as Lab).electronAPI.pluginHost;
    const [track] = (await invoke(plugin, 'getPluginTracks', [])) as { id: string }[];
    return invoke(plugin, m, [track.id], scene);
  }, [SYNTH, sceneId, method] as const);
  expect(await freeze('freezeTrack')).toMatchObject({ frozen: true });
  await play();
  const [frozenOn, frozenOff] = await levels(page, sceneId, 2);
  expect(Math.abs(frozenOff - frozenOn - (off - on)), 'the duck over the frozen track').toBeLessThan(2.5);
  expect(await freeze('getTrackFreezeState')).toMatchObject({ frozen: true });
  await freeze('unfreezeTrack');
  await play();

  // A fade works on the same track beside the duck.
  await add(/^Fade Out/i);
  const fade = section.locator('[data-testid="animation-card-fade-out"]');
  await fade.getByTestId('picker-targets').getByRole('button', { name: 'Low' }).click();
  await expect.poll(async () => (await state(page, sceneId)).animations.length).toBe(2);
  const bars = await levels(page, sceneId, 16);
  expect(bars[1] - bars[15]).toBeGreaterThan(10);

  // A copy of the scene animates its own tracks.
  const copy = await page.evaluate(async (id) => (await (window as unknown as Lab).electronAPI.projectBinding.duplicateScene(id)).sceneId ?? '', sceneId);
  expect((await state(page, copy)).animations.map((a) => a.targets[0])).toMatchObject([{ name: 'Low', missing: false }, { name: 'Low', missing: false }]);

  await fade.getByRole('button', { name: /^remove/ }).click();
  await expect.poll(async () => (await state(page, sceneId)).animations.length).toBe(1);
  await page.evaluate(() => (window as unknown as Lab).electronAPI.undo.undo());
  await expect(section.locator('[data-testid^="animation-card-"]')).toHaveCount(2);
  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  await open();
  await expect(section.locator('[data-testid^="animation-card-"]')).toHaveCount(2);
  await duck.getByRole('button', { name: /^remove/ }).click();
  await section.getByTestId('animation-card-fade-out').getByRole('button', { name: /^remove/ }).click();
  await expect.poll(async () => (await state(page, sceneId)).animations.length).toBe(0);
  await play();
  const [lastOn, lastOff] = await levels(page, sceneId, 2);
  expect(Math.abs(lastOn - lastOff)).toBeLessThan(2.5);
});

test('animate panel: two edits made in one moment are both kept @web', async ({ page }) => {
  await bootstrapWorkstation(page);
  const counts = await page.evaluate(async ([bass, animate]) => {
    const { invoke } = (window as unknown as Lab).electronAPI.pluginHost;
    const { id, sceneId } = (await invoke(bass, 'createTrack', [{ name: 'Low', meta: { presetId: 'bass-acid-saw' } }])) as { id: string; sceneId: string };
    const count = async () => ((await invoke(animate, 'getAnimateState', [sceneId])) as { animations: unknown[] }).animations.length;
    const set = (name: string, type: string, params: object) => invoke(animate, 'setAnimation', [sceneId, { id: name, type, enabled: true, targets: [id], params }]);
    await Promise.all([set('a', 'pumper', { amount: 0.5 }), set('b', 'fade-out', { amount: 1, lengthBars: 1 })]);
    const added = await count();
    await Promise.all(['a', 'b'].map((name) => invoke(animate, 'removeAnimation', [sceneId, name])));
    return { added, left: await count() };
  }, [SYNTH, ANIMATE] as const);
  expect(counts).toEqual({ added: 2, left: 0 });
});
