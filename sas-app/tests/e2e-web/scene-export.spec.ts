/** A scene exported from the Scenes list: the file is read back and measured. The rules are Desktop's (browserSceneExport.ts). */
import { readFile } from 'fs/promises';
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';
import { decodeSamples, parseWavHeader } from '../../src/shared/audio/loop-wav';

const BASS = '@signalsandsorcery/bass-generator';
const RATE = 48000;
type Lab = { electronAPI: {
  pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<unknown> };
  scene: { setLevel(scene: string, db: number): Promise<{ success: boolean }> };
  projectBinding: { getCurrentProject(): Promise<{ project: { bpm?: number } }> };
} };
const call = (page: Page, method: string, ...args: unknown[]): Promise<unknown> =>
  page.evaluate(([plugin, m, a]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(plugin, m, a), [BASS, method, args] as const);

/** The Scenes list folds away while another panel is open. */
async function pressExport(page: Page, sceneId: string): Promise<void> {
  const scenes = page.getByTestId('accordion-header-scenes');
  if ((await scenes.getAttribute('aria-expanded')) !== 'true') await scenes.click();
  await page.getByTestId(`vertical-scene-nav-export-audio-btn-${sceneId}`).click();
}

/** The file that `make` gives, read back; by default the one of the Scenes list's button. */
async function exported(page: Page, sceneId: string, make: () => Promise<unknown> = () => pressExport(page, sceneId)) {
  const saved = page.waitForEvent('download');
  const [download] = await Promise.all([saved, make()]);
  const wav = new Uint8Array(await readFile(await download.path()));
  const fmt = parseWavHeader(wav);
  const samples = decodeSamples(wav.subarray(fmt.dataStart, fmt.dataStart + fmt.dataSize), fmt);
  /** The level between two times, in dB. */
  const db = (from = 0, to = Infinity): number => {
    const part = samples.subarray(Math.round(from * RATE) * 2, Math.min(samples.length, Math.round(to * RATE) * 2));
    return 10 * Math.log10(part.reduce((sum, x) => sum + x * x, 0) / part.length);
  };
  return { name: download.suggestedFilename(), bytes: wav.byteLength, samples, fmt, frames: samples.length / 2, db, first: samples.findIndex((x) => Math.abs(x) > 0.02) / 2 };
}

test("scene-export: the Scenes list writes a WAV with the scene's bars, mix and level @web", async ({ page }) => {
  test.setTimeout(120_000);
  await bootstrapWorkstation(page);
  const { id, sceneId } = (await call(page, 'createTrack', { name: 'Low' })) as { id: string; sceneId: string };
  // One long note, so that what moves in the file is the mix.
  await call(page, 'writeMidiClip', id, { notes: [{ pitch: 40, velocity: 110, startBeat: 0, durationBeats: 16 }] });
  const beat = 60 / ((await page.evaluate(() => (window as unknown as Lab).electronAPI.projectBinding.getCurrentProject())).project.bpm ?? 120);

  const plain = await exported(page, sceneId);
  expect(plain.name).toMatch(/\.wav$/);
  expect(plain.fmt).toMatchObject({ audioFormat: 1, channels: 2, sampleRate: RATE, bitsPerSample: 24 });
  expect(plain.frames).toBe(Math.round(16 * beat * RATE));
  expect(Math.abs(plain.db() + 14), 'the level Desktop gives a file').toBeLessThan(0.5);

  await page.evaluate((scene) => (window as unknown as Lab).electronAPI.scene.setLevel(scene, -6), sceneId);
  expect(Math.abs((await exported(page, sceneId)).db() - plain.db() + 6), "the scene's level").toBeLessThan(0.1);
  await page.evaluate((scene) => (window as unknown as Lab).electronAPI.scene.setLevel(scene, 0), sceneId);

  // How much louder the end of a beat is than its start, over beats 4 to 8.
  const swing = ({ db }: { db(from: number, to: number): number }): number =>
    [4, 5, 6, 7].reduce((sum, b) => sum + db((b + 0.85) * beat, (b + 0.98) * beat) - db((b + 0.03) * beat, (b + 0.12) * beat), 0) / 4;
  await call(page, 'setPanelBusSidechain', sceneId, 1, 'hard', 'four-floor');
  expect(swing(await exported(page, sceneId)) - swing(plain), "the panel's ducking").toBeGreaterThan(6);
  await call(page, 'setPanelBusSidechain', sceneId, 0, 'hard', 'four-floor');

  await call(page, 'setTrackVolumeAutomation', id, [{ time: 0, db: 0 }, { time: 8 * beat, db: -24 }]);
  const faded = await exported(page, sceneId);
  const fall = (f: { db(from: number, to: number): number }): number => f.db(beat, 2 * beat) - f.db(14 * beat, 15 * beat);
  expect(fall(faded) - fall(plain), "the track's volume curve").toBeGreaterThan(12);
  await call(page, 'setTrackVolumeAutomation', id, []);

  // A compressor holds the sound back; the file still begins with the note.
  await call(page, 'loadPanelBusFx', sceneId, 'web-compressor');
  expect(Math.abs((await exported(page, sceneId)).first - plain.first), 'the start, in frames').toBeLessThan(48);
});

test('scene-export: a scene without notes says so and gives no file @web', async ({ page }) => {
  await bootstrapWorkstation(page);
  const { sceneId } = (await call(page, 'createTrack', { name: 'Low' })) as { sceneId: string };
  await pressExport(page, sceneId);
  await expect(page.getByText('This scene has nothing to hear yet.')).toBeVisible();
});

test("scene-export: an agent's export_audio makes the button's file and answers with what is in it @web", async ({ page }) => {
  await bootstrapWorkstation(page);
  const { id, sceneId } = (await call(page, 'createTrack', { name: 'Low' })) as { id: string; sceneId: string };
  await call(page, 'writeMidiClip', id, { notes: [{ pitch: 40, velocity: 110, startBeat: 0, durationBeats: 16 }] });
  const second = (await call(page, 'createTrack', { name: 'High' })) as { id: string };
  await call(page, 'writeMidiClip', second.id, { notes: [{ pitch: 52, velocity: 110, startBeat: 0, durationBeats: 1 }] });

  type Answer = { success: boolean; error?: string; changes: Record<string, number | string> };
  const tool = (params: Record<string, unknown>): Promise<Answer> => page.evaluate(([p]) => (window as unknown as Lab).electronAPI.pluginHost
    .invoke('@signalsandsorcery/chat-plugin', 'executeAppTool', ['export_audio', p]) as Promise<never>, [params] as const);
  const byAgent = async (params: Record<string, unknown>) => {
    let answer: Answer | undefined;
    const file = await exported(page, sceneId, async () => { answer = await tool(params); });
    return { file, answer: answer! };
  };
  const { file, answer } = await byAgent({ output: '~/Desktop/my take.wav' });
  expect(answer.success).toBe(true);
  expect(file.name).toBe(answer.changes.outputPath);
  expect(file.name).toMatch(/^my.take\.wav$/);
  expect(answer.changes).toMatchObject({ fileSizeBytes: file.bytes, sampleRate: RATE, bitDepth: 24, durationSeconds: file.frames / RATE });
  expect(Math.abs(Number(answer.changes.rmsDb) - file.db())).toBeLessThan(0.1);
  const peak = file.samples.reduce((max, x) => Math.max(max, Math.abs(x)), 0);
  expect(Math.abs(Number(answer.changes.peakDb) - 20 * Math.log10(peak))).toBeLessThan(0.1);

  /** The loudest difference between two files. */
  const apart = (a: ArrayLike<number>, b: ArrayLike<number>): number => Array.from(a).reduce((max, x, i) => Math.max(max, Math.abs(x - b[i])), 0);
  const pressed = await exported(page, sceneId);
  expect(pressed.samples.length).toBe(file.samples.length);
  expect(apart(pressed.samples, file.samples), "the button's file").toBeLessThan(0.001);
  const without = await byAgent({ output: 'low only', excludeTrackIds: [second.id] });
  expect(without.answer.changes.excludedTrackIds).toBe(1);
  expect(apart(without.file.samples, file.samples), 'the track left out').toBeGreaterThan(0.05);
  expect(await tool({ output: 'x', excludeTrackIds: [id, second.id] })).toMatchObject({ success: false, error: 'export_failed' });
});

test('scene-export: every panel\'s note begins on its beat in the file, whatever plays it @web', async ({ page }) => {
  await bootstrapWorkstation(page);
  const beat = 60 / ((await page.evaluate(() => (window as unknown as Lab).electronAPI.projectBinding.getCurrentProject())).project.bpm ?? 120);
  const beats = [0, 4, 8, 12];
  let last: { plugin: string; id: string } | undefined;
  for (const [plugin, pitch, options] of [
    [BASS, 40, { role: 'bass' }],
    ['@signalsandsorcery/synth-generator', 72, { role: 'lead', meta: { presetId: 'lead-bright-square' } }],
    ['@signalsandsorcery/instrument-generator', 60, { role: 'piano', meta: { presetId: 'lead-bright-square' } }], // its usual sound rises slowly
  ] as const) {
    const { id, sceneId } = await page.evaluate(async ([p, options, notes, before]) => {
      const { invoke } = (window as unknown as Lab).electronAPI.pluginHost;
      if (before) await invoke(before.plugin, 'deleteTrack', [before.id]);
      const track = (await invoke(p, 'createTrack', [{ name: 'One', ...options }])) as { id: string; sceneId: string };
      await invoke(p, 'writeMidiClip', [track.id, { notes }]);
      return track;
    }, [plugin, options, beats.map((startBeat) => ({ pitch, velocity: 110, startBeat, durationBeats: 1 })), last] as const);
    last = { plugin, id };
    const file = await exported(page, sceneId);
    expect(file.frames).toBe(Math.round(16 * beat * RATE));
    const peak = file.samples.reduce((max, x) => Math.max(max, Math.abs(x)), 0);
    const starts = beats.map((b) => {
      const at = Math.round(b * beat * RATE);
      const from = Math.max(0, at - RATE / 20);
      return file.samples.subarray(from * 2, (at + RATE / 5) * 2).findIndex((x) => Math.abs(x) > peak / 10) / 2 + from - at;
    });
    // Two milliseconds, the time a sound takes to rise; and the same on every beat.
    for (const start of starts) {
      expect(Math.abs(start), `${plugin}: frames from the beat, ${starts}`).toBeLessThan(96);
      expect(Math.abs(start - starts[0])).toBeLessThanOrEqual(2);
    }
  }
});
