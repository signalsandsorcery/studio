import { readFileSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect } from './fixtures/electron-fixture';
import { apiReady } from '../flows/studio-page';

/** Steady tones on Desktop, through the real IPC and the real engine: a tone file in the sampler, since a blank profile has no instrument. */

type Result = { success: boolean; changes?: Record<string, unknown>; error?: string; message?: string };
export type Studio = { electronAPI: {
  binding: { newProject(): Promise<{ success: boolean }> };
  projectBinding: { getCurrentProject(): Promise<{ project: { active_scene_id: string | null; path: string } }> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId: string): Promise<unknown> };
  tools: { execute(method: string, params: Record<string, unknown>): Promise<{ error?: string; result?: Result }> };
  masterMonitor: { getLevels(): Promise<{ leftDb: number; rightDb: number; active: boolean }> };
  undo: { undo(): Promise<{ ok: boolean; label?: string; error?: string }> };
} };
const RATE = 48_000;

export async function tool(page: Page, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const reply = await page.evaluate(([m, p]) => (window as unknown as Studio).electronAPI.tools.execute(m, p), [method, params] as const);
  expect(reply.result?.success, `${method}: ${reply.result?.error ?? reply.error ?? 'refused'}`).toBe(true);
  return reply.result?.changes ?? {};
}

export async function panel(page: Page, plugin: string, sceneId: string, method: string, ...args: unknown[]): Promise<unknown> {
  const reply = await page.evaluate(([p, m, a, s]) => (window as unknown as Studio).electronAPI.pluginHost.invoke(p, m, a, s),
    [plugin, method, args, sceneId] as const);
  expect(JSON.stringify(reply ?? null), method).not.toContain('__sasPluginError');
  return reply;
}

/** A steady sine, longer than the scene: a mono 16-bit WAV. */
export function tone(hertz: number, amplitude: number): Buffer {
  const frames = RATE * 20;
  const b = Buffer.alloc(44 + frames * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + frames * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) b.writeInt16LE(Math.round(32767 * amplitude * Math.sin((2 * Math.PI * hertz * i) / RATE)), 44 + i * 2);
  return b;
}

export const PARTS = [['synth', 480, 0.1], ['bass', 120, 0.025]] as const;

/** A new project with one described scene and the given parts, each a steady tone; quiet enough that +6 dB does not clip. */
export async function compose(page: Page, fileFor: (name: string) => string, parts: ReadonlyArray<(typeof PARTS)[number]>): Promise<{ sceneId: string; ids: string[] }> {
  expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject())).success).toBe(true);
  const sceneId = String((await tool(page, 'scene_create', { name: 'Mix' })).sceneId);
  await tool(page, 'scene_activate', { sceneId });
  await expect.poll(async () => (await page.evaluate(() => (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject())).project.active_scene_id).toBe(sceneId);
  await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C - F - G - C', genre: 'house' });
  const ids: string[] = [];
  for (const [name, hertz, amplitude] of parts) {
    const plugin = `@signalsandsorcery/${name}-generator`;
    const file = fileFor(`${name}.wav`);
    writeFileSync(file, tone(hertz, amplitude));
    const { id } = await panel(page, plugin, sceneId, 'createTrack', { name, role: 'pads' }) as { id: string };
    await panel(page, plugin, sceneId, 'setTrackInstrumentSampler', id, { name, zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127 }] });
    await panel(page, plugin, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 16, velocity: 100 }] });
    ids.push(id);
  }
  // A project that was just made opens its Contract section half a second later, over the panel a flow has opened.
  await page.reload();
  await apiReady(page);
  return { sceneId, ids };
}

export const master = async (page: Page): Promise<number> => {
  const { leftDb, rightDb } = await page.evaluate(() => (window as unknown as Studio).electronAPI.masterMonitor.getLevels());
  return Math.max(leftDb, rightDb);
};

/** The left channel of a WAV file (16 or 24-bit whole numbers, or 32-bit float). */
export function readWav(path: string): { rate: number; left: Float64Array } {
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

/** The pitch of a rendered tone, from the zero crossings of the second that starts 0.2 s after `start` (left channel). */
export function pitchOf(path: string, start = 0): number {
  const { rate, left } = readWav(path);
  const from = Math.round(rate * (start + 0.2));
  const heard = left.subarray(from - 1, from + rate);
  expect(heard.reduce((peak, v) => Math.max(peak, Math.abs(v)), 0), 'the track is heard').toBeGreaterThan(0.01);
  return heard.reduce((rises, v, n) => rises + (n > 0 && heard[n - 1]! < 0 && v >= 0 ? 1 : 0), 0);
}
