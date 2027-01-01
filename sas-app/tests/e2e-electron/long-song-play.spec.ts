import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { project } from '../flows/studio-page';
import { engine } from './engine-call';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, compose, panel, PARTS, pitchOf, readWav, tool } from './tones';

/** The first Play of a long song: every layer of it is still to be rendered. */

const SCENES = 60;
type Seen = { sound: number; words: string[]; levels: [at: number, db: number][] };
type Api = { electronAPI: {
  arrangement: { getPosition(): Promise<{ data: { positionSeconds: number; playing: boolean } | null }>; seek(seconds: number): Promise<unknown>; stop(rewind: boolean): Promise<unknown> };
  projectBinding: { deleteScene(id: string): Promise<{ success: boolean }> };
  masterMonitor: { getLevels(): Promise<{ leftDb: number; rightDb: number }> };
} };

/** Presses Play and follows the song for so long (after a jump: from there), or to a place in it, or to its end: when it is first heard, what the page says, how loud it is where. */
const playAndFollow = (page: Page, ms: number, { jump, to = Infinity }: { jump?: number; to?: number } = {}): Promise<Seen> => page.evaluate(async ({ time, jump, to }) => {
  const { arrangement, masterMonitor } = (window as unknown as Api).electronAPI;
  const seen: Seen = { sound: 0, words: [], levels: [] };
  const from = performance.now();
  let until = from + time;
  document.querySelector<HTMLElement>('[data-testid="arrangement-play"]')!.click();
  while (performance.now() < until) {
    const { leftDb, rightDb } = await masterMonitor.getLevels();
    const db = Math.max(leftDb, rightDb), at = (await arrangement.getPosition()).data;
    if (!seen.sound && db > -50) {
      seen.sound = performance.now() - from;
      if (jump !== undefined) {
        await arrangement.seek(jump);
        until = performance.now() + time;
      }
    }
    if (at?.playing) seen.levels.push([at.positionSeconds, db]);
    if (at?.playing ? at.positionSeconds > to : seen.levels.length > 0) break;
    for (const one of document.querySelectorAll('[role="status"], [role="alert"]')) {
      const text = one.textContent!.trim();
      if (text && !seen.words.some((had) => had.endsWith(text))) seen.words.push(`${Math.round(performance.now() - from)} ${text}`);
    }
    await new Promise((next) => setTimeout(next, 20));
  }
  return seen;
}, { time: ms, jump, to });

/** What the four layers of a scene read together, in dB; without one of the two soft ones it is 1 dB less. */
const WHOLE = -16.4;

/** The quarter seconds of this stretch in which less than a whole scene is heard. One reading of -120 only says that the meter has nothing new. */
function thinAt({ levels }: Seen, from: number, to: number, whole = WHOLE): number[] {
  const loudest = new Map(Array.from({ length: Math.round((to - from) * 4) }, (_, i) => [Math.round(from * 4) + i, -120]));
  for (const [at, db] of levels) {
    const quarter = Math.floor(at * 4);
    if (loudest.has(quarter)) loudest.set(quarter, Math.max(loudest.get(quarter)!, db));
  }
  return [...loudest].filter(([, db]) => db < whole - 0.5).map(([quarter]) => quarter / 4);
}

/** So many scenes like this one, and nothing else, in the Arranger. */
async function arrange(page: Page, sceneId: string, scenes = SCENES, before?: () => Promise<void>): Promise<void> {
  for (const { id } of (await project(page)).scenes) {
    if (id !== sceneId) expect(await page.evaluate(scene => (window as unknown as Api).electronAPI.projectBinding.deleteScene(scene), id)).toMatchObject({ success: true });
  }
  while ((await project(page)).scenes.length < scenes) await tool(page, 'scene_duplicate', { sceneId, nonce: Math.random() });
  expect((await project(page) as unknown as { tracks: unknown[] }).tracks).toHaveLength(scenes * 4);
  await before?.();
  await page.getByRole('button', { name: 'Show arranger' }).click();
  await page.getByTestId('arrangement-start').click();
  await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
  await expect(page.getByTestId('arrangement-play')).toBeEnabled();
}

