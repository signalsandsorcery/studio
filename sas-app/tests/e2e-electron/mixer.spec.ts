import { writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { apiReady } from '../flows/studio-page';
import { exerciseMixer, heard } from '../flows/mixer';

/*
 * The volume controls on Desktop, heard at the master output through the real IPC and the real engine. The steps and
 * assertions are the shared flow (tests/flows/mixer.ts). This file makes the sound: a tone file in the sampler, since a
 * blank profile has no instrument.
 */

type Result = { success: boolean; changes?: Record<string, unknown>; error?: string; message?: string };
type Studio = { electronAPI: {
  binding: { newProject(): Promise<{ success: boolean }> };
  projectBinding: { getCurrentProject(): Promise<{ project: { active_scene_id: string | null } }> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId: string): Promise<unknown> };
  tools: { execute(method: string, params: Record<string, unknown>): Promise<{ error?: string; result?: Result }> };
  masterMonitor: { getLevels(): Promise<{ leftDb: number; rightDb: number; active: boolean }> };
  undo: { undo(): Promise<{ ok: boolean; error?: string }> };
} };
const RATE = 48_000;

async function tool(page: Page, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const reply = await page.evaluate(([m, p]) => (window as unknown as Studio).electronAPI.tools.execute(m, p), [method, params] as const);
  expect(reply.result?.success, `${method}: ${reply.result?.error ?? reply.error ?? 'refused'}`).toBe(true);
  return reply.result?.changes ?? {};
}

async function panel(page: Page, plugin: string, sceneId: string, method: string, ...args: unknown[]): Promise<unknown> {
  const reply = await page.evaluate(([p, m, a, s]) => (window as unknown as Studio).electronAPI.pluginHost.invoke(p, m, a, s),
    [plugin, method, args, sceneId] as const);
  expect(JSON.stringify(reply ?? null), method).not.toContain('__sasPluginError');
  return reply;
}

/** A steady sine, longer than the scene: a mono 16-bit WAV. */
function tone(hertz: number, amplitude: number): Buffer {
  const frames = RATE * 20;
  const b = Buffer.alloc(44 + frames * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + frames * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) b.writeInt16LE(Math.round(32767 * amplitude * Math.sin((2 * Math.PI * hertz * i) / RATE)), 44 + i * 2);
  return b;
}

const PARTS = [['synth', 480, 0.1], ['bass', 120, 0.025]] as const;

/** A new project with one described scene and the given parts, each a steady tone; quiet enough that +6 dB does not clip. */
async function compose(page: Page, fileFor: (name: string) => string, parts: ReadonlyArray<(typeof PARTS)[number]>): Promise<{ sceneId: string; ids: string[] }> {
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

const master = async (page: Page): Promise<number> => {
  const { leftDb, rightDb } = await page.evaluate(() => (window as unknown as Studio).electronAPI.masterMonitor.getLevels());
  return Math.max(leftDb, rightDb);
};

test.describe('The mixer in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(180_000);

  test('a track slider, a panel strip and the scene fader change the sound, and Undo gives it back', async ({ page }, info) => {
    await exerciseMixer(page, {
      compose: () => compose(page, name => info.outputPath(name), PARTS),
      master: () => master(page),
      undo: async () => {
        const undone = await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo());
        expect(undone, undone.error).toMatchObject({ ok: true });
      },
    });
  });

  test('a track slider sounds as loud as its label says: 0.75 is 0 dB, 1.0 is +6 dB, and the bottom is silence', async ({ page }, info) => {
    const { sceneId, ids } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await tool(page, 'dsl_play', {});
    await expect.poll(() => master(page), { timeout: 15_000 }).toBeGreaterThan(-40);
    const at = async (slider: number): Promise<number> => {
      await panel(page, '@signalsandsorcery/synth-generator', sceneId, 'setTrackVolume', ids[0], slider);
      return heard(page, { master: () => master(page) });
    };
    const unity = await at(0.75);
    const measured: Record<string, number> = {};
    for (const slider of [1, 0.5, 0.2]) measured[slider] = await at(slider) - unity;
    console.log('MEASURED', JSON.stringify({ unity, ...measured }));
    for (const [slider, db] of [[1, 6], [0.5, -8.46], [0.2, -27.56]] as const) {
      expect(Math.abs(measured[slider]! - db), `slider ${slider}: ${measured[slider]} dB, the label says ${db} dB`).toBeLessThan(0.5);
    }
    const bottom = await at(0);
    console.log('MEASURED bottom', bottom);
    expect(bottom, 'the bottom of the slider').toBeLessThan(-80);
  });
});
