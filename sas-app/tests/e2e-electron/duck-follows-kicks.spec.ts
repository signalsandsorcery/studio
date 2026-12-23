import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';

/*
 * A panel that ducks to the kicks follows them when the kick part changes, heard in the render. The Instruments
 * panel holds one steady tone and ducks; the Drums panel's kick track has no sound of its own, so every dip in the
 * render is the duck's. The steps go through the real IPC, the real refresh and the real Core.
 */

type Result = { success: boolean; changes?: Record<string, unknown>; error?: string; message?: string };
type Studio = { electronAPI: {
  binding: { newProject(): Promise<{ success: boolean }> };
  projectBinding: { getCurrentProject(): Promise<{ project: { active_scene_id: string | null; tempo: number } }> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId: string | null): Promise<unknown> };
  tools: { execute(method: string, params?: Record<string, unknown>): Promise<{ error?: string; result?: Result }> };
  undo: { undo(): Promise<{ ok: boolean; error?: string }>; redo(): Promise<{ ok: boolean; error?: string }> };
} };

const DRUMS = '@signalsandsorcery/drum-generator';
const INSTRUMENTS = '@signalsandsorcery/instrument-generator';

async function tool(page: Page, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const reply = await page.evaluate(([m, p]) => (window as unknown as Studio).electronAPI.tools.execute(m, p), [method, params] as const);
  const r = reply.result;
  expect(r?.success, `${method}: ${r?.error ?? r?.message ?? reply.error ?? 'refused'}`).toBe(true);
  return r?.changes ?? {};
}

async function panel(page: Page, plugin: string, sceneId: string, method: string, args: unknown[]): Promise<unknown> {
  const reply = await page.evaluate(([p, m, a, s]) => (window as unknown as Studio).electronAPI.pluginHost.invoke(p, m, a, s),
    [plugin, method, args, sceneId] as const);
  if (reply && typeof reply === 'object') expect(reply, `${method}: ${JSON.stringify(reply)}`).not.toHaveProperty('__sasPluginError');
  return reply;
}

const RATE = 48_000;

/** A steady tone, longer than the scene: a mono 16-bit WAV. */
function toneWav(seconds: number): Buffer {
  const frames = RATE * seconds;
  const b = Buffer.alloc(44 + frames * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + frames * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) b.writeInt16LE(Math.round(9000 * Math.sin((2 * Math.PI * 480 * i) / RATE)), 44 + i * 2);
  return b;
}

/** The left channel of a WAV file (16 or 24-bit whole numbers, or 32-bit float). */
function readWav(path: string): { rate: number; left: Float64Array } {
  const b = readFileSync(path);
  let at = 12;
  let format = 0, channels = 0, rate = 0, bits = 0;
  while (at + 8 <= b.length) {
    const id = b.toString('latin1', at, at + 4);
    const size = b.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === 'fmt ') {
      format = b.readUInt16LE(body); channels = b.readUInt16LE(body + 2); rate = b.readUInt32LE(body + 4); bits = b.readUInt16LE(body + 14);
      if (format === 0xfffe) format = b.readUInt16LE(body + 24);
    } else if (id === 'data') {
      const step = channels * (bits / 8);
      const left = new Float64Array(Math.floor(Math.min(size, b.length - body) / step));
      for (let i = 0; i < left.length; i++) {
        const o = body + i * step;
        left[i] = format === 3 ? b.readFloatLE(o) : bits === 24 ? b.readIntLE(o, 3) / 2 ** 23 : b.readInt16LE(o) / 2 ** 15;
      }
      return { rate, left };
    }
    at = body + size + (size % 2);
  }
  throw Error(`${path} holds no audio`);
}

