/** A song of many scenes: it plays at once and without a hole while its later parts are made, and its export can be watched and cancelled. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openNewProject } from './helpers/page-host';
import { startArrangement } from './helpers/studio-harness';

test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
const BASS = '@signalsandsorcery/bass-generator';
type Lab = { electronAPI: {
  deck: { setGlobalBPM(bpm: number): Promise<unknown> };
  masterMonitor: { getLevels(): Promise<{ leftDb: number }> };
  pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], scene?: string): Promise<T> };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { activeSceneId: string } }>;
    createScene(name: string): Promise<{ sceneId: string }>;
  };
} };
type SlowTimers = { slowTimers?: () => void; realTimeout?: (run: () => void, ms: number) => unknown };

/** Scenes of four seconds, each with one bass note held all through it, on each of its tracks. */
async function longSong(page: Page, scenes: number, tracks = 1): Promise<void> {
  await openNewProject(page, 'Long');
  await page.evaluate(async ([bass, count, each]) => {
    const { deck, pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    await deck.setGlobalBPM(240);
    for (let i = 0; i < count; i += 1) {
      const scene = i ? (await projectBinding.createScene(`Part ${i + 1}`)).sceneId : (await projectBinding.getCurrentProject()).project.activeSceneId;
      for (let t = 0; t < each; t += 1) {
        const { id } = await pluginHost.invoke<{ id: string }>(bass, 'createTrack', [{ name: `Low ${i + 1}` }], scene);
        await pluginHost.invoke(bass, 'writeMidiClip', [id, { notes: [{ pitch: 40 + t, velocity: 110, startBeat: 0, durationBeats: 16 }] }], scene);
      }
    }
  }, [BASS, scenes, tracks] as const);
  await startArrangement(page);
  await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
}

/** Plays so many seconds of the song: each of them is heard. `meanwhile` is begun when the song plays. */
async function heardAllThrough(page: Page, seconds = 36, meanwhile?: () => Promise<void>): Promise<void> {
  await page.getByTestId('arrangement-play').click();
  await expect(page.getByTestId('arrangement-play'), 'it does not wait for the whole song').toHaveText('Stop', { timeout: 8000 });
  await meanwhile?.();
  /** The loudest of each second. */
  const levels = await page.evaluate(async (time) => {
    const { electronAPI: { masterMonitor }, slowTimers, realTimeout = setTimeout } = window as unknown as Lab & SlowTimers;
    slowTimers?.();
    const heard: number[] = [];
    for (const start = performance.now(); performance.now() - start < time;) {
      const second = Math.floor((performance.now() - start) / 1000);
      const { leftDb } = await masterMonitor.getLevels();
      heard[second] = Math.max(heard[second] ?? -120, Math.round(leftDb));
      await new Promise((resolve) => { realTimeout(() => resolve(undefined), 20); });
    }
    return Array.from(heard, (db) => db ?? -120);
  }, seconds * 1000);
  expect(levels.length).toBeGreaterThan(seconds - 2);
  expect(levels.filter((db) => db < -40), `each second is heard: ${levels.join(' ')}`).toEqual([]);
}

test('long-song: the parts made while it plays follow without a hole @web', async ({ page }) => {
  test.setTimeout(150_000);
  await longSong(page, 20);
  await heardAllThrough(page);
});

test('long-song: they follow also while a file is made of the song, on a slow computer of two cores @web', async ({ page }) => {
  test.setTimeout(120_000);
  // Each track takes 0.32 s to make, so the song needs two thirds of the one thread that works beside the sound. The file
  // has another rate than the song, as on many computers, so neither can use what was made for the other.
  await page.addInitScript(() => {
    HTMLAnchorElement.prototype.click = () => undefined;
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 2 });
    const Context = window.AudioContext;
    window.AudioContext = class extends Context { constructor(options?: AudioContextOptions) { super({ ...options, sampleRate: 44_100 }); } };
    const Real = window.Worker;
    window.Worker = class extends Real {
      private turn: Promise<unknown> = Promise.resolve();
      postMessage(message: unknown, transfer?: Transferable[] | StructuredSerializeOptions): void {
        const send = (): void => super.postMessage(message, transfer as Transferable[]);
        if (typeof message !== 'object' || !message || !('job' in message)) return send();
        this.turn = this.turn.then(() => new Promise((resolve) => { setTimeout(resolve, 320); })).then(send);
      }
    };
  });
  await longSong(page, 8, 8);
  await heardAllThrough(page, 18, async () => {
    await page.getByRole('button', { name: 'Export…' }).click();
    await page.getByTestId('export-start').click();
    await expect(page.getByTestId('export-progress')).toBeVisible();
  });
  await expect(page.getByTestId('export-failed')).toHaveCount(0);
  await expect(page.getByTestId('export-done'), 'the file is made too').toBeVisible({ timeout: 45_000 });
});