/** Notes, on the line from the app to the engine, the scenes that are rendered; holds back the renders of one of them. */
const watchTheLine = (app: ElectronApplication): Promise<void> => app.evaluate(() => {
  const { Socket } = (process as any).getBuiltinModule('net');
  const line = (globalThis as any).line = { asked: [] as string[], held: '', waiting: [] as (() => void)[] };
  const write = Socket.prototype.write;
  Socket.prototype.write = function (this: any, data: unknown, ...rest: unknown[]) {
    const send = () => write.call(this, data, ...rest);
    if (this.remotePort !== Number(process.env.SAS_AUDIO_ENGINE_PORT) || typeof data !== 'string') return send();
    const { method, params } = JSON.parse(data);
    if (method !== 'scene.renderOnly') return send();
    line.asked.push(params.sceneId);
    if (params.sceneId !== line.held) return send();
    line.waiting.push(send);
    return true;
  };
});
const asked = (app: ElectronApplication): Promise<string[]> => app.evaluate(() => (globalThis as any).line.asked);
/** Holds the renders of this scene back; without one, lets go of what was held. */
const hold = (app: ElectronApplication, sceneId = ''): Promise<number> => app.evaluate((_, scene) => {
  const line = (globalThis as any).line;
  line.held = scene;
  const waiting = scene ? [] : line.waiting.splice(0);
  for (const send of waiting) send();
  return scene ? line.waiting.length : waiting.length;
}, sceneId);

