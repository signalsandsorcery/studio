import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect } from './fixtures/electron-fixture';
import { needsRecording } from './this-computer';
import { apiReady, project } from '../flows/studio-page';
import { FlacFileWriter } from '../../src/main/services/arranger/flac-encoder';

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
type Phase = { electronAPI: { deck: { getPhase(id: string): Promise<{ data?: { phase: number } }> } } };
const RATE = 48_000;

export async function tool(page: Page, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const reply = await page.evaluate(([m, p]) => (window as unknown as Studio).electronAPI.tools.execute(m, p), [method, params] as const);
  expect(reply.result?.success, `${method}: ${reply.result?.error ?? reply.error ?? 'refused'}`).toBe(true);
  return reply.result?.changes ?? {};
}

/** A tool that answers with a job, waited for until the job is done. */
export async function settled(page: Page, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const started = await tool(page, method, params);
  if (typeof started.jobId !== 'string') return started;
  for (let round = 0; round < 6; round++) {
    const job = await tool(page, 'wait_for_job', { jobId: started.jobId, timeoutSeconds: 25 });
    if (job.status === 'running' || job.status === 'queued') continue;
    expect(job.status, `${method} job: ${String(job.error ?? '')}`).toBe('completed');
    const result = job.result as { success?: boolean; error?: string; changes?: Record<string, unknown> } | undefined;
    expect(result?.success ?? true, `${method} job result: ${result?.error ?? ''}`).toBe(true);
    return result?.changes ?? {};
  }
  throw Error(`${method} job ${started.jobId} did not finish in 150 s`);
}

export async function panel(page: Page, plugin: string, sceneId: string, method: string, ...args: unknown[]): Promise<unknown> {
  const reply = await page.evaluate(([p, m, a, s]) => (window as unknown as Studio).electronAPI.pluginHost.invoke(p, m, a, s),
    [plugin, method, args, sceneId] as const);
  expect(JSON.stringify(reply ?? null), method).not.toContain('__sasPluginError');
  return reply;
}

/** The Recorder on, with the engine's own simulated input chosen as in Settings (engine-profile.ts says how it is asked for). */
export const recordTheEngine = async (page: Page): Promise<void> => {
  needsRecording();
  const answers = await page.evaluate(async () => {
    const api = (window as unknown as { electronAPI: {
      pluginManager: { setEnabled(id: string, on: boolean): Promise<{ success: boolean }> };
      audioDevice: { setInput(id: string): Promise<{ success: boolean; error?: string }> };
    } }).electronAPI;
    return [await api.pluginManager.setEnabled('@signalsandsorcery/recorder', true), await api.audioDevice.setInput('simulated-input')];
  });
  for (const answer of answers) expect(answer, JSON.stringify(answers)).toMatchObject({ success: true });
};

/** An entry of the menu bar, chosen with the mouse: the page sees no key. */
export const choose = (app: ElectronApplication, label: string): Promise<void> => app.evaluate(({ BrowserWindow, Menu }, label) => {
  const item = Menu.getApplicationMenu()!.items.flatMap(menu => menu.submenu?.items ?? []).find(item => item.label === label);
  if (!item?.enabled) throw Error(`${label}: ${item ? 'cannot be chosen' : 'is not in the menu'}`);
  const window = BrowserWindow.getAllWindows()[0]!;
  item.click({}, window, window.webContents);
}, label);

/** Deleting, and writing outside the project, ask first, in a native sheet that no test can press: only that call is answered here. */
export const allow = (app: ElectronApplication): Promise<void> => app.evaluate(({ dialog }) => {
  dialog.showMessageBox = (async (...args: unknown[]) => {
    const buttons = ((args.length > 1 ? args[1] : args[0]) as { buttons?: string[] }).buttons ?? [];
    return { response: buttons.findIndex((name) => name === 'Allow' || name === 'OK'), checkboxChecked: false };
  }) as typeof dialog.showMessageBox;
});

/** A steady sine, longer than the scene: a mono 16-bit WAV. */
export function tone(hertz: number, amplitude: number, seconds = 20): Buffer {
  const frames = RATE * seconds;
  const b = Buffer.alloc(44 + frames * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + frames * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) b.writeInt16LE(Math.round(32767 * amplitude * Math.sin((2 * Math.PI * hertz * i) / RATE)), 44 + i * 2);
  return b;
}

