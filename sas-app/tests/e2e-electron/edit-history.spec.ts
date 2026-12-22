import { expect, test } from './fixtures/electron-fixture';
import { existsSync } from 'node:fs';
import { editHistoryFlows, removingTheOpenProject, sceneEditsUndoAndBranch } from '../flows/edit-history';
import { isolated } from './isolated-profile';

// The same assertions as ../e2e-web/edit-history-flow.spec.ts, through the real
// preload, IPC and Core. Each flow creates its own projects in the blank profile.
type Studio = Window & { electronAPI: {
  binding: { getState(): Promise<{ boundProject?: { projectId: string } }> };
} };

test.describe('Edit history in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native CI runner required');

  test.beforeEach(async ({ page }) => {
    // Never fall back to an already-bound project.
    const bound = await page.evaluate(async () =>
      (await (window as unknown as Studio).electronAPI.binding.getState()).boundProject);
    expect(bound, 'Expected a blank test profile').toBeFalsy();
  });

  test('scene edits undo and branch without losing renamed tracks, then start a clean project', async ({ page }) => {
    await sceneEditsUndoAndBranch(page);
  });

  for (const [title, flow] of Object.entries(editHistoryFlows)) {
    test(title, async ({ page }) => {
      await flow(page);
    });
  }

  test('removing the open project takes it off the list only: it stays open, on disk, and opens again', async ({ page }) => {
    // A Desktop project's id is `core:` and the path of its package.
    await removingTheOpenProject(page, { removal: 'from-list', onDisk: id => existsSync(id.replace(/^core:/, '')) });
  });

  test('one press of a track volume slider is one Undo and one Redo, also when it rests on the way', async ({ page }) => {
    type Reply = { result?: { success: boolean; changes?: Record<string, unknown>; error?: string } };
    type Api = { electronAPI: {
      binding: { newProject(): Promise<{ success: boolean }> };
      tools: { execute(method: string, params: Record<string, unknown>): Promise<Reply> };
      undo: { undo(): Promise<{ ok: boolean }>; redo(): Promise<{ ok: boolean }> };
      pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId: string): Promise<{ volume: number }> };
    } };
    const tool = async (method: string, params: Record<string, unknown> = {}) => {
      const { result } = await page.evaluate(({ m, p }) => (window as unknown as Api).electronAPI.tools.execute(m, p), { m: method, p: params });
      expect(result?.success, `${method}: ${result?.error ?? 'refused'}`).toBe(true);
      return result?.changes ?? {};
    };
    expect((await page.evaluate(() => (window as unknown as Api).electronAPI.binding.newProject())).success).toBe(true);
    const sceneId = String((await tool('scene_create', { name: 'Slider' })).sceneId);
    await tool('scene_activate', { sceneId });
    const trackId = String((await tool('dsl_track_create', { name: 'Lead', role: 'keys', sceneId })).trackId);
    // What the document says, not the page.
    const volume = async () => (await page.evaluate(({ t, s }) => (window as unknown as Api).electronAPI.pluginHost
      .invoke('@signalsandsorcery/synth-generator', 'getTrackInfo', [t], s), { t: trackId, s: sceneId })).volume;
    const slider = page.locator('[title^="Volume:"] input[type="range"]', { visible: true })
      .and(page.getByTestId('sdk-track-row').locator('input'));
    await expect(slider).toHaveCount(1);
    await slider.scrollIntoViewIfNeeded();

    const before = await volume();
    const box = (await slider.boundingBox())!;
    const y = box.y + box.height / 2;
    // Every move is a write of its own: the pause after it is longer than the slider's debounce. Half way the hand
    // rests, longer than any time that could stand for a release.
    await page.mouse.move(box.x + box.width * 0.9, y);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) {
      await page.mouse.move(box.x + box.width * (0.9 - i * 0.08), y);
      await page.waitForTimeout(i === 4 ? 2500 : 120);
    }
    await page.mouse.up();
    const target = Number(await slider.inputValue());
    expect(target, 'the slider moved').toBeLessThan(0.4);
    await expect.poll(volume, 'the last position is the one kept').toBeCloseTo(target, 1);
    await page.waitForTimeout(1500);
    const after = await volume();

    expect((await page.evaluate(() => (window as unknown as Api).electronAPI.undo.undo())).ok).toBe(true);
    await expect.poll(volume, 'one Undo goes back to before the drag').toBe(before);
    expect((await page.evaluate(() => (window as unknown as Api).electronAPI.undo.redo())).ok).toBe(true);
    await expect.poll(volume, 'one Redo brings the whole drag back').toBe(after);
  });

  // Not yet on this host: "a refused track-store write keeps the current project".
  // It needs a way to make one Core package write fail. Until the native runner has
  // that, the case is reported as missing rather than passed.
  test.fixme('a refused track-store write keeps the current project, history and MIDI available for retry', () => {});
});