test.describe('A long song in the Arranger, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(175_000);

  test('the first Play begins with its first scenes, and every scene is there when the song gets to it', async ({ page }, info) => {
    const { sceneId, ids } = await compose(page, name => info.outputPath(name), [...PARTS, ...PARTS]);
    // A bar is one second, and a scene has one.
    await tool(page, 'dsl_set_tempo', { bpm: 240 });
    await tool(page, 'scene_set_bars', { sceneId, barLength: 1 });
    for (const [i, id] of ids.entries()) {
      await panel(page, `@signalsandsorcery/${PARTS[i % 2]![0]}-generator`, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 4, velocity: 100 }] });
    }
    await arrange(page, sceneId);
    const seen = await playAndFollow(page, 80_000);
    const { stemsLoading, missingStems, lengthSeconds } = await engine('arrangement.getState');
    const quiet = thinAt(seen, 0.25, SCENES - 0.25);
    console.log('MEASURED', JSON.stringify({ sound: Math.round(seen.sound), words: seen.words, quiet, read: seen.levels.length, last: seen.levels.at(-1), stemsLoading, missing: missingStems.length, lengthSeconds }));
    expect(lengthSeconds).toBeCloseTo(SCENES, 0);
    expect(seen.levels.at(-1)![0], 'the song was followed to its end').toBeGreaterThan(SCENES - 1);
    expect(quiet, 'where a layer is missing in the song').toEqual([]);
    expect(missingStems).toEqual([]);
    expect(seen.sound, 'ms from Play to the first sound').toBeLessThan(3_000);
  });

  test('a jump to the last scene, right after the first Play, is heard as soon as that scene is there', async ({ page }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), [...PARTS, ...PARTS]);
    await arrange(page, sceneId);
    const seen = await playAndFollow(page, 4_000, { jump: SCENES * 8 - 6 });
    const landed = SCENES * 8 - 6, quiet = thinAt(seen, landed, landed + 3);
    console.log('MEASURED jump', JSON.stringify({ sound: Math.round(seen.sound), words: seen.words, quiet, last: seen.levels.at(-1) }));
    expect(seen.levels.at(-1)![0], 'it plays there').toBeGreaterThan(landed + 3);
    // Windows syncs three files of 3 MB for each of the four layers, one after the other, at 50 to 57 ms a file (measured).
    const allowed = process.platform === 'win32' ? 2.5 : 1;
    expect(quiet.filter(at => at >= landed + allowed), 'where a layer of the last scene is missing').toEqual([]);
  });

  test('layers that take long: Play waits for its first scene, Stop and Play again does not, and an edit and the export have the whole song', async ({ page, electronApp }, info) => {
    const [scenes, seconds] = [6, 64];
    const { sceneId } = await compose(page, name => info.outputPath(name), [...PARTS, ...PARTS]);
    await tool(page, 'dsl_set_tempo', { bpm: 60 });
    await tool(page, 'scene_set_bars', { sceneId, barLength: seconds / 4 });
    await arrange(page, sceneId, scenes);
    const first = await playAndFollow(page, 30_000, { to: 3 });
    await page.evaluate(() => (window as unknown as Api).electronAPI.arrangement.stop(true));
    const again = await playAndFollow(page, 5_000, { to: 1.5 });
    const last = (await project(page)).scenes.at(-1)!.id;
    const synth = `@signalsandsorcery/${PARTS[0][0]}-generator`;
    const tracks = await panel(page, synth, last, 'getPluginTracks') as { id: string }[];
    for (const { id } of tracks) await panel(page, synth, last, 'writeMidiClip', id, { notes: [{ pitch: 72, startBeat: 0, durationBeats: 16, velocity: 100 }] });
    await page.evaluate(() => (window as unknown as Api).electronAPI.arrangement.stop(true));
    await allow(electronApp);
    const folder = info.outputPath('out');
    mkdirSync(folder);
    const asked = await tool(page, 'arrangement_export', { outputs: ['mix'], path: folder, name: 'Slow' });
    await tool(page, 'wait_for_job', { jobId: asked.jobId, timeoutSeconds: 100 });
    const mix = join(folder, readdirSync(folder, { recursive: true }).map(String).find(name => name.endsWith('.wav'))!);
    const pitches = Array.from({ length: scenes }, (_, i) => Math.round(pitchOf(mix, i * seconds + 8)));
    console.log('MEASURED slow', JSON.stringify({ sound: Math.round(first.sound), words: first.words, quiet: thinAt(first, 0, 2), began: first.levels[0], again: Math.round(again.sound), quietAgain: thinAt(again, 0.25, 1), pitches }));
    expect(thinAt(first, 0, 2), 'where a layer of the first scene is missing').toEqual([]);
    expect(thinAt(again, 0.25, 1), 'the same after Stop and Play').toEqual([]);
    expect(again.sound, 'ms from the second Play to its sound').toBeLessThan(1_000);
    expect(pitches, 'what the file has in each scene').toEqual([480, 480, 480, 480, 480, 960]);
  });

  test('layers that do not all fit into the memory: every one is heard, also in the last scene, and the file has them all', async ({ page, electronApp }, info) => {
    // Seven scenes of 128 seconds with four layers each: 1.28 GiB, and no computer keeps more than 1 GiB for sound. The
    // engine plays from the disk what does not fit.
    const [scenes, seconds] = [7, 128];
    const { sceneId } = await compose(page, name => info.outputPath(name), [...PARTS, ...PARTS]);
    await tool(page, 'dsl_set_tempo', { bpm: 60 });
    await tool(page, 'scene_set_bars', { sceneId, barLength: seconds / 4 });
    await arrange(page, sceneId, scenes, async () => {
      // Layers that sound the same are kept once, so each has its own pitch: in every scene the same chord, a semitone higher.
      for (const [i, { id: scene }] of (await project(page)).scenes.entries()) {
        for (const [p, [name]] of PARTS.entries()) {
          const own = await panel(page, `@signalsandsorcery/${name}-generator`, scene, 'getPluginTracks') as { id: string }[];
          expect(own).toHaveLength(2);
          for (const [k, { id }] of own.entries()) {
            await panel(page, `@signalsandsorcery/${name}-generator`, scene, 'writeMidiClip', id, { notes: [{ pitch: 55 + i + [0, 4, 7, 11][2 * p + k]!, startBeat: 0, durationBeats: 16, velocity: 100 }] });
          }
        }
      }
    });
    const stop = () => page.evaluate(() => (window as unknown as Api).electronAPI.arrangement.stop(true));
    const first = await playAndFollow(page, 30_000, { to: 4 });
    await expect.poll(async () => {
      const { stemsLoading, missingStems } = await engine('arrangement.getState');
      return { stemsLoading, missing: missingStems.map((one: { cause?: string }) => one.cause) };
    }, { timeout: 60_000, message: 'every layer is rendered and read, and none is left out' }).toEqual({ stemsLoading: false, missing: [] });
    await stop();
    const landed = (scenes - 1) * seconds + 4;
    const last = await playAndFollow(page, 20_000, { jump: landed, to: landed + 4 });
    await stop();
    /** The loudest of the three seconds from there on. */
    const heard = ({ levels }: Seen, from: number): number => Math.max(-120, ...levels.filter(([at]) => at >= from && at < from + 3).map(([, db]) => db));
    const { warnings } = await tool(page, 'arrangement_status', {});
    await allow(electronApp);
    const folder = info.outputPath('out');
    mkdirSync(folder);
    const job = await tool(page, 'arrangement_export', { outputs: ['mix'], path: folder, name: 'Long' });
    const done = await tool(page, 'wait_for_job', { jobId: job.jobId, timeoutSeconds: 100 });
    const mix = readdirSync(folder, { recursive: true }).map(String).find(name => name.endsWith('.wav'));
    console.log('MEASURED more than the memory', JSON.stringify({ first: heard(first, 1), last: heard(last, landed + 1), warnings, status: done.status }));
    expect(((warnings ?? []) as string[]).join(' '), 'nothing is called silent').not.toMatch(/silent/);
    expect(heard(first, 1), 'the first scene is heard').toBeGreaterThan(-30);
    expect(Math.abs(heard(last, landed + 1) - heard(first, 1)), 'the last scene is as loud as the first: one soft layer less is 1 dB').toBeLessThan(0.5);
    expect(mix, 'the file').toBeTruthy();
    const { rate, left } = readWav(join(folder, mix!));
    /** The level of one second in each scene, in dB. */
    const levels = Array.from({ length: scenes }, (_, i) => {
      const second = left.subarray(rate * (i * seconds + 8), rate * (i * seconds + 9));
      return 10 * Math.log10(second.reduce((sum, v) => sum + v * v, 0) / rate);
    });
    expect(levels, 'every scene is as loud as the first, which has all its layers').toEqual(Array.from({ length: scenes }, () => expect.closeTo(levels[0]!, 1)));
    expect(levels[0], 'and that is not silence').toBeGreaterThan(-30);
  });

  test('an edit in the last scene, which is not made yet: its new notes are in the song and in the file, the old ones never', async ({ page, electronApp }, info) => {
    const [scenes, seconds] = [6, 16];
    const { sceneId } = await compose(page, name => info.outputPath(name), [...PARTS, ...PARTS]);
    await tool(page, 'dsl_set_tempo', { bpm: 60 });
    await watchTheLine(electronApp);
    // The song is made with its last scene held back.
    await arrange(page, sceneId, scenes, async () => { await hold(electronApp, (await project(page)).scenes.at(-1)!.id); });
    const last = (await project(page)).scenes.at(-1)!.id;
    const first = await playAndFollow(page, 20_000, { to: 3 });
    await expect.poll(async () => (await asked(electronApp)).filter(one => one === last).length).toBeGreaterThan(0);
    const synth = `@signalsandsorcery/${PARTS[0][0]}-generator`;
    // The old note fills the scene; the new one is an octave higher and ends in the middle.
    for (const { id } of await panel(page, synth, last, 'getPluginTracks') as { id: string }[]) {
      await panel(page, synth, last, 'writeMidiClip', id, { notes: [{ pitch: 72, startBeat: 0, durationBeats: 8, velocity: 100 }] });
    }
    const { missingStems } = await engine('arrangement.getState');
    expect(missingStems, 'no layer of it was made before the edit').toHaveLength(4);
    expect(await hold(electronApp), 'one was asked for').toBeGreaterThan(0);
    await expect.poll(async () => (await engine('arrangement.getState')).missingStems.length, { timeout: 20_000 }).toBe(0);
    await page.waitForTimeout(1_000);
    await page.evaluate(() => (window as unknown as Api).electronAPI.arrangement.stop(true));
    const start = (scenes - 1) * seconds;
    const live = await playAndFollow(page, 20_000, { jump: start + 1, to: start + 12 });
    const [sounds, rests] = [thinAt(live, start + 2, start + 7), thinAt(live, start + 10, start + 12, -30)];
    await page.evaluate(() => (window as unknown as Api).electronAPI.arrangement.stop(true));
    await allow(electronApp);
    const folder = info.outputPath('out');
    mkdirSync(folder);
    const job = await tool(page, 'arrangement_export', { outputs: ['mix'], path: folder, name: 'Edited' });
    await tool(page, 'wait_for_job', { jobId: job.jobId, timeoutSeconds: 60 });
    const mix = join(folder, readdirSync(folder, { recursive: true }).map(String).find(name => name.endsWith('.wav'))!);
    const pitches = [start - 8, start + 4].map(at => Math.round(pitchOf(mix, at)));
    console.log('MEASURED edit', JSON.stringify({ sound: Math.round(first.sound), thin: thinAt(first, 0, 2), sounds, rests: rests.length, pitches }));
    expect(thinAt(first, 0, 2), 'where a layer of the first scene is missing').toEqual([]);
    expect(sounds, 'where the new note is missing').toEqual([]);
    expect(rests, 'after the new note only the soft layers are heard').toHaveLength(0);
    const after = live.levels.filter(([at]) => at > start + 10).map(([, db]) => db);
    expect(Math.max(...after), 'and not the old one').toBeLessThan(WHOLE - 8);
    expect(pitches).toEqual([480, 960]);
  });
});
