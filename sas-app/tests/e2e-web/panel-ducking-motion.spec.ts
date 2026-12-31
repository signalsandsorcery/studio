/** Ducking and Motion on a panel's bus: turned on from the page, heard on the panel's own meter, undone and saved. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';
import { still } from './helpers/studio-harness';

const SYNTH = '@signalsandsorcery/synth-generator';
const DRUMS = '@signalsandsorcery/drum-generator';
type Lab = {
  electronAPI: {
    pluginHost: { invoke: (pluginId: string, method: string, args?: unknown[]) => Promise<unknown> };
    undo: { undo: () => Promise<unknown>; redo: () => Promise<unknown> };
  };
  __SAS_BROWSER_AUDIO__: {
    play: () => Promise<{ success: boolean }>; setMuted: (muted: boolean) => unknown;
    getState: () => { positionBeats: number };
  };
};
const call = (page: Page, method: string, ...args: unknown[]): Promise<unknown> =>
  page.evaluate(([p, m, a]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(p, m, a), [SYNTH, method, args] as const);
const step = (page: Page, way: 'undo' | 'redo'): Promise<unknown> =>
  page.evaluate((w) => (window as unknown as Lab).electronAPI.undo[w](), way);

/** The same low note on every beat in Bass and a kick on every second beat in Drums, playing. */
async function playing(page: Page): Promise<{ sceneId: string; kicks: string }> {
  await bootstrapWorkstation(page);
  return page.evaluate(async ([bass, drums]) => {
    const lab = window as unknown as Lab;
    const { invoke } = lab.electronAPI.pluginHost;
    const add = async (plugin: string, name: string, role: string, notes: unknown[]): Promise<{ id: string; sceneId: string }> => {
      const track = (await invoke(plugin, 'createTrack', [{ name, role, ...(role === 'kick' ? {} : { meta: { presetId: 'bass-funky-pluck' } }) }])) as { id: string; sceneId: string };
      await invoke(plugin, 'writeMidiClip', [track.id, { notes }]);
      return track;
    };
    const { sceneId } = await add(bass, 'Low', 'bass', 
      Array.from({ length: 16 }, (_, i) => ({ pitch: 40, velocity: 110, startBeat: i, durationBeats: 1 })));
    const { id } = await add(drums, 'Kick', 'kicks',
      Array.from({ length: 8 }, (_, i) => ({ pitch: 36, velocity: 100, startBeat: i * 2, durationBeats: 0.25 })));
    lab.__SAS_BROWSER_AUDIO__.setMuted(false);
    if (!(await lab.__SAS_BROWSER_AUDIO__.play()).success) throw new Error('Play refused');
    return { sceneId, kicks: id };
  }, [SYNTH, DRUMS] as const);
}

