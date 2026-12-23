/**
 * The Arranger's pan and its end, as on Desktop: a pan is a balance, so the side turned away is left out and not folded into the
 * other, and what an effect still holds when the song ends or is stopped rings out.
 */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

const BASS = '@signalsandsorcery/bass-generator';
type Reply = { ok: boolean; error?: string };
type Lab = {
  /** What the page sends to the speakers. */
  heard: () => [left: number, right: number];
  /** The left side's samples from now on. */
  record: () => { read(): number[]; close(): void };
  electronAPI: {
    projectBinding: { getCurrentProject(): Promise<{ project: { id: string } }> };
    pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<unknown> };
    arrangement: {
      enterMode(id: string): Promise<Reply>; play(): Promise<Reply>; stop(rewind?: boolean): Promise<unknown>;
      getPosition(): Promise<{ data: { playing: boolean } }>;
    };
  };
};

const call = (page: Page, method: string, ...args: unknown[]): Promise<unknown> =>
  page.evaluate(([plugin, m, a]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(plugin, m, a), [BASS, method, args] as const);

/** Listens at the page's output, whoever plays into it. */
async function openArranger(page: Page): Promise<{ id: string; sceneId: string }> {
  await page.addInitScript(() => {
    const connect = AudioNode.prototype.connect;
    const taps: AnalyserNode[] = [];
    let split: ChannelSplitterNode | undefined;
    AudioNode.prototype.connect = function (this: AudioNode, to: AudioNode & AudioParam, ...rest: number[]) {
      if (to instanceof AudioDestinationNode && this.context instanceof AudioContext) {
        if (split?.context !== this.context) {
          split = this.context.createChannelSplitter(2);
          taps.length = 0;
          for (const side of [0, 1]) {
            const tap = this.context.createAnalyser();
            tap.fftSize = 8192;
            connect.call(split, tap, side);
            taps.push(tap);
          }
        }
        connect.call(this, split);
      }
      return connect.call(this, to, ...rest);
    } as typeof connect;
    (window as unknown as Lab).record = () => {
      const from = split!;
      const recorder = (from.context as AudioContext).createScriptProcessor(1024, 1, 1);
      const samples: number[] = [];
      recorder.onaudioprocess = ({ inputBuffer }) => { samples.push(...inputBuffer.getChannelData(0)); };
      connect.call(from, recorder, 0);
      connect.call(recorder, from.context.destination);
      return { read: () => samples, close: () => recorder.disconnect() };
    };
    (window as unknown as Lab).heard = () => taps.map((tap) => {
      const samples = new Float32Array(tap.fftSize);
      tap.getFloatTimeDomainData(samples);
      return 20 * Math.log10(Math.max(1e-6, samples.reduce((max, x) => Math.max(max, Math.abs(x)), 0)));
    }) as [number, number];
  });
  await bootstrapWorkstation(page);
  const track = (await call(page, 'createTrack', { name: 'Low' })) as { id: string; sceneId: string };
  await call(page, 'writeMidiClip', track.id, { notes: Array.from({ length: 16 }, (_, i) => ({ pitch: 45, velocity: 110, startBeat: i, durationBeats: 0.95 })) });
  return track;
}

const enter = (page: Page): Promise<void> => page.evaluate(async () => {
  const { arrangement, projectBinding } = (window as unknown as Lab).electronAPI;
  const view = await arrangement.enterMode((await projectBinding.getCurrentProject()).project.id);
  if (!view.ok) throw new Error(view.error);
});

const play = (page: Page): Promise<void> => page.evaluate(async () => {
  const answer = await (window as unknown as Lab).electronAPI.arrangement.play();
  if (!answer.ok) throw new Error(answer.error);
});

/** The loudest of each side over a while, in dB. */
const loudest = (page: Page, ms: number): Promise<[number, number]> => page.evaluate(async (time) => {
  const most: [number, number] = [-120, -120];
  for (const end = performance.now() + time; performance.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) {
    (window as unknown as Lab).heard().forEach((db, side) => { most[side] = Math.max(most[side]!, db); });
  }
  return most;
}, ms);

test('the Arranger pans as Compose does: the sides keep their balance @web', async ({ page }) => {
  test.setTimeout(120_000);
  const { id } = await openArranger(page);
  await enter(page);
  const at = async (pan: number): Promise<[number, number]> => {
    await call(page, 'setTrackPan', id, pan);
    await play(page);
    const levels = await loudest(page, 2000);
    await page.evaluate(() => (window as unknown as Lab).electronAPI.arrangement.stop(true));
    // The taps still hold the last 170 ms of it.
    await page.waitForTimeout(400);
    return levels;
  };
  const middle = await at(0);
  expect(Math.min(...middle)).toBeGreaterThan(-40);
  const half = await at(-0.5);
  expect(half[0] - middle[0], 'half left: the left side, times one and a half').toBeCloseTo(3.5, 0);
  expect(half[1] - middle[1], 'the right side, by half').toBeCloseTo(-6, 0);
  const all = await at(-1);
  expect(all[0] - middle[0], 'all left: twice the left side').toBeCloseTo(6, 0);
  expect(all[1], 'and nothing on the right').toBeLessThan(-80);
});

test("the Arranger's effects ring out when the song ends or is stopped @web", async ({ page }) => {
  test.setTimeout(120_000);
  const { sceneId } = await openArranger(page);
  const tail = async (): Promise<number> => Math.max(...await loudest(page, 300));
  const stop = (): Promise<unknown> => page.evaluate(() => (window as unknown as Lab).electronAPI.arrangement.stop(true));
  await enter(page);
  await play(page);
  await page.waitForTimeout(1500);
  await stop();
  await page.waitForTimeout(300);
  expect(await tail(), 'without an effect nothing is left').toBeLessThan(-80);

  await call(page, 'loadPanelBusFx', sceneId, 'web-reverb');
  await play(page);
  await page.waitForTimeout(1500);
  await stop();
  await page.waitForTimeout(300);
  expect(await tail(), 'the reverb after Stop').toBeGreaterThan(-60);
  await expect.poll(tail, { message: 'it dies away', timeout: 15_000 }).toBeLessThan(-80);

  await play(page);
  await expect.poll(() => page.evaluate(async () => (await (window as unknown as Lab).electronAPI.arrangement.getPosition()).data.playing),
    { message: 'the song ends by itself', timeout: 40_000, intervals: [50] }).toBe(false);
  await page.waitForTimeout(200);
  expect(await tail(), "the reverb after the song's end").toBeGreaterThan(-60);
});

test('a Stop and a Play that cuts a tail fade out: no click @web', async ({ page }) => {
  test.setTimeout(120_000);
  const { sceneId } = await openArranger(page);
  await enter(page);
  /** How loud the sound still is on its last sample before silence, beside its loudest one just before: 1 is a step, 0 a fade. */
  const cut = (first: 'stop' | 'tail'): Promise<number> => page.evaluate(async (how) => {
    const { arrangement } = (window as unknown as Lab).electronAPI;
    const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
    const start = async (): Promise<void> => { const answer = await arrangement.play(); if (!answer.ok) throw new Error(answer.error); };
    await start();
    await wait(1300);
    if (how === 'tail') { await arrangement.stop(true); await wait(150); }
    const { read, close } = (window as unknown as Lab).record();
    await wait(150);
    if (how === 'tail') await start(); else await arrangement.stop(true);
    await wait(400);
    const samples = read();
    close();
    await arrangement.stop(true);
    // The first silence of five milliseconds after sound.
    let quiet = 0;
    const begin = samples.findIndex((x) => Math.abs(x) > 1e-4);
    for (let i = begin; i < samples.length; i++) {
      quiet = Math.abs(samples[i]!) < 1e-7 ? quiet + 1 : 0;
      if (quiet < 240) continue;
      const last = i - quiet;
      const before = samples.slice(Math.max(0, last - 1000), last).reduce((max, x) => Math.max(max, Math.abs(x)), 0);
      return Math.abs(samples[last]!) / before;
    }
    throw new Error('No silence was heard');
  }, first);
  const worst = async (how: 'stop' | 'tail'): Promise<number> => Math.max(await cut(how), await cut(how), await cut(how), await cut(how));
  expect(await worst('stop'), 'notes ended by Stop').toBeLessThan(0.05);
  await call(page, 'loadPanelBusFx', sceneId, 'web-reverb');
  expect(await worst('tail'), 'a tail cut by Play').toBeLessThan(0.05);
});