test('long-song: they follow also in a hidden page, whose timers fire once a minute @web', async ({ page }) => {
  test.setTimeout(150_000);
  // A test cannot hide its page, so its timers are slowed as a browser slows a hidden one's.
  await page.addInitScript(() => {
    const realTimeout = window.setTimeout.bind(window);
    const stopped = new Set<number>();
    let slow = false;
    let count = 1_000_000;
    const wait = (ms = 0): number => (slow ? Math.max(ms, 60_000) : ms);
    Object.assign(window, {
      realTimeout,
      slowTimers: () => { slow = true; },
      setTimeout: (run: () => void, ms?: number) => realTimeout(run, wait(ms)),
      setInterval: (run: () => void, ms?: number) => {
        const id = count += 1;
        const again = (): void => { if (!stopped.has(id)) { run(); realTimeout(again, wait(ms)); } };
        realTimeout(again, wait(ms));
        return id;
      },
      clearInterval: (id: number) => { stopped.add(id); },
    });
  });
  await longSong(page, 20);
  await heardAllThrough(page);
});

test('long-song: a scene that is not made in time is named as the reason for the silence @web', async ({ page }) => {
  test.setTimeout(90_000);
  await longSong(page, 4);
  // The song waits for a message before each track: here it comes six seconds late, longer than a scene lasts.
  await page.evaluate(() => {
    const Real = window.MessageChannel;
    window.MessageChannel = class extends Real {
      constructor() {
        super();
        const send = this.port2.postMessage.bind(this.port2);
        this.port2.postMessage = (message: unknown) => { setTimeout(() => send(message), 6000); };
      }
    };
  });
  await page.getByTestId('arrangement-play').click();
  await expect(page.getByTestId('arrangement-play')).toHaveText('Stop', { timeout: 20_000 });
  await expect(page.getByText(/makes the sound of the next scene more slowly than the song plays/)).toBeVisible({ timeout: 10_000 });
});

test('long-song: the export shows how far it is, and Cancel works at once @web', async ({ page }) => {
  test.setTimeout(120_000);
  await longSong(page, 20);
  // The export writes these scenes in less than a second, before the dialog looks twice. Here each part takes a while longer.
  await page.evaluate(() => {
    const render = OfflineAudioContext.prototype.startRendering;
    OfflineAudioContext.prototype.startRendering = async function (this: OfflineAudioContext) {
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      return render.call(this);
    };
  });
  await page.getByRole('button', { name: 'Export…' }).click();
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(window, { seen });
    setInterval(() => {
      const text = document.querySelector('[data-testid="export-progress"]')?.textContent;
      if (text && seen.at(-1) !== text) seen.push(text);
    }, 50);
  });
  await page.getByTestId('export-start').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { seen: string[] }).seen.filter((text) => /^.*Mixing the song: part \d+ of/.test(text)).length), { timeout: 30_000 }).toBeGreaterThan(1);
  await page.getByTestId('export-cancel').click();
  await expect(page.getByTestId('export-failed')).toContainText('Export cancelled — nothing was written.', { timeout: 3000 });
});

test('long-song: Mute reaches the parts that are made later, and Play from the middle begins there @web', async ({ page }) => {
  test.setTimeout(120_000);
  await longSong(page, 20);
  const peak = (ms: number): Promise<number> => page.evaluate(async (time) => {
    const { masterMonitor } = (window as unknown as Lab).electronAPI;
    let loudest = -120;
    for (const start = performance.now(); performance.now() - start < time;) {
      loudest = Math.max(loudest, (await masterMonitor.getLevels()).leftDb);
      await new Promise((resolve) => { setTimeout(resolve, 20); });
    }
    return loudest;
  }, ms);
  const playFrom = (seconds: number): Promise<{ ok: boolean }> => page.evaluate((at) =>
    (window as unknown as { electronAPI: { arrangement: { play(from: number): Promise<{ ok: boolean }> } } }).electronAPI.arrangement.play(at), seconds);
  expect((await playFrom(31)).ok).toBe(true);
  expect(await peak(1000), 'the middle of a scene far into the song').toBeGreaterThan(-40);
  expect((await playFrom(1)).ok, 'a jump back while it plays').toBe(true);
  expect(await peak(500)).toBeGreaterThan(-40);
  for (const mute of await page.getByTestId('arrangement-pane').getByRole('button', { name: /^Mute/ }).all()) await mute.click();
  await page.waitForTimeout(24_000);
  expect(await peak(1500), 'parts made after the press').toBeLessThan(-80);
});