test.describe('Ducking in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);

  test('the duck follows the kicks when their part changes, and through Undo and Redo', async ({ page }, info) => {
    const wav = info.outputPath('tone.wav');
    writeFileSync(wav, toneWav(20));
    expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject())).success).toBe(true);
    const sceneId = String((await tool(page, 'scene_create', { name: 'Verse' })).sceneId);
    await tool(page, 'scene_activate', { sceneId });
    const current = async () => (await page.evaluate(() => (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject())).project;
    await expect.poll(async () => (await current()).active_scene_id).toBe(sceneId);
    const beatSeconds = 60 / (await current()).tempo;

    const tone = (await panel(page, INSTRUMENTS, sceneId, 'createTrack', [{ name: 'Tone', role: 'pads' }]) as { id: string }).id;
    await panel(page, INSTRUMENTS, sceneId, 'setTrackInstrumentSampler', [tone, { name: 'Tone', zones: [{ samplePath: wav, rootKey: 60, minKey: 0, maxKey: 127 }] }]);
    await panel(page, INSTRUMENTS, sceneId, 'writeMidiClip', [tone, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 16, velocity: 100 }] }]);
    const kick = (await panel(page, DRUMS, sceneId, 'createTrack', [{ name: 'Kick', role: 'kick' }]) as { id: string }).id;
    const kicksAt = (beats: number[]) => panel(page, DRUMS, sceneId, 'writeMidiClip',
      [kick, { notes: beats.map(startBeat => ({ pitch: 36, startBeat, durationBeats: 0.25, velocity: 110 })) }]);

    /** The whole beats of the first 12 where the tone dips, in a fresh render. */
    const dips = async (): Promise<number[]> => {
      const { audio } = await tool(page, 'sas_render_preview', { sceneId, refresh: true, nonce: Math.random() });
      const { rate, left } = readWav(fileURLToPath((audio as { url: string }).url));
      const level = Array.from({ length: 12 }, (_, beat) => {
        const from = Math.round((beat + 0.05) * beatSeconds * rate);
        const n = Math.round(0.1 * beatSeconds * rate);
        let sum = 0;
        for (let i = from; i < from + n; i++) sum += left[i]! ** 2;
        return Math.sqrt(sum / n);
      });
      const full = Math.max(...level);
      expect(full, 'the tone is heard').toBeGreaterThan(0.01);
      return level.flatMap((v, beat) => v < full * 0.6 ? [beat] : []);
    };

    await kicksAt([1, 5, 9]);
    expect(await dips(), 'no duck yet').toEqual([]);
    await panel(page, INSTRUMENTS, sceneId, 'setPanelBusSidechain', [sceneId, 1, 'hard', 'kicks', '1/4']);
    expect(await dips(), 'set: at the kicks').toEqual([1, 5, 9]);

    await kicksAt([3, 7, 11]);
    await expect.poll(dips, { message: 'the kicks moved: the duck moves with them', timeout: 20_000 }).toEqual([3, 7, 11]);

    // Undo takes back the kicks and nothing else, so one more Redo is still there after the duck has followed.
    const undone = await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo());
    expect(undone, undone.error).toMatchObject({ ok: true });
    await expect.poll(dips, { message: 'one Undo: the old kicks', timeout: 20_000 }).toEqual([1, 5, 9]);
    const redone = await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.redo());
    expect(redone, redone.error).toMatchObject({ ok: true });
    await expect.poll(dips, { message: 'one Redo: the new kicks', timeout: 20_000 }).toEqual([3, 7, 11]);
  });

  test('after an Undo of the duck\'s source and length, the panel shows the ones that are back', async ({ page }) => {
    expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject())).success).toBe(true);
    const sceneId = String((await tool(page, 'scene_create', { name: 'Verse' })).sceneId);
    await tool(page, 'scene_activate', { sceneId });
    await panel(page, INSTRUMENTS, sceneId, 'createTrack', [{ name: 'Tone', role: 'pads' }]);
    const shown = async () => {
      const { source, length } = await panel(page, INSTRUMENTS, sceneId, 'getPanelBusSidechain', [sceneId]) as { source: string; length: string };
      return [source, length];
    };
    await panel(page, INSTRUMENTS, sceneId, 'setPanelBusSidechain', [sceneId, 0.6, 'hard', 'kicks', '1/4']);
    // Two edits of the user, not one: longer apart than the time in which edits join one Undo step.
    await page.waitForTimeout(2000);
    await panel(page, INSTRUMENTS, sceneId, 'setPanelBusSidechain', [sceneId, 0.6, 'hard', 'four-floor', '1/2']);
    expect(await shown()).toEqual(['four-floor', '1/2']);
    const undone = await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo());
    expect(undone, undone.error).toMatchObject({ ok: true });
    await expect.poll(shown).toEqual(['kicks', '1/4']);
    const redone = await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.redo());
    expect(redone, redone.error).toMatchObject({ ok: true });
    await expect.poll(shown).toEqual(['four-floor', '1/2']);
  });
});
