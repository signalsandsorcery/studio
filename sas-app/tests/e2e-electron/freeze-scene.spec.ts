import type { ElectronApplication, Page } from '@playwright/test';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { apiReady, project } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, heard, panel, PARTS, play, tool } from './tones';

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

  test('an app ended by force during a freeze opens the song again: every track whole, frozen or not, and heard', async ({ page, electronApp }, info) => {
    const song = await compose(page, name => info.outputPath(name), PARTS);
    const { sceneId } = song;
    const { path } = await project(page) as unknown as { path: string };
    const plain = await level(page);
    let app: ElectronApplication = electronApp, window = page;
    try {
      // At once, and a little later, when the first track may be done.
      for (const wait of [0, 250, 700]) {
        await tool(window, 'scene_freeze', { scene: sceneId, unfreeze: false });
        await window.waitForTimeout(wait);
        const gone = new Promise(resolve => app.process().once('exit', resolve));
        app.process().kill('SIGKILL');
        await gone;
        ({ newApp: app, newPage: window } = await restartApp(app));
        await apiReady(window);
        await tool(window, 'project_open', { path });
        await tool(window, 'scene_activate', { sceneId });
        console.log('MEASURED', JSON.stringify({ wait, frozen: await frozen(window, song) }));
        expect(await level(window), `ended ${wait} ms into the freeze`).toBeCloseTo(plain, 0);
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