/** A steady tone on one side only, or on both: a stereo 16-bit WAV. */
export function sideWav(seconds: number, left: number, right: number): Buffer {
  const frames = Math.round(RATE * seconds);
  const b = Buffer.alloc(44 + frames * 4);
  b.write('RIFF', 0); b.writeUInt32LE(36 + frames * 4, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
  b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(frames * 4, 40);
  for (let i = 0; i < frames; i++) {
    const s = 32767 * Math.sin((2 * Math.PI * 480 * i) / RATE);
    b.writeInt16LE(Math.round(s * left), 44 + i * 4);
    b.writeInt16LE(Math.round(s * right), 46 + i * 4);
  }
  return b;
}

/** The loudest of each side in each quarter of the scene's loop, over two passes, in dB. */
export const quarters = (page: Page, seconds: number) => page.evaluate(async time => {
  const { masterMonitor, deck } = (window as unknown as Studio & Phase).electronAPI;
  const out = Array.from({ length: 4 }, () => ({ left: -120, right: -120 }));
  await new Promise(resolve => setTimeout(resolve, 1000));
  for (const end = performance.now() + time; performance.now() < end; await new Promise(resolve => setTimeout(resolve, 25))) {
    const phase = (await deck.getPhase('loop-a')).data?.phase ?? 0;
    // The first half of a quarter still holds the peak of the one before it.
    if ((phase * 4) % 1 < 0.5) continue;
    const { leftDb, rightDb } = await masterMonitor.getLevels();
    const quarter = out[Math.min(3, Math.floor(phase * 4))]!;
    quarter.left = Math.max(quarter.left, leftDb);
    quarter.right = Math.max(quarter.right, rightDb);
  }
  return out;
}, seconds * 2000);

/** The packs (of one kind) that earlier tests imported into this disposable profile go, so that a panel chooses from this test's sounds only. */
export const withoutOwnSounds = (page: Page, only?: 'drums' | 'instruments'): Promise<void> => page.evaluate(async only => {
  const { invoke } = (window as unknown as { electronAPI: { invoke(channel: string, ...args: unknown[]): Promise<{ packs?: { packId: string; kind: string }[] }> } }).electronAPI;
  for (const { packId, kind } of (await invoke('user-samples:list-packs')).packs ?? []) if (!only || kind === only) await invoke('user-samples:remove-pack', packId);
}, only);

/** Four tones in a folder become a library, as from Import Drums or Import Instruments. */
export async function ownLibrary(page: Page, folder: string, kind: 'drums' | 'instruments'): Promise<void> {
  // What an earlier test has left: a category with one sound in it gives the dice nothing to choose from.
  await withoutOwnSounds(page, kind);
  const role = kind === 'drums' ? 'Kicks' : 'Keys';
  const own = Math.random(); // less than a hertz: a file that is there already is not imported again
  mkdirSync(join(folder, role), { recursive: true });
  for (const [name, hertz] of [['High', 480], ['Bright', 360], ['Round', 240], ['Deep', 180]] as const) writeFileSync(join(folder, role, `${name} C4.wav`), tone(hertz + own, 0.1, 1));
  const { scanId, groups } = await tool(page, 'user_sample_scan', { sourcePath: folder, kind }) as unknown as { scanId: string; groups: { sourceFolder: string; suggestedRole: string }[] };
  await tool(page, 'user_sample_import', { scanId, packName: `Own ${kind}`, folderRoles: Object.fromEntries(groups.map((group) => [group.sourceFolder, group.suggestedRole])) });
}

export const PARTS = [['synth', 480, 0.1], ['bass', 120, 0.025]] as const;

/** A new project with one described scene and the given parts, each a steady tone; quiet enough that +6 dB does not clip. */
export async function compose(page: Page, fileFor: (name: string) => string, parts: ReadonlyArray<readonly ['synth' | 'bass', number, number]>): Promise<{ sceneId: string; ids: string[] }> {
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
  // A project that was just made opens its Chords section half a second later, over the panel a flow has opened.
  await page.reload();
  await apiReady(page);
  return { sceneId, ids };
}

export const master = async (page: Page): Promise<number> => {
  const { leftDb, rightDb } = await page.evaluate(() => (window as unknown as Studio).electronAPI.masterMonitor.getLevels());
  return Math.max(leftDb, rightDb);
};

/** Nothing is heard for half a second. One reading is not enough: -120 is also a meter with nothing new while it plays. */
export const silent = (page: Page, what?: string): Promise<void> => expect.poll(async () => {
  let loudest = -120;
  for (let i = 0; i < 10; i++) { loudest = Math.max(loudest, await master(page)); await page.waitForTimeout(50); }
  return loudest;
}, what).toBeLessThan(-60);

export const play = (page: Page): Promise<void> => page.getByTestId('deck-play-button').first().click();

/** Save, close and open the project again, with this scene on the deck. */
export async function reopen(page: Page, sceneId: string): Promise<void> {
  const { path } = await project(page) as unknown as { path: string };
  await tool(page, 'project_save', {});
  await tool(page, 'project_close', {});
  await tool(page, 'project_open', { path });
  await expect.poll(async () => (await project(page).catch(() => null) as { path?: string } | null)?.path).toBe(path);
  await tool(page, 'scene_activate', { sceneId });
}

export type Heard = { level: number; left: number; right: number; low: number; swing: number; quarters: number[] };
/**
 * The master output for a while, in dB. The levels are medians, so a note's attack does not count: the louder side,
 * each side, and each quarter of the loop (-120: not heard, or not reached). `low` is the level the output falls under
 * a tenth of the time (a reading of -120 while it plays is a meter with nothing new), `swing` how far the sides part.
 */
export const heard = (page: Page, seconds = 2): Promise<Heard> => page.evaluate(async time => {
  const { masterMonitor, deck } = (window as unknown as Studio & Phase).electronAPI;
  const at = (values: number[], part: number) => values.length ? [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * part)]! : -120;
  const all: number[] = [], left: number[] = [], right: number[] = [], quarters: number[][] = [[], [], [], []];
  let swing = 0;
  await new Promise(resolve => setTimeout(resolve, 1200));
  for (const end = performance.now() + time; performance.now() < end; await new Promise(resolve => setTimeout(resolve, 20))) {
    const [{ leftDb, rightDb }, phase] = await Promise.all([masterMonitor.getLevels(), deck.getPhase('loop-a')]);
    const louder = Math.max(leftDb, rightDb);
    all.push(louder); left.push(leftDb); right.push(rightDb);
    if (louder > -60) swing = Math.max(swing, Math.abs(leftDb - rightDb));
    const quarter = (phase.data?.phase ?? 0) * 4;
    if (quarter % 1 > 0.5 && quarter % 1 < 0.95) quarters[Math.min(3, Math.floor(quarter))]!.push(louder); // the first half still holds the quarter before
  }
  return { level: at(all, 0.5), left: at(left, 0.5), right: at(right, 0.5), low: at(all.filter(value => value > -119), 0.1), swing, quarters: quarters.map(values => at(values, 0.5)) };
}, seconds * 1000);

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

