/** Tracks are made on threads of their own: each sound in a song is the same, bit for bit, with them and without. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { apiReady } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { startArrangement } from './helpers/studio-harness';

test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
type Lab = { electronAPI: {
  deck: { setGlobalBPM(bpm: number): Promise<unknown> };
  pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], scene?: string): Promise<T> };
  projectBinding: { getCurrentProject(): Promise<{ project: { activeSceneId: string } }>; createScene(name: string): Promise<{ sceneId: string }> };
} };
type Seen = { workers: number; sounds: AudioBuffer[] };

/** Two scenes with synths, sampled instruments and drums, whose last notes ring on. */
async function song(page: Page, name: string): Promise<void> {
  await openNewProject(page, name);
  await page.evaluate(async () => {
    const { deck, pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    await deck.setGlobalBPM(131);
    for (let s = 0; s < 2; s += 1) {
      const scene = s ? (await projectBinding.createScene('Second')).sceneId : (await projectBinding.getCurrentProject()).project.activeSceneId;
      for (const [i, kind] of ['synth', 'bass', 'pad', 'instrument', 'instrument', 'drum', 'drum'].entries()) {
        const plugin = `@signalsandsorcery/${kind}-generator`;
        const role = kind === 'drum' ? ['kick', 'snare'][i % 2] : 'lead';
        const { id } = await pluginHost.invoke<{ id: string }>(plugin, 'createTrack', [{ name: `${kind} ${i}`, role }], scene);
        const notes = Array.from({ length: 8 }, (_, n) => ({ pitch: 48 + ((n * 5 + i * 3 + s) % 24), velocity: 60 + n * 8, startBeat: n * 2, durationBeats: 1.9 }));
        await pluginHost.invoke(plugin, 'writeMidiClip', [id, { notes }], scene);
      }
    }
  });
  await startArrangement(page);
}

/** Counts the workers, and keeps the sounds that the song is mixed from. Their mix is not compared: the browser adds them in any order. */
async function watch(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const seen: Seen = { workers: 0, sounds: [] };
    HTMLAnchorElement.prototype.click = () => undefined;
    const buffer = Object.getOwnPropertyDescriptor(AudioBufferSourceNode.prototype, 'buffer')!;
    Object.defineProperty(AudioBufferSourceNode.prototype, 'buffer', { ...buffer, set(this: AudioBufferSourceNode, sound: AudioBuffer) {
      if (this.context instanceof OfflineAudioContext && sound.length > 4096) seen.sounds.push(sound);
      buffer.set!.call(this, sound);
    } });
    const Real = window.Worker;
    window.Worker = class extends Real {
      constructor(address: string | URL, options?: WorkerOptions) {
        if (sessionStorage.getItem('refuse workers') && options?.name === 'track') throw new Error('refused');
        super(address, options);
        if (options?.name === 'track') seen.workers += 1;
      }
    };
    Object.assign(window, { seen });
  });
}

async function exported(page: Page): Promise<{ workers: number; sounds: string[] }> {
  await page.locator('button[data-testid="arrangement-export"]').click();
  await page.getByTestId('export-master').uncheck();
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-done')).toBeVisible({ timeout: 90_000 });
  return page.evaluate(async () => {
    const { workers, sounds } = (window as unknown as { seen: Seen }).seen;
    // The first channel and the last: a synth has one, which is both.
    const sums = await Promise.all([...new Set(sounds)].map(async (sound) => {
      const channels = await Promise.all([0, sound.numberOfChannels - 1].map(async (c) =>
        Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Float32Array(sound.getChannelData(c)))).subarray(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('')));
      return [sound.length, ...channels].join(' ');
    }));
    // Two tracks may ring alike: how often one sound was handed over says nothing about the song.
    return { workers, sounds: [...new Set(sums)].sort() };
  });
}

test('track-threads: a song made on threads is the same as one made without, where the browser refuses them @web', async ({ page }) => {
  test.setTimeout(150_000);
  await watch(page);
  await song(page, 'With threads');
  const made = await exported(page);
  expect(made.workers).toBeGreaterThan(1);
  // Fourteen tracks, and the rings of those that ring on.
  expect(made.sounds.length).toBeGreaterThan(20);

  await page.evaluate(() => sessionStorage.setItem('refuse workers', 'yes'));
  await page.reload();
  await apiReady(page);
  await song(page, 'Without');
  const without = await exported(page);
  expect(without.workers).toBe(0);
  expect(without.sounds).toEqual(made.sounds);
});