/** The panel's meter just after beats 0, 2, 4... (`on`) and just after the beats between (`off`), over two bars, in dB. */
const beats = (page: Page, sceneId: string): Promise<{ on: number; off: number }> => page.evaluate(async ([plugin, scene]) => {
  const lab = window as unknown as Lab;
  // A note begun before an edit sounds for up to a beat after it.
  await new Promise((resolve) => setTimeout(resolve, 800));
  const seen: { on: number[]; off: number[] } = { on: [], off: [] };
  // Two whole bars, also when the loop starts again in between.
  let last = lab.__SAS_BROWSER_AUDIO__.getState().positionBeats;
  for (let heard = 0; heard < 8;) {
    const now = lab.__SAS_BROWSER_AUDIO__.getState().positionBeats;
    heard += now >= last ? now - last : now;
    last = now;
    const { leftDb } = (await lab.electronAPI.pluginHost.invoke(plugin, 'getPanelBusLevels', [scene])) as { leftDb: number };
    // The page's own voices count in quarter beats, up to 0.1 s ahead, and the meter holds the last 85 ms: half a beat in,
    // a reading has only this beat's sound.
    const at = now % 2;
    if (at >= 0.5 && at < 0.75) seen.on.push(leftDb);
    if (at >= 1.5 && at < 1.75) seen.off.push(leftDb);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  const middle = (all: number[]): number => all.sort((a, b) => a - b)[Math.floor(all.length / 2)];
  return { on: middle(seen.on), off: middle(seen.off) };
}, [SYNTH, sceneId] as const);
const depth = async (page: Page, sceneId: string): Promise<number> => {
  const { on, off } = await beats(page, sceneId);
  return off - on;
};

test('panel ducking: Duck turned up on the page dips the bass on every kick, follows an edited kick, undoes and is saved @web', async ({ page }) => {
  test.setTimeout(120000);
  const { sceneId, kicks } = await playing(page);
  expect(await call(page, 'getPanelBusSidechain', sceneId)).toMatchObject({ engaged: false, amount: 0, kickTrackCount: 1, kickOnsetCount: 8 });
  expect(Math.abs(await depth(page, sceneId))).toBeLessThan(2.5);

  const header = page.locator('[data-testid^="accordion-header-"]', { hasText: 'Synths' });
  if ((await header.getAttribute('aria-expanded')) !== 'true') await header.click();
  const strip = page.locator('[data-testid^="accordion-section-"]', { has: header }).getByTestId('panel-master-strip');
  const amount = strip.getByTestId('bus-sidechain-amount');
  await still(amount);
  await amount.focus();
  await amount.press('End');
  await expect.poll(async () => ((await call(page, 'getPanelBusSidechain', sceneId)) as { amount: number }).amount).toBe(1);
  await call(page, 'setPanelBusSidechain', sceneId, 1, 'hard', 'kicks', 'bar');
  expect(await depth(page, sceneId)).toBeGreaterThan(4);

  // The kicks move to the beats between: the dip goes with them, though nobody touches Duck.
  await page.evaluate(([plugin, id]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(plugin, 'writeMidiClip',
    [id, { notes: Array.from({ length: 8 }, (_, i) => ({ pitch: 36, velocity: 100, startBeat: i * 2 + 1, durationBeats: 0.25 })) }]), [DRUMS, kicks] as const);
  expect(await depth(page, sceneId)).toBeLessThan(-4);

  await call(page, 'setPanelBusSidechain', sceneId, 0, 'hard', 'kicks', 'bar');
  expect(Math.abs(await depth(page, sceneId))).toBeLessThan(2.5);
  await step(page, 'undo');
  expect(await call(page, 'getPanelBusSidechain', sceneId)).toMatchObject({ engaged: true, amount: 1, presetId: 'hard', length: 'bar' });
  expect(await depth(page, sceneId)).toBeLessThan(-4);

  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  expect(await call(page, 'getPanelBusSidechain', sceneId)).toMatchObject({ amount: 1, presetId: 'hard', length: 'bar', kickOnsetCount: 8 });
  await call(page, 'disengagePanelBus', sceneId);
  expect(await call(page, 'getPanelBusSidechain', sceneId)).toMatchObject({ engaged: false, amount: 0 });
});

test('panel Motion: a two-beat gate is heard, changes only what it is given, undoes and is saved @web', async ({ page }) => {
  const { sceneId } = await playing(page);
  const gate = { amount: 0.8, target: 'amp', shape: 'square', rateQn: 2 };
  await call(page, 'setPanelBusMotion', sceneId, gate);
  // Open in the first half of each two beats, 14 dB down in the second.
  expect(await depth(page, sceneId)).toBeLessThan(-8);
  await call(page, 'setPanelBusMotion', sceneId, { phase01: 0.5 });
  expect(await call(page, 'getPanelBusMotion', sceneId)).toMatchObject({ engaged: true, ...gate, phase01: 0.5, filter: 'lp' });
  expect(await depth(page, sceneId)).toBeGreaterThan(8);
  await step(page, 'undo');
  expect(await call(page, 'getPanelBusMotion', sceneId)).toMatchObject({ ...gate, phase01: 0 });
  expect(await depth(page, sceneId)).toBeLessThan(-8);
  const refused = await page.evaluate(([plugin, scene]) => (window as unknown as Lab).electronAPI.pluginHost
    .invoke(plugin, 'setPanelBusMotion', [scene, { shape: 'star', amount: 0 }]), [SYNTH, sceneId] as const);
  expect(JSON.stringify(refused)).toContain('VALIDATION_ERROR');
  expect(await call(page, 'getPanelBusMotion', sceneId)).toMatchObject(gate);
  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  expect(await call(page, 'getPanelBusMotion', sceneId)).toMatchObject(gate);
});
