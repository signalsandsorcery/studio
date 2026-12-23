import { writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { apiReady, openPanel } from '../flows/studio-page';

/*
 * A note drawn in the piano roll is heard with its track's own sound: the track's meter moves by the click and falls
 * back, and the transport never starts. Muted, the meter stays where it was.
 */

type Result = { success: boolean; changes?: Record<string, unknown>; error?: string; message?: string };
type Level = { trackId: string; peakDb: number };
type Studio = { electronAPI: {
  binding: { newProject(): Promise<{ success: boolean }> };
  projectBinding: { getCurrentProject(): Promise<{ project: { active_scene_id: string | null } | null }> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId: string | null): Promise<unknown> };
  tools: { execute(method: string, params?: Record<string, unknown>): Promise<{ error?: string; result?: Result }> };
} };

const PANEL = '@signalsandsorcery/instrument-generator';
const SILENT = -100;

async function tool(page: Page, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const reply = await page.evaluate(([m, p]) => (window as unknown as Studio).electronAPI.tools.execute(m, p), [method, params] as const);
  const r = reply.result;
  expect(r?.success, `${method}: ${r?.error ?? r?.message ?? reply.error ?? 'refused'}`).toBe(true);
  return r?.changes ?? {};
}

async function panel(page: Page, sceneId: string, method: string, args: unknown[]): Promise<unknown> {
  const reply = await page.evaluate(([p, m, a, s]) => (window as unknown as Studio).electronAPI.pluginHost.invoke(p, m, a, s),
    [PANEL, method, args, sceneId] as const);
  if (reply && typeof reply === 'object') expect(reply, `${method}: ${JSON.stringify(reply)}`).not.toHaveProperty('__sasPluginError');
  return reply;
}

/** Four seconds of a 480 Hz tone: a mono 16-bit WAV. */
function toneWav(): Buffer {
  const rate = 48_000, frames = rate * 4;
  const b = Buffer.alloc(44 + frames * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + frames * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) b.writeInt16LE(Math.round(9000 * Math.sin((2 * Math.PI * 480 * i) / rate)), 44 + i * 2);
  return b;
}

test.describe('A drawn note in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);

  test('sounds once with the track’s own sound, the transport still, and not while muted', async ({ page }, info) => {
    const wav = info.outputPath('tone.wav');
    writeFileSync(wav, toneWav());
    expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject())).success).toBe(true);
    const sceneId = String((await tool(page, 'scene_create', { name: 'Verse' })).sceneId);
    await tool(page, 'scene_activate', { sceneId });
    await expect.poll(async () => (await page.evaluate(() =>
      (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject())).project?.active_scene_id).toBe(sceneId);
    // Without a description the scene opens its Contract section, over the panel.
    await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C - F - G - C', genre: 'house' });
    const track = (await panel(page, sceneId, 'createTrack', [{ name: 'Tone', role: 'pads' }]) as { id: string }).id;
    await panel(page, sceneId, 'setTrackInstrumentSampler', [track,
      { name: 'Tone', zones: [{ samplePath: wav, rootKey: 60, minKey: 0, maxKey: 127, openEnded: true }] }]);

    const level = async (): Promise<number> =>
      (await panel(page, sceneId, 'getTrackLevels', []) as Level[]).find(l => l.trackId === track)?.peakDb ?? -120;
    /** The loudest and the last reading of the track's meter over `ms`. */
    const listen = async (ms: number): Promise<{ loudest: number; last: number }> => {
      const end = Date.now() + ms;
      let loudest = -120, last = -120;
      while (Date.now() < end) { last = await level(); loudest = Math.max(loudest, last); }
      return { loudest, last };
    };
    const playing = async () => (await page.evaluate(() =>
      (window as unknown as { electronAPI: { deck: { getState(id: string): Promise<{ data?: { state?: { isPlaying?: boolean } } }> } } })
        .electronAPI.deck.getState('loop-a'))).data?.state?.isPlaying;

    await page.reload();
    await apiReady(page);
    await openPanel(page, 'instruments');
    const row = page.getByTestId('sdk-track-row-wrapper').first();
    await row.getByTestId('sdk-plugin-button').click();
    await row.getByTestId('sdk-drawer-tab-edit').click();
    const grid = row.getByTestId('sdk-pr-grid'), notes = row.getByTestId('sdk-pr-note');
    await expect(grid).toBeVisible();
    await expect(notes).toHaveCount(0);
    expect((await listen(500)).loudest).toBeLessThanOrEqual(SILENT);

    await grid.click({ position: { x: 40, y: 40 } });
    const heard = await listen(1_500);
    await expect(notes).toHaveCount(1);
    expect(heard.loudest, 'the note is heard').toBeGreaterThan(-40);
    expect(heard.last, 'and ends').toBeLessThan(heard.loudest - 20);
    expect(await playing()).toBe(false);

    await panel(page, sceneId, 'setTrackMute', [track, true]);
    await listen(3_000);
    await grid.click({ position: { x: 160, y: 60 } });
    await expect(notes).toHaveCount(2);
    expect((await listen(1_000)).loudest, 'muted, it is silent').toBeLessThan(-60);
    console.log(`drawn note: loudest ${heard.loudest.toFixed(1)} dB, 1.5 s later ${heard.last.toFixed(1)} dB`);
  });
});
