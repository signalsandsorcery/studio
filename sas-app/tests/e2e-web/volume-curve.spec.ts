/** A track's volume curve, as a fade between two tracks writes it: heard on the track's meter, undone and saved. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

const BASS = '@signalsandsorcery/bass-generator';
type Lab = {
  electronAPI: {
    pluginHost: { invoke: (pluginId: string, method: string, args?: unknown[]) => Promise<unknown> };
    undo: { undo: () => Promise<unknown>; redo: () => Promise<unknown> };
  };
  __SAS_BROWSER_AUDIO__: {
    play: () => Promise<{ success: boolean }>; setMuted: (muted: boolean) => unknown;
    getState: () => { positionBeats: number; bpm: number };
  };
};
const call = (page: Page, method: string, ...args: unknown[]): Promise<unknown> =>
  page.evaluate(([p, m, a]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(p, m, a), [BASS, method, args] as const);

/** The track's meter in the first bar of each four, and in the third, in dB, over one loop of 16 beats. */
const bars = (page: Page, id: string): Promise<{ first: number; third: number }> => page.evaluate(async ([plugin, track]) => {
  const lab = window as unknown as Lab;
  const seen: { first: number[]; third: number[] } = { first: [], third: [] };
  const from = lab.__SAS_BROWSER_AUDIO__.getState().positionBeats;
  for (let now = from; now < from + 17 && now >= from; now = lab.__SAS_BROWSER_AUDIO__.getState().positionBeats) {
    const levels = (await lab.electronAPI.pluginHost.invoke(plugin, 'getTrackLevels', [])) as Array<{ trackId: string; peakDb: number }>;
    const level = levels.find((one) => one.trackId === track)?.peakDb ?? -120;
    const at = now % 16;
    if (at >= 1 && at < 3.5) seen.first.push(level);
    if (at >= 9 && at < 11.5) seen.third.push(level);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return { first: Math.max(...seen.first), third: Math.max(...seen.third) };
}, [BASS, id] as const);

test('volume curve: a fade is heard in every loop, one bad point changes nothing, it undoes and is saved @web', async ({ page }) => {
  test.setTimeout(150000);
  await bootstrapWorkstation(page);
  const { id, seconds } = await page.evaluate(async (plugin) => {
    const lab = window as unknown as Lab;
    const { invoke } = lab.electronAPI.pluginHost;
    const track = (await invoke(plugin, 'createTrack', [{ name: 'Low', role: 'bass' }])) as { id: string };
    await invoke(plugin, 'writeMidiClip', [track.id, { notes: Array.from({ length: 16 }, (_, i) => ({ pitch: 40, velocity: 110, startBeat: i, durationBeats: 1 })) }]);
    lab.__SAS_BROWSER_AUDIO__.setMuted(false);
    if (!(await lab.__SAS_BROWSER_AUDIO__.play()).success) throw new Error('Play refused');
    return { id: track.id, seconds: (16 * 60) / lab.__SAS_BROWSER_AUDIO__.getState().bpm };
  }, BASS);
  const plain = await bars(page, id);
  expect(Math.abs(plain.first - plain.third)).toBeLessThan(2.5);

  // Full for two bars, then 24 dB down.
  const points = [{ time: 0, db: 0 }, { time: seconds * 0.48, db: 0 }, { time: seconds * 0.5, db: -24 }, { time: seconds, db: -24 }];
  await call(page, 'setTrackVolumeAutomation', id, points);
  const faded = await bars(page, id);
  expect(faded.first - faded.third).toBeGreaterThan(18);
  expect(JSON.stringify(await call(page, 'setTrackVolumeAutomation', id, [...points, { time: 1 }]))).toContain('VALIDATION_ERROR');

  const step = (way: 'undo' | 'redo'): Promise<unknown> => page.evaluate((w) => (window as unknown as Lab).electronAPI.undo[w](), way);
  await step('undo');
  const undone = await bars(page, id);
  expect(Math.abs(undone.first - undone.third)).toBeLessThan(2.5);
  await step('redo');

  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  await page.evaluate(async () => {
    const audio = (window as unknown as Lab).__SAS_BROWSER_AUDIO__;
    audio.setMuted(false);
    await audio.play();
  });
  const again = await bars(page, id);
  expect(again.first - again.third).toBeGreaterThan(18);
  await call(page, 'setTrackVolumeAutomation', id, []);
  const cleared = await bars(page, id);
  expect(Math.abs(cleared.first - cleared.third)).toBeLessThan(2.5);
});
