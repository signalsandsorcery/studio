/**
 * The panel for loops from words, in a Desktop app built for trying it (STUDIO_TRY=loops-from-words). The service is this
 * test's own: it sends made sounds. Any other app skips these.
 */
import type { ElectronApplication, Page } from '@playwright/test';
import { madeWav } from '../../src/shared/audio/loops-from-words/__tests__/made-sound';
import { apiReady, openPanel, project, tracks } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, heard, master, play, silent, tool, type Studio } from './tones';

type History = { electronAPI: { undo: { undo(): Promise<unknown>; redo(): Promise<unknown> } } };
const PANEL = '@signalsandsorcery/prompted-loops';
const CHORDS = ['Am', 'F', 'C', 'G'];
const sound = (chords: string[]): string => Buffer.from(madeWav({ chords, passes: 6, bpm: 120 })).toString('base64');

/** Answers with one sound after the other, and keeps what was asked. */
const service = (app: ElectronApplication, sounds: string[]): Promise<void> => app.evaluate((_, sounds) => {
  const real = globalThis.fetch;
  const asked: unknown[] = (globalThis as unknown as { asked: unknown[] }).asked = [];
  process.env.CLERK_AUTH_TOKEN = 'stand-in';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const usage = () => ({ daily_remaining: 14 - asked.length, monthly_remaining: 90 });
    if (url.endsWith('/v1/me/usage')) return Response.json({ audio: usage() });
    if (!url.endsWith('/v1/lyria/generate')) return url.startsWith('http://127.0.0.1') ? real(input, init) : new Response('{}', { status: 404 });
    asked.push(JSON.parse(String(init!.body)));
    return Response.json({ audio_content: sounds[Math.min(asked.length, sounds.length) - 1], prompt_used: 'made for a test', audio_usage_info: usage() });
  }) as typeof fetch;
}, sounds);

/** A new project with one described scene. */
async function newSong(page: Page): Promise<void> {
  await apiReady(page);
  expect((await page.evaluate(() => (window as unknown as { electronAPI: { binding: { newProject(): Promise<{ success: boolean }> } } }).electronAPI.binding.newProject())).success).toBe(true);
  const { sceneId } = await tool(page, 'scene_create', { name: 'Loops' });
  await tool(page, 'scene_activate', { sceneId });
  await tool(page, 'set_musical_context', { bpm: 120, key: 'A minor', chords: 'Am - F - C - G', genre: 'house' });
}

test.describe('Loops from words, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('with nobody standing in for the service, nothing is asked of it', async ({ page, electronApp }) => {
    await allow(electronApp);
    await electronApp.evaluate(() => { process.env.CLERK_AUTH_TOKEN = 'no-real-one'; });
    await newSong(page);
    const { result, error } = await page.evaluate((name) => (window as unknown as Studio).electronAPI.tools.execute(name, { words: 'warm tape strings' }), `plugin:${PANEL}:make_loops`);
    test.skip(/not found|unknown/i.test(String(error ?? result?.error)), 'This app was not built for trying the panel.');
    expect(`${result?.message}`).toContain('This test build is not connected');
  });

  test('words become loops that are heard, placed with one Undo and there after a reload; what does not match is not offered', async ({ page, electronApp }) => {
    test.setTimeout(180_000);
    await allow(electronApp);
    await service(electronApp, [sound(CHORDS), sound(['Eb', 'Bbm', 'Gb', 'Db'])]);
    await page.addInitScript(() => { Object.assign(window, { __E2E_TEST_MODE__: true }); });
    await page.reload();
    await newSong(page);
    const section = page.getByTestId('accordion-section-prompted-loops');
    const present = await section.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false);
    test.skip(!present, 'This app was not built for trying the panel.');
    await openPanel(page, 'prompted-loops');
    const create = async (): Promise<void> => {
      await section.getByTestId('word-loops-words').fill('warm tape strings');
      await section.getByTestId('word-loops-create').click();
    };
    await expect(section.getByTestId('word-loops-music')).toContainText('A minor, 120 BPM');
    await create();
    await expect(section.getByTestId('word-loop').first()).toBeVisible({ timeout: 60_000 });
    const asked = await electronApp.evaluate(() => (globalThis as unknown as { asked: unknown[] }).asked);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ bpm: 120, key: 'A minor', generation: 'song' });

    const button = section.getByTestId('word-loop-listen').first();
    await button.click();
    await expect.poll(() => master(page), { timeout: 8_000, intervals: [50] }).toBeGreaterThan(-30);
    await button.click();
    await silent(page, 'Stop');

    await section.getByTestId('word-loop-use').first().click();
    await expect(section.getByTestId('word-loop-track')).toHaveCount(1);
    expect(await tracks(page, PANEL)).toHaveLength(1);
    await play(page);
    expect((await heard(page)).level, 'the placed loop is heard').toBeGreaterThan(-40);
    await play(page);
    await page.evaluate(() => (window as unknown as History).electronAPI.undo.undo());
    await expect(section.getByTestId('word-loop-track')).toHaveCount(0);
    expect(await tracks(page, PANEL), 'one Undo takes all of it back').toHaveLength(0);
    await page.evaluate(() => (window as unknown as History).electronAPI.undo.redo());
    await expect(section.getByTestId('word-loop-track')).toHaveCount(1);

    await create();
    await expect(section.getByTestId('word-loops-none')).toBeVisible({ timeout: 60_000 });
    await expect(section.getByTestId('word-loops-batch').first().getByTestId('word-loop-use')).toHaveCount(0);

    const { id } = await project(page);
    await page.reload();
    await openPanel(page, 'prompted-loops');
    expect((await project(page)).id).toBe(id);
    await expect(section.getByTestId('word-loops-batch')).toHaveCount(2);
    await expect(section.getByTestId('word-loop-track')).toHaveCount(1);

    // An agent and the sas command see the same loops, and what they make is in the panel.
    const act = (id: string, params: Record<string, unknown> = {}) => tool(page, `plugin:${PANEL}:${id}`, params);
    type Batches = { batches: { batchId: string; loops: { loopId: string }[] }[] };
    const { batches } = await act('list_loops') as unknown as Batches;
    expect(batches.map(({ loops }) => loops.length > 0)).toEqual([false, true]);
    await act('use_loop', { loopId: batches[1]!.loops[0]!.loopId });
    await expect(section.getByTestId('word-loop-track')).toHaveCount(2);
    await act('listen_loop', { loopId: batches[1]!.loops[0]!.loopId });
    await expect.poll(() => master(page), { timeout: 8_000, intervals: [50] }).toBeGreaterThan(-30);
    await act('listen_loop');
    await silent(page, 'the action');
    const made = await act('make_loops', { words: 'glass bells' }) as { batchId: string };
    await expect(section.getByTestId('word-loops-batch').first()).toContainText('glass bells');
    await act('delete_loops', { batchId: made.batchId });
    await expect(section.getByTestId('word-loops-batch')).toHaveCount(2);
  });
});
