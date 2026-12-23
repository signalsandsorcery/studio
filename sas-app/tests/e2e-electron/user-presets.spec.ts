import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';

/*
 * A preset a panel saves is there after the app is quit and started again, and applying it brings back the SOUND:
 * the track is rendered and its pitch measured. Deleted, it is gone after another start. No page is used: every step
 * is a call of the panel's host through the real IPC.
 */

type Result = { success: boolean; changes?: Record<string, unknown>; error?: string; message?: string };
type Preset = { id: string; name: string; category: string | null; isBuiltIn: boolean; data: Record<string, unknown> };
type Studio = { electronAPI: {
  binding: { newProject(): Promise<{ success: boolean }> };
  projectBinding: { getCurrentProject(): Promise<{ project: { path: string; active_scene_id: string | null } | null }> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId: string | null): Promise<unknown> };
  tools: { execute(method: string, params?: Record<string, unknown>): Promise<{ error?: string; result?: Result }> };
} };

const PANEL = '@signalsandsorcery/instrument-generator';
const RATE = 48_000;

async function tool(page: Page, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const reply = await page.evaluate(([m, p]) => (window as unknown as Studio).electronAPI.tools.execute(m, p), [method, params] as const);
  const r = reply.result;
  expect(r?.success, `${method}: ${r?.error ?? r?.message ?? reply.error ?? 'refused'}`).toBe(true);
  return r?.changes ?? {};
}

async function panel(page: Page, sceneId: string | null, method: string, args: unknown[]): Promise<unknown> {
  const reply = await page.evaluate(([p, m, a, s]) => (window as unknown as Studio).electronAPI.pluginHost.invoke(p, m, a, s),
    [PANEL, method, args, sceneId] as const);
  if (reply && typeof reply === 'object') expect(reply, `${method}: ${JSON.stringify(reply)}`).not.toHaveProperty('__sasPluginError');
  return reply;
}

const presets = async (page: Page, category?: string) =>
  await panel(page, null, 'getPluginPresets', category === undefined ? [] : [category]) as Preset[];

/** A steady tone of `hz`: a mono 16-bit WAV. */
function toneWav(hz: number): Buffer {
  const frames = RATE * 4;
  const b = Buffer.alloc(44 + frames * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + frames * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) b.writeInt16LE(Math.round(9000 * Math.sin((2 * Math.PI * hz * i) / RATE)), 44 + i * 2);
  return b;
}

/** The pitch of a rendered tone, from the zero crossings of the second after 0.2 s (left channel). */
function pitchOf(path: string): number {
  const b = readFileSync(path);
  let at = 12, format = 0, channels = 0, rate = 0, bits = 0;
  while (at + 8 <= b.length) {
    const id = b.toString('latin1', at, at + 4), size = b.readUInt32LE(at + 4), body = at + 8;
    if (id === 'fmt ') {
      format = b.readUInt16LE(body); channels = b.readUInt16LE(body + 2); rate = b.readUInt32LE(body + 4); bits = b.readUInt16LE(body + 14);
      if (format === 0xfffe) format = b.readUInt16LE(body + 24);
    } else if (id === 'data') {
      const sample = (i: number) => {
        const o = body + i * channels * (bits / 8);
        return format === 3 ? b.readFloatLE(o) : bits === 24 ? b.readIntLE(o, 3) / 2 ** 23 : b.readInt16LE(o) / 2 ** 15;
      };
      const from = Math.round(rate * 0.2);
      let rises = 0, peak = 0;
      for (let i = from; i < from + rate; i++) {
        peak = Math.max(peak, Math.abs(sample(i)));
        if (sample(i - 1) < 0 && sample(i) >= 0) rises++;
      }
      expect(peak, 'the track is heard').toBeGreaterThan(0.01);
      return rises;
    }
    at = body + size + (size % 2);
  }
  throw Error(`${path} holds no audio`);
}

test.describe('User presets in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(180_000);

  test('saved, listed after a restart and applied, it is the saved sound; deleted, it stays gone', async ({ page, electronApp }, info) => {
    const low = info.outputPath('low.wav'), high = info.outputPath('high.wav');
    writeFileSync(low, toneWav(480));
    writeFileSync(high, toneWav(960));
    const sound = (name: string, samplePath: string) => ({ name, zones: [{ samplePath, rootKey: 60, minKey: 0, maxKey: 127, openEnded: true }] });

    expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject())).success).toBe(true);
    const sceneId = String((await tool(page, 'scene_create', { name: 'Verse' })).sceneId);
    await tool(page, 'scene_activate', { sceneId });
    const project = async (p: Page) => (await p.evaluate(() => (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject())).project;
    await expect.poll(async () => (await project(page))?.active_scene_id).toBe(sceneId);
    const track = (await panel(page, sceneId, 'createTrack', [{ name: 'Tone', role: 'pads' }]) as { id: string }).id;
    await panel(page, sceneId, 'setTrackInstrumentSampler', [track, sound('Low', low)]);
    await panel(page, sceneId, 'writeMidiClip', [track, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 8, velocity: 100 }] }]);
    const pitch = async (p: Page) => {
      const { audio } = await tool(p, 'sas_render_preview', { trackId: track, refresh: true, nonce: Math.random() });
      return pitchOf(fileURLToPath((audio as { url: string }).url));
    };
    expect(Math.abs(await pitch(page) - 480)).toBeLessThanOrEqual(2);

    // The name is the user's own words, and never a path.
    const name = '../Low / warm: 50%';
    const saved = await panel(page, sceneId, 'savePluginPreset', [{ name, category: 'Tones', data: sound('Low', low) }]) as Preset;
    expect(saved).toMatchObject({ name, category: 'Tones', isBuiltIn: false, data: sound('Low', low) });

    // Another sound on the track, so that only the preset can bring the first one back.
    await panel(page, sceneId, 'setTrackInstrumentSampler', [track, sound('High', high)]);
    expect(Math.abs(await pitch(page) - 960)).toBeLessThanOrEqual(2);
    const path = (await project(page))!.path;
    await tool(page, 'project_close');

    let app = electronApp;
    try {
      const second = await restartApp(app);
      app = second.newApp;
      await second.newPage.waitForFunction(() => !!(window as unknown as Partial<Studio>).electronAPI?.tools);
      // Listed with no project open: a preset belongs to the panel, not to a project.
      const listed = (await presets(second.newPage, 'Tones')).find(p => p.id === saved.id);
      expect(listed).toEqual(saved);
      await tool(second.newPage, 'project_open', { path });
      await expect.poll(async () => (await project(second.newPage))?.path).toBe(path);
      await tool(second.newPage, 'scene_activate', { sceneId });
      await expect.poll(async () => (await project(second.newPage))?.active_scene_id).toBe(sceneId);
      expect(Math.abs(await pitch(second.newPage) - 960), 'before it is applied').toBeLessThanOrEqual(2);
      await panel(second.newPage, sceneId, 'setTrackInstrumentSampler', [track, listed!.data]);
      expect(Math.abs(await pitch(second.newPage) - 480), 'applied: the saved sound').toBeLessThanOrEqual(2);
      await panel(second.newPage, sceneId, 'deletePluginPreset', [saved.id]);

      const third = await restartApp(app);
      app = third.newApp;
      await third.newPage.waitForFunction(() => !!(window as unknown as Partial<Studio>).electronAPI?.tools);
      expect((await presets(third.newPage)).filter(p => p.id === saved.id)).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
