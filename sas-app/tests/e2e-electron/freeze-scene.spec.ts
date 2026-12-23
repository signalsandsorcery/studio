import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { apiReady, project } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { engine } from './engine-call';
import { compose, heard, panel, PARTS, play, settled, tone, tool, type Studio } from './tones';

/** A scene frozen and unfrozen on Desktop, and an app that is ended by force in the middle of a freeze: what is heard, before and after. */

/** Which tracks are frozen, as the panels' marks say. */
const frozen = async (page: Page, { sceneId, ids }: { sceneId: string; ids: string[] }): Promise<boolean[]> => Promise.all(PARTS.map(async ([name], i) =>
  (await panel(page, `@signalsandsorcery/${name}-generator`, sceneId, 'getTrackFreezeState', ids[i]) as { frozen: boolean }).frozen));

/** The scene tool to its end. Answers what the job says. */
async function freeze(page: Page, sceneId: string, unfreeze = false): Promise<{ frozen?: unknown[]; failed?: unknown[]; skipped?: unknown[] }> {
  const { jobId } = await tool(page, 'scene_freeze', { scene: sceneId, unfreeze });
  let job: { status?: string; error?: string; result?: { changes?: Record<string, unknown> } } = {};
  await expect.poll(async () => { job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 }); return job.error ?? job.status; }, { timeout: 60_000 }).toBe('completed');
  return job.result?.changes ?? {};
}
async function level(page: Page): Promise<number> {
  await play(page);
  const { level } = await heard(page);
  await play(page); // Stop
  return level;
}

/** From now on the second track that is frozen waits for ever for its sound: its call does not reach the engine. */
const holdSecondRender = (app: ElectronApplication): Promise<void> => app.evaluate(() => {
  const { Socket } = process.getBuiltinModule('node:net');
  const { write } = Socket.prototype;
  let renders = 0;
  Socket.prototype.write = function (this: InstanceType<typeof Socket>, data: unknown, ...rest: unknown[]) {
    const through = typeof data === 'string' && data.includes('"scene.renderOnly"')
      ? data.split('\n').filter(line => !line.includes('"scene.renderOnly"') || ++renders < 2).join('\n') : data;
    return through === '' ? true : (write as (...all: unknown[]) => boolean).call(this, through, ...rest);
  } as typeof write;
});

test.describe('A frozen scene in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(175_000);

  test('a frozen scene sounds the same, and is itself again when it is unfrozen', async ({ page }, info) => {
    const song = await compose(page, name => info.outputPath(name), PARTS);
    const { sceneId } = song;
    const plain = await level(page);
    expect(plain, 'the scene is heard').toBeGreaterThan(-40);
    expect((await freeze(page, sceneId)).failed ?? []).toEqual([]);
    expect(await frozen(page, song)).toEqual([true, true]);
    expect(await level(page), 'frozen').toBeCloseTo(plain, 0);
    await freeze(page, sceneId, true);
    expect(await frozen(page, song)).toEqual([false, false]);
    expect(await level(page), 'unfrozen').toBeCloseTo(plain, 0);
  });

  test('a clip that came to a frozen track stays when it is unfrozen, beside the one it had, one Undo step each', async ({ page }, info) => {
    const loops = '@signalsandsorcery/loops';
    const { sceneId } = await compose(page, name => info.outputPath(name), []);
    /** A track with two seconds of sound at the start of the scene, which is eight seconds long. */
    const loop = async (name: string, hertz: number): Promise<string> => {
      const file = info.outputPath(`${name}.wav`);
      writeFileSync(file, tone(hertz, 0.1).subarray(0, 44 + 48_000 * 2 * 2));
      const { samples } = await panel(page, loops, sceneId, 'importSamples', [file]) as { samples: { id: string }[] };
      return (await panel(page, loops, sceneId, 'createSampleTrack', samples[0]!.id, { name }) as { id: string }).id;
    };
    type Clip = { id: string; source: string; startFrames: number };
    const clips = async (id: string): Promise<Clip[]> => ((await tool(page, 'project_document_read', { path: `track:${id}`, nonce: Math.random() })).track as { audioClips: Clip[] }).audioClips;
    const parts = async (): Promise<boolean[]> => { await play(page); const { quarters } = await heard(page, 8.5); await play(page); return quarters.map(level => level > -60); };
    const undo = async () => (await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo())).ok;
    const track = await loop('had', 480), other = await loop('came', 600);
    const [had] = await clips(track), [came] = await clips(other);
    await tool(page, 'sample_track_delete', { trackId: other });
    await settled(page, 'track_freeze', { track });
    const [stem, ...more] = await clips(track);
    expect([stem!.source === had!.source, more], 'one rendered sound in its place').toEqual([false, []]);
    // The app's own ways to place audio take the place of what is there, so the clip comes from the engine's edit.
    const added = { ...came!, id: randomUUID(), startFrames: 48_000 * 4 };
    await engine('intent.submit', { command: 'audioClip.insert', params: { trackId: track, index: 1, clip: added }, actor: 'app' });
    await expect.poll(() => clips(track)).toMatchObject([{ id: stem!.id }, { id: added.id }]);
    expect(await parts(), 'frozen, with the new clip').toEqual([true, false, true, false]);
    await settled(page, 'track_unfreeze', { track });
    await expect.poll(() => clips(track), 'both clips').toMatchObject([{ source: had!.source, startFrames: 0 }, { id: added.id, startFrames: 48_000 * 4 }]);
    expect(await parts(), 'both are heard').toEqual([true, false, true, false]);
    expect(await undo()).toBe(true);
    await expect.poll(() => clips(track), 'the unfreeze is one step').toMatchObject([{ id: stem!.id }, { id: added.id }]);
    expect(await undo()).toBe(true);
    await expect.poll(async () => (await clips(track)).map(({ id }) => id), 'the added clip is one').toEqual([stem!.id]);
    expect(await undo()).toBe(true);
    await expect.poll(async () => (await clips(track)).map(({ source }) => source), 'and so is the freeze').toEqual([had!.source]);
  });

  test('an app ended by force during a freeze opens the song again: every track whole, frozen or not, and heard', async ({ page, electronApp }, info) => {
    const song = await compose(page, name => info.outputPath(name), PARTS);
    const { sceneId } = song;
    const { path } = await project(page) as unknown as { path: string };
    const plain = await level(page);
    let app: ElectronApplication = electronApp, window = page;
    try {
      for (const between of [false, true]) {
        if (between) await holdSecondRender(app);
        await tool(window, 'scene_freeze', { scene: sceneId, unfreeze: false });
        if (between) await expect.poll(() => frozen(window, song), { intervals: [100] }).toEqual([true, false]);
        const gone = new Promise(resolve => app.process().once('exit', resolve));
        app.process().kill('SIGKILL');
        await gone;
        ({ newApp: app, newPage: window } = await restartApp(app));
        await apiReady(window);
        await tool(window, 'project_open', { path });
        await tool(window, 'scene_activate', { sceneId });
        expect(await frozen(window, song)).toEqual([between, false]);
        expect(await level(window), between ? 'ended between the two tracks' : 'ended at once').toBeCloseTo(plain, 0);
        // It can be frozen to the end now, and taken back.
        expect((await freeze(window, sceneId)).failed ?? []).toEqual([]);
        expect(await frozen(window, song)).toEqual([true, true]);
        await freeze(window, sceneId, true);
        expect(await frozen(window, song)).toEqual([false, false]);
      }
    } finally {
      await app.close().catch(() => undefined);
    }
  });
});