/** Two bars at 120 BPM of one tone, in a FLAC at a rate that is not the device's. */
export function flac(file: string, hertz: number): string {
  const rate = 44_100, frames = rate * 4, sound = new Float32Array(frames * 2);
  for (let n = 0; n < frames; n++) sound[n * 2] = sound[n * 2 + 1] = 0.2 * Math.sin((2 * Math.PI * hertz * n) / rate);
  const writer = new FlacFileWriter(file, { sampleRate: rate, channels: 2, totalFrames: frames });
  writer.write(sound);
  writer.close();
  return file;
}

/**
 * The song file of the last save is damaged, and so is the second copy the engine keeps of it: with that copy whole, the
 * engine puts the file back and there is nothing to tell. Answers what the damaged song file holds.
 */
export function damageLastSave(path: string): string {
  const { files } = JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8')) as { files: Record<string, { sha256: string }> };
  const song = join(path, 'project.json');
  const damaged = `${readFileSync(song, 'utf8')} `;
  for (const file of [song, join(path, '.commit/prev', files['project.json']!.sha256)]) if (existsSync(file)) writeFileSync(file, damaged);
  return damaged;
}

/** Two saves with different songs: the second one is the close's, since a save and a close without an edit between hold the same song. */
export async function twoSaves(page: Page, trackId: string): Promise<void> {
  await tool(page, 'dsl_track_rename', { trackId, name: 'Name of the older save' });
  await tool(page, 'project_save', { nonce: Math.random() });
  await tool(page, 'dsl_track_rename', { trackId, name: 'Name of the last save' });
}
