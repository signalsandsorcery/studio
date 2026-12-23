/** A crossfade lasts as long as its scene, also after the tempo, the scene's length or its meter changed: heard by the beat. */
import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { apiReady, project, SYNTH } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

const BASS = '@signalsandsorcery/bass-generator';
type Point = { time: number; db: number };
type Lab = {
  electronAPI: {
    deck: { unmute(): Promise<unknown>; play(): Promise<{ success: boolean }>; stop(id: string): Promise<unknown>; setBPM(deck: string, bpm: number): Promise<{ success: boolean }> };
    pluginHost: { invoke(plugin: string, method: string, args?: unknown[]): Promise<unknown> };
    scene: { setBars(id: string, bars: number): Promise<{ success: boolean }>; setTimeSignature(id: string, meter: string): Promise<{ success: boolean }> };
    undo: { undo(): Promise<{ success: boolean }>; redo(): Promise<{ success: boolean }> };
  };
  __SAS_BROWSER_AUDIO__: { getState(): { positionBeats: number } };
};

/** How loud the leaving and the coming part are, in dB, near the start, the middle and the end of a scene of `beats` quarter notes. */
const heard = (page: Page, beats: number) => page.evaluate(async ([synth, bass, length]) => {
  const lab = window as unknown as Lab;
  await lab.electronAPI.deck.stop('loop-a');
  if (!(await lab.electronAPI.deck.play()).success) throw new Error('Play refused');
  const parts = [0.1, 0.5, 0.94];
  const seen = parts.map(() => ({ out: [] as number[], in: [] as number[] }));
  for (const until = performance.now() + 60_000; performance.now() < until && seen.some((all) => all.out.length < 25);) {
    const at = (lab.__SAS_BROWSER_AUDIO__.getState().positionBeats % length) / length;
    const part = parts.findIndex((centre) => Math.abs(at - centre) < 0.05);
    if (part >= 0) {
      for (const [plugin, side] of [[synth, 'out'], [bass, 'in']] as const) {
        const { leftDb } = (await lab.electronAPI.pluginHost.invoke(plugin, 'getPanelBusLevels', [])) as { leftDb: number };
        seen[part][side].push(leftDb);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // The loudest of many reads: a note is weaker the later in it one listens.
  return seen.map((all) => [Math.round(Math.max(...all.out)), Math.round(Math.max(...all.in))]);
}, [SYNTH, BASS, beats] as const);

test('a crossfade lasts as long as its scene after a change of tempo or length, in one Undo step @web', async ({ page }) => {
  test.setTimeout(300_000);
  await openNewProject(page, 'Crossfade');
  const scene = (await project(page)).active_scene_id;
  const seconds = (4 * 4 * 60) / 120;
  const ids = await page.evaluate(async ([synth, bass, end]) => {
    const { pluginHost, deck } = (window as unknown as Lab).electronAPI;
    const curve = (gain: (x: number) => number): Point[] => Array.from({ length: 33 }, (_, i) => ({
      time: Math.round((i / 32) * end * 1000) / 1000, db: Math.max(-60, Math.round(2000 * Math.log10(Math.max(1e-3, gain(i / 32)))) / 100),
    }));
    const add = async (plugin: string, pitch: number, points: Point[]): Promise<string> => {
      const { id } = (await pluginHost.invoke(plugin, 'createTrack', [{ name: 'Tone' }])) as { id: string };
      const notes = Array.from({ length: 32 }, (_, i) => ({ pitch, velocity: 100, startBeat: i / 2, durationBeats: 0.5 }));
      await pluginHost.invoke(plugin, 'writeMidiClip', [id, { notes }]);
      await pluginHost.invoke(plugin, 'setTrackVolumeAutomation', [id, points]);
      return id;
    };
    await deck.unmute();
    return [await add(synth, 52, curve((x) => Math.cos((x * Math.PI) / 2))), await add(bass, 52, curve((x) => Math.sin((x * Math.PI) / 2)))];
  }, [SYNTH, BASS, seconds] as const);
  expect(ids).toHaveLength(2);

  const near = (now: number[][], then: number[][], words: string) => {
    // The ends of the fade are steep, so they are held to a side; the middle is where both parts are equally strong.
    expect.soft(Math.abs(now[1][0] - then[1][0]), `${words}: the leaving part in the middle, ${JSON.stringify(now)}`).toBeLessThanOrEqual(4);
    expect.soft(Math.abs(now[1][1] - then[1][1]), `${words}: the coming part in the middle, ${JSON.stringify(now)}`).toBeLessThanOrEqual(4);
    expect.soft(now[0][0] - now[2][0], `${words}: the leaving part is gone at the end, ${JSON.stringify(now)}`).toBeGreaterThan(10);
  };
  const first = await heard(page, 16);
  near(first, first, 'as made');
  type Step = [words: string, beats: number, run: (lab: Lab, id: string) => Promise<{ success: boolean }>];
  const steps: Step[] = [
    ['slower', 16, (lab) => lab.electronAPI.deck.setBPM('loop-a', 80)],
    ['faster', 16, (lab) => lab.electronAPI.deck.setBPM('loop-a', 200)],
    ['longer', 32, (lab, id) => lab.electronAPI.scene.setBars(id, 8)],
    // The page's own voices play every scene in 4/4; a meter needs the real engine.
    ...(process.env.WEB_STUDIO_SAMPLER === '1' ? [['in three', 24, (lab, id) => lab.electronAPI.scene.setTimeSignature(id, '3/4')] satisfies Step] : []),
  ];
  for (const [words, beats, run] of steps) {
    expect(await page.evaluate(`(${run.toString()})(window, ${JSON.stringify(scene)})`)).toMatchObject({ success: true });
    near(await heard(page, beats), first, words);
  }
  // One Undo each takes back the change and its fade together.
  for (let i = 0; i < steps.length; i += 1) {
    expect(await page.evaluate(() => (window as unknown as Lab).electronAPI.undo.undo())).toMatchObject({ success: true });
  }
  expect((await project(page)).tempo).toBe(120);
  near(await heard(page, 16), first, 'after Undo');
  expect(await page.evaluate(() => (window as unknown as Lab).electronAPI.undo.redo())).toMatchObject({ success: true });
  await page.reload();
  await apiReady(page);
  await page.evaluate(() => (window as unknown as Lab).electronAPI.deck.unmute());
  near(await heard(page, 16), first, 'slower again, after a reload');
});
