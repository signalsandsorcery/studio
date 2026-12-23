/** The deck's and the track controls' own calls, judged by the sound, the playhead and the project after a reload. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { sliderToDb } from '../../src/shared/utils/volume-conversion';
import { openNewProject } from './helpers/page-host';
import { apiReady, SYNTH } from '../flows/studio-page';

const BASS = '@signalsandsorcery/bass-generator';
type Reply = { success: boolean };
type Lab = {
  electronAPI: {
    deck: { play(): Promise<Reply>; mute(): Promise<Reply>; unmute(): Promise<Reply>; stopAll(): Promise<Reply>; setBPM(deck: string, bpm: number): Promise<Reply> };
    trackControl: { setVolume(id: string, v: number): Promise<Reply>; setPan(id: string, v: number): Promise<Reply>; setSolo(id: string, v: boolean): Promise<Reply> };
    pluginHost: { invoke(plugin: string, method: string, args?: unknown[], scene?: string | null): Promise<unknown> };
  };
  __SAS_BROWSER_AUDIO__: { getState(): { positionBeats: number; bpm: number; playing: boolean } };
};

const api = <T>(page: Page, run: (lab: Lab) => Promise<T>): Promise<T> =>
  page.evaluate(`(${run.toString()})(window)`) as Promise<T>;

/** The loudest each side of a panel's bus reads over a second, once the change before it has settled. */
const loudest = (page: Page, plugin: string): Promise<{ left: number; right: number }> => page.evaluate(async (p) => {
  const lab = window as unknown as Lab;
  await new Promise((resolve) => setTimeout(resolve, 500));
  const peak = { left: -120, right: -120 };
  for (let i = 0; i < 25; i += 1) {
    const now = (await lab.electronAPI.pluginHost.invoke(p, 'getPanelBusLevels', [])) as { leftDb: number; rightDb: number };
    peak.left = Math.max(peak.left, now.leftDb);
    peak.right = Math.max(peak.right, now.rightDb);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return peak;
}, plugin);

/** The loudest the master reads over a second. */
const master = (page: Page): Promise<number> => page.evaluate(async () => {
  const lab = window as unknown as { electronAPI: { masterMonitor: { getLevels(): Promise<{ peakLeft: number; peakRight: number }> } } };
  await new Promise((resolve) => setTimeout(resolve, 1500));
  let peak = 0;
  for (let i = 0; i < 25; i += 1) {
    const now = await lab.electronAPI.masterMonitor.getLevels();
    peak = Math.max(peak, now.peakLeft, now.peakRight);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return peak;
});

async function twoTones(page: Page): Promise<{ synth: string; bass: string }> {
  await openNewProject(page, 'Deck');
  return page.evaluate(async ([synth, bass]) => {
    const lab = window as unknown as Lab;
    const add = async (plugin: string, pitch: number): Promise<string> => {
      const track = (await lab.electronAPI.pluginHost.invoke(plugin, 'createTrack', [{ name: 'Tone' }])) as { id: string };
      const notes = Array.from({ length: 64 }, (_, i) => ({ pitch, velocity: 100, startBeat: i / 4, durationBeats: 0.25 }));
      await lab.electronAPI.pluginHost.invoke(plugin, 'writeMidiClip', [track.id, { notes }]);
      return track.id;
    };
    const ids = { synth: await add(synth, 64), bass: await add(bass, 40) };
    await lab.electronAPI.deck.unmute();
    if (!(await lab.electronAPI.deck.play()).success) throw new Error('Play refused');
    return ids;
  }, [SYNTH, BASS] as const);
}

test('deck: mute is silence, unmute brings the sound back, and Stop all stops the playhead @web', async ({ page }) => {
  await twoTones(page);
  expect(await master(page)).toBeGreaterThan(0.01);
  await api(page, (lab) => lab.electronAPI.deck.mute());
  expect(await master(page)).toBeLessThan(0.001);
  await api(page, (lab) => lab.electronAPI.deck.unmute());
  expect(await master(page)).toBeGreaterThan(0.01);
  await api(page, (lab) => lab.electronAPI.deck.stopAll());
  expect(await loudest(page, SYNTH)).toEqual({ left: -120, right: -120 });
  expect(await api(page, async (lab) => lab.__SAS_BROWSER_AUDIO__.getState())).toMatchObject({ playing: false, positionBeats: 0 });
});

test('deck: a new tempo moves the playhead at that tempo, and is saved @web', async ({ page }) => {
  await twoTones(page);
  await api(page, (lab) => lab.electronAPI.deck.setBPM('loop-a', 180));
  const pace = await page.evaluate(async () => {
    const lab = window as unknown as Lab;
    await new Promise((resolve) => setTimeout(resolve, 400));
    const at = () => ({ beat: lab.__SAS_BROWSER_AUDIO__.getState().positionBeats, time: performance.now() / 1000 });
    const from = at();
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const to = at();
    return ((to.beat - from.beat) / (to.time - from.time)) * 60;
  });
  expect(Math.abs(pace - 180), `beats per minute heard: ${pace}`).toBeLessThan(10);
  await page.reload();
  await apiReady(page);
  await expect.poll(() => api(page, async (lab) => lab.__SAS_BROWSER_AUDIO__.getState().bpm)).toBe(180);
});

test('track control: level, pan and solo set through the page API are heard, and saved @web', async ({ page }) => {
  const { synth, bass } = await twoTones(page);
  await page.evaluate((id) => (window as unknown as Lab).electronAPI.trackControl.setVolume(id, 0.75), synth);
  const unity = await loudest(page, SYNTH);
  await page.evaluate((id) => (window as unknown as Lab).electronAPI.trackControl.setVolume(id, 0.5), synth);
  expect(Math.abs((await loudest(page, SYNTH)).left - unity.left - sliderToDb(0.5))).toBeLessThan(1.5);
  await page.evaluate((id) => (window as unknown as Lab).electronAPI.trackControl.setPan(id, -1), synth);
  const left = await loudest(page, SYNTH);
  expect(left.left - left.right, 'hard left').toBeGreaterThan(40);
  await page.evaluate((id) => (window as unknown as Lab).electronAPI.trackControl.setSolo(id, true), bass);
  expect((await loudest(page, SYNTH)).left, 'the other track is silent under a solo').toBe(-120);
  expect((await loudest(page, BASS)).left).toBeGreaterThan(-50);
  await page.reload();
  await apiReady(page);
  const saved = (plugin: string, id: string) => page.evaluate(([p, t]) =>
    (window as unknown as Lab).electronAPI.pluginHost.invoke(p, 'getTrackInfo', [t]), [plugin, id] as const);
  expect(await saved(SYNTH, synth)).toMatchObject({ volume: 0.5, pan: -1 });
  expect(await saved(BASS, bass)).toMatchObject({ soloed: true });
});

test('deck: a panel that lets go of its bus is heard at full level again @web', async ({ page }) => {
  await twoTones(page);
  const before = await loudest(page, SYNTH);
  const bus = (method: string, ...args: unknown[]) => page.evaluate(async ([p, m, a]) => {
    const lab = window as unknown as Lab;
    const { sceneId } = ((await lab.electronAPI.pluginHost.invoke(p, 'getSceneTracks', [])) as { sceneId: string }[])[0];
    return lab.electronAPI.pluginHost.invoke(p, m, [sceneId, ...a]);
  }, [SYNTH, method, args] as const);
  await bus('setPanelBusVolume', -20);
  expect(before.left - (await loudest(page, SYNTH)).left).toBeGreaterThan(15);
  await bus('disengagePanelBus');
  expect(Math.abs(before.left - (await loudest(page, SYNTH)).left)).toBeLessThan(1.5);
});
