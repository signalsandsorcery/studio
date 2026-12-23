/**
 * Alternatives, by their sound: one track is 12 dB louder than the other, so the panel's bus meter says which of them
 * plays. Without the rotation the loud one is always heard.
 */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';
import { openPanel } from '../flows/studio-page';

const SYNTH = '@signalsandsorcery/synth-generator';

type Lab = {
  electronAPI: {
    pluginHost: { invoke: (pluginId: string, method: string, args?: unknown[], sceneId?: string | null) => Promise<unknown> };
    scene: { setBars: (sceneId: string, bars: number) => Promise<{ success: boolean }> };
    undo: { undo: () => Promise<{ success?: boolean; label?: string }> };
  };
  __SAS_BROWSER_AUDIO__: { play: () => Promise<{ success: boolean }>; setMuted: (muted: boolean) => unknown };
};

const call = (page: Page, method: string, ...args: unknown[]): Promise<unknown> =>
  page.evaluate(([p, m, a]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(p, m, a), [SYNTH, method, args] as const);

/** What the bus reads for `ms`: each stretch of loud, soft or silent that lasts, in order. */
const heard = (page: Page, sceneId: string, ms: number, limitDb: number): Promise<string[]> => page.evaluate(async ([p, scene, time, limit]) => {
  const { invoke } = (window as unknown as Lab).electronAPI.pluginHost;
  const runs: { level: string; from: number; to: number }[] = [];
  const start = performance.now();
  while (performance.now() - start < time) {
    const { leftDb } = (await invoke(p, 'getPanelBusLevels', [scene])) as { leftDb: number };
    const level = leftDb > limit ? 'loud' : leftDb > -60 ? 'soft' : 'silent';
    const now = performance.now();
    const last = runs[runs.length - 1];
    if (last?.level === level) last.to = now;
    else runs.push({ level, from: now, to: now });
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  return runs.filter((run) => run.to - run.from > 400).map((run) => run.level).filter((level, i, all) => level !== all[i - 1]);
}, [SYNTH, sceneId, ms, limitDb] as const);

test('alternatives: one plays per loop, a pin holds it, and Undo brings both back @web', async ({ page }) => {
  test.setTimeout(90_000);
  await bootstrapWorkstation(page);
  const { sceneId, ids } = await page.evaluate(async (synth) => {
    const lab = window as unknown as Lab;
    const { invoke } = lab.electronAPI.pluginHost;
    const made: { id: string; sceneId: string }[] = [];
    for (const volume of [0.75, 0.42]) {
      const track = (await invoke(synth, 'createTrack', [{ name: volume > 0.5 ? 'Loud' : 'Soft' }])) as { id: string; sceneId: string };
      const notes = Array.from({ length: 16 }, (_, i) => ({ pitch: 64, velocity: 100, startBeat: i / 4, durationBeats: 0.25 }));
      await invoke(synth, 'writeMidiClip', [track.id, { notes }], track.sceneId);
      await invoke(synth, 'setTrackVolume', [track.id, volume]);
      made.push(track);
    }
    await lab.electronAPI.scene.setBars(made[0].sceneId, 1);
    lab.__SAS_BROWSER_AUDIO__.setMuted(false);
    if (!(await lab.__SAS_BROWSER_AUDIO__.play()).success) throw new Error('Play refused');
    return { sceneId: made[0].sceneId, ids: made.map((t) => t.id) };
  }, SYNTH);
  // Both sound: the bus is at the loud one's level. Seven dB below it is above the soft one alone.
  const both = await page.evaluate(async ([p, scene]) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    let peak = -120;
    for (let i = 0; i < 30; i += 1) {
      const { leftDb } = (await (window as unknown as Lab).electronAPI.pluginHost.invoke(p, 'getPanelBusLevels', [scene])) as { leftDb: number };
      peak = Math.max(peak, leftDb);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    return peak;
  }, [SYNTH, sceneId] as const);
  expect(both).toBeGreaterThan(-50);
  const limit = both - 7;
  expect(await heard(page, sceneId, 4500, limit)).toEqual(['loud']);

  await call(page, 'groupTrackAlternatives', ids);
  const rows = (await call(page, 'getSceneTracks')) as { altGroupId?: string | null }[];
  const groupId = rows[0].altGroupId;
  expect(groupId).toBeTruthy();
  const turns = await heard(page, sceneId, 11_000, limit);
  expect(turns.length).toBeGreaterThanOrEqual(4);
  expect(new Set(turns)).toEqual(new Set(['loud', 'soft']));

  await call(page, 'setAltGroupPinned', groupId, true);
  expect(new Set(await heard(page, sceneId, 6000, limit)).size).toBe(1);
  await call(page, 'setAltGroupPinned', groupId, false);
  expect(new Set(await heard(page, sceneId, 6000, limit)).size).toBe(2);

  // Loop markers: the turns follow the marked bars. In a scene of four bars marked to its first, both are heard within
  // two bars of each other; without that, one would hold for eight seconds.
  await page.evaluate(async (scene) => {
    const { scene: scenes } = (window as unknown as { electronAPI: { scene: {
      setBars(id: string, bars: number): Promise<unknown>;
      setLoopRange(id: string, range: { startBar: number; endBar: number } | null): Promise<unknown>;
    } } }).electronAPI;
    await scenes.setBars(scene, 4);
    await scenes.setLoopRange(scene, { startBar: 0, endBar: 1 });
  }, sceneId);
  expect(new Set(await heard(page, sceneId, 6000, limit)).size, 'turns between the markers').toBe(2);
  await page.evaluate(async (scene) => {
    const { scene: scenes } = (window as unknown as { electronAPI: { scene: {
      setBars(id: string, bars: number): Promise<unknown>; setLoopRange(id: string, range: null): Promise<unknown>;
    } } }).electronAPI;
    await scenes.setLoopRange(scene, null);
    await scenes.setBars(scene, 1);
  }, sceneId);

  // Undo the two length changes, then the grouping.
  for (let i = 0; i < 3; i += 1) {
    expect(await page.evaluate(() => (window as unknown as Lab).electronAPI.undo.undo())).toMatchObject({ success: true });
  }
  await page.waitForTimeout(300);
  expect(await heard(page, sceneId, 4500, limit)).toEqual(['loud']);
});

test('alternatives: the dot follows the sound, and Mute on a waiting row mutes it @web', async ({ page }) => {
  test.setTimeout(90_000);
  await bootstrapWorkstation(page);
  const ids = await page.evaluate(async (synth) => {
    const lab = window as unknown as Lab;
    const { invoke } = lab.electronAPI.pluginHost;
    const made: { id: string; sceneId: string }[] = [];
    for (const pan of [-1, 1]) {
      const track = (await invoke(synth, 'createTrack', [{ name: pan < 0 ? 'Left' : 'Right' }])) as { id: string; sceneId: string };
      const notes = Array.from({ length: 16 }, (_, i) => ({ pitch: 64, velocity: 100, startBeat: i / 4, durationBeats: 0.25 }));
      await invoke(synth, 'writeMidiClip', [track.id, { notes }], track.sceneId);
      await invoke(synth, 'setTrackPan', [track.id, pan]);
      made.push(track);
    }
    await lab.electronAPI.scene.setBars(made[0].sceneId, 1);
    await invoke(synth, 'groupTrackAlternatives', [made.map((t) => t.id)]);
    lab.__SAS_BROWSER_AUDIO__.setMuted(false);
    if (!(await lab.__SAS_BROWSER_AUDIO__.play()).success) throw new Error('Play refused');
    return made.map((t) => t.id);
  }, SYNTH);
  await openPanel(page, 'synths');
  const dots = page.locator('[data-testid^="sdk-alt-active-"]');
  await expect(dots).toHaveCount(2);
  const mute = (id: string) => page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${id}"]`).getByTestId('sdk-mute-button');

  /** For six seconds: which side sounds, which row's dot is lit, and whether any Mute is. */
  const watch = () => page.evaluate(async (p) => {
    const { invoke } = (window as unknown as Lab).electronAPI.pluginHost;
    const { sceneId } = ((await invoke(p, 'getSceneTracks')) as { sceneId: string }[])[0];
    const out = { agree: 0, differ: 0, lit: [0, 0], mutes: 0 };
    const group = document.querySelector('[data-testid^="sdk-alt-group-"]')!;
    for (let i = 0; i < 150; i += 1) {
      const bus = (await invoke(p, 'getPanelBusLevels', [sceneId])) as { leftDb: number; rightDb: number };
      const sounds = [bus.leftDb > -40, bus.rightDb > -40];
      const lit = [...document.querySelectorAll('[data-testid^="sdk-alt-active-"]')].map((dot) => dot.getAttribute('title') === 'Playing this loop');
      lit.forEach((on, row) => { if (on) out.lit[row] += 1; });
      // Between two loops the last note still rings: only a clear side counts.
      if (sounds[0] !== sounds[1]) { if (sounds[0] === lit[0] && sounds[1] === lit[1]) out.agree += 1; else out.differ += 1; }
      out.mutes += group.querySelectorAll('[data-testid="sdk-mute-button"][title="Unmute track"]').length;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    return out;
  }, SYNTH);
  const turns = await watch();
  expect(turns.lit[0]).toBeGreaterThan(20);
  expect(turns.lit[1]).toBeGreaterThan(20);
  expect(turns.agree).toBeGreaterThan(turns.differ * 5);
  expect(turns.mutes, 'no Mute is lit by a turn').toBe(0);

  // Press Mute on the first row while it waits: it is the musician's mute now, and the other plays every loop.
  await expect(dots.nth(0)).toHaveAttribute('title', /waiting its turn/, { timeout: 5000 });
  await mute(ids[0]).click();
  await expect(mute(ids[0])).toHaveAttribute('title', 'Unmute track');
  await expect(dots.nth(0)).toHaveAttribute('title', 'Muted — takes no turn');
  await expect.poll(() => call(page, 'getTrackInfo', ids[0])).toMatchObject({ muted: true });
  await page.waitForTimeout(2500);
  const alone = await watch();
  expect(alone.lit[0]).toBe(0);
  expect(alone.lit[1]).toBe(150);
});
