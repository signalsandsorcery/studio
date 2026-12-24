import { expect, test } from './fixtures/electron-fixture';
import { existsSync } from 'node:fs';
import { editHistoryFlows, removingTheOpenProject, sceneEditsUndoAndBranch } from '../flows/edit-history';
import { standsStill } from '../flows/studio-page';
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
    // The new track opens its panel, which slides, and the page scrolls to it. A scroll before that is taken back, and the
    // slider lies below the window's edge, where no hand reaches it.
    await standsStill(slider);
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

    // Again, with Undo in the same moment as the release: the last value is still on its way.
    await page.mouse.move(box.x + box.width * after, y);
    await page.mouse.down();
    for (const x of [0.5, 0.7, 0.9]) await page.mouse.move(box.x + box.width * x, y);
    await page.mouse.up();
    await page.keyboard.press('ControlOrMeta+z');
    await page.waitForTimeout(1500);
    expect(await volume(), 'Undo takes back the drag that has just ended').toBe(after);
    expect((await page.evaluate(() => (window as unknown as Api).electronAPI.undo.redo())).ok).toBe(true);
    await expect.poll(volume, 'and Redo brings it again').toBeGreaterThan(0.8);
  });

  test('one press of a fade, a crossfade or an Animate slider is one Undo and one Redo, with everything it wrote', async ({ page }) => {
    type Reply = { result?: { success: boolean; changes?: Record<string, unknown>; error?: string } };
    type Api = { electronAPI: {
      binding: { newProject(): Promise<{ success: boolean }> };
      tools: { execute(method: string, params: Record<string, unknown>): Promise<Reply> };
      undo: { undo(): Promise<{ ok: boolean }>; redo(): Promise<{ ok: boolean }> };
      pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId: string): Promise<unknown> };
    } };
    const SYNTH = '@signalsandsorcery/synth-generator';
    const ANIMATE = '@signalsandsorcery/animate';
    const tool = async (method: string, params: Record<string, unknown> = {}) => {
      const { result } = await page.evaluate(({ m, p }) => (window as unknown as Api).electronAPI.tools.execute(m, p), { m: method, p: params });
      expect(result?.success, `${method}: ${result?.error ?? 'refused'}`).toBe(true);
      return result?.changes ?? {};
    };
    expect((await page.evaluate(() => (window as unknown as Api).electronAPI.binding.newProject())).success).toBe(true);
    await tool('plugin_enable', { pluginId: ANIMATE }); // it ships switched off
    const sceneId = String((await tool('scene_create', { name: 'Sliders' })).sceneId);
    const other = String((await tool('scene_create', { name: 'Elsewhere' })).sceneId);
    const host = async <T>(plugin: string, method: string, ...args: unknown[]): Promise<T> => {
      const reply = await page.evaluate(({ p, m, a, s }) => (window as unknown as Api).electronAPI.pluginHost.invoke(p, m, a, s), { p: plugin, m: method, a: args, s: sceneId });
      expect(JSON.stringify(reply ?? null), `${method} was accepted`).not.toContain('"code"');
      return reply as T;
    };
    const undo = async () => expect((await page.evaluate(() => (window as unknown as Api).electronAPI.undo.undo())).ok).toBe(true);
    const redo = async () => expect((await page.evaluate(() => (window as unknown as Api).electronAPI.undo.redo())).ok).toBe(true);

    await tool('scene_activate', { sceneId });
    const tracks: string[] = [];
    for (const name of ['Fading', 'From', 'To', 'Moving']) tracks.push(String((await tool('dsl_track_create', { name, role: 'keys', sceneId })).trackId));
    const [fading, from, to, moving] = tracks as [string, string, string, string];
    const source = { sourceTrackDbId: from, sourceSceneId: other, sourceName: 'Lead', soundLabel: 'Keys', sliderPos: 0.5 };
    await host(SYNTH, 'setSceneData', sceneId, `track:${fading}:fade`, { ...source, direction: 'out', gesture: 'volume' });
    await host(SYNTH, 'setSceneData', sceneId, `track:${from}:crossfade`, { ...source, groupId: 'pair', slot: 'origin', partnerDbId: to });
    await host(SYNTH, 'setSceneData', sceneId, `track:${to}:crossfade`, { ...source, groupId: 'pair', slot: 'target', partnerDbId: from });
    await host(ANIMATE, 'setAnimation', sceneId, { id: 'a1', type: 'pumper', enabled: true, targets: [moving], params: { amount: 0.5, rateQn: 1 } });
    // Leave and come back: the panels read the scene afresh.
    await tool('scene_activate', { sceneId: other });
    await tool('scene_activate', { sceneId });

    // What the document says, not the page.
    const position = (key: string) => async () =>
      (await host<Record<string, { sliderPos: number }>>(SYNTH, 'getAllSceneData', sceneId))[key]?.sliderPos;
    const amount = async () =>
      (await host<{ animations: Array<{ spec: { params: { amount: number } } }> }>(ANIMATE, 'getAnimateState', sceneId)).animations[0]?.spec.params.amount;
    const muted = async () => (await host<{ muted: boolean }>(SYNTH, 'getTrackInfo', moving)).muted;

    const sliders: Array<[string, import('@playwright/test').Locator, Array<() => Promise<number | undefined>>]> = [
      ['fade', page.getByTestId('fade-slider'), [position(`track:${fading}:fade`)]],
      ['crossfade', page.getByTestId('crossfade-slider'), [position(`track:${from}:crossfade`), position(`track:${to}:crossfade`)]],
      ['Animate amount', page.getByTestId('animation-card-pumper').getByLabel('amount'), [amount]],
    ];
    for (const [name, slider, values] of sliders) {
      await test.step(name, async () => {
        await expect(slider).toHaveCount(1);
        // One panel is open at a time, and it is Synths so far.
        if (name === 'Animate amount') await page.getByRole('button', { name: /^Animate — / }).click();
        await slider.scrollIntoViewIfNeeded();
        await expect(slider).toHaveValue('0.5');
        // The edit before the press: a second Undo must reach it, so nothing of the press is left outside its step.
        await host(SYNTH, 'setTrackMute', moving, true);
        // The panel unfolds and moves its slider: press only once it has stayed in one place for a while.
        await standsStill(slider);
        await slider.hover(); // in reach: nothing lies over it
        const box = (await slider.boundingBox())!;
        const y = box.y + box.height / 2;
        await page.mouse.move(box.x + box.width * 0.5, y);
        await page.mouse.down();
        for (let i = 1; i <= 4; i++) {
          await page.mouse.move(box.x + box.width * (0.5 + i * 0.1), y);
          // Longer than the panel waits before it writes; half way the hand rests.
          await page.waitForTimeout(i === 2 ? 2500 : 450);
        }
        await page.mouse.up();
        const target = Number(await slider.inputValue());
        expect(target, 'the slider moved').toBeGreaterThan(0.8);
        for (const value of values) await expect.poll(value, 'the last position is the one kept').toBe(target);
        await page.waitForTimeout(1000);

        await undo();
        for (const value of values) await expect.poll(value, 'one Undo goes back to before the press').toBe(0.5);
        await expect(slider, 'the slider shows it too').toHaveValue('0.5');
        expect(await muted(), 'one Undo leaves the edit before the press').toBe(true);
        await undo();
        await expect.poll(muted, 'the second Undo is the edit before the press').toBe(false);
        await redo();
        await redo();
        for (const value of values) await expect.poll(value, 'Redo brings the whole press back').toBe(target);
        await expect(slider, 'the slider shows it too').toHaveValue(String(target));
        await undo();
        await undo();
        await expect.poll(muted).toBe(false);
      });
    }
  });

  // Not yet on this host: "a refused track-store write keeps the current project".
  // It needs a way to make one Core package write fail. Until the native runner has
  // that, the case is reported as missing rather than passed.
  test.fixme('a refused track-store write keeps the current project, history and MIDI available for retry', () => {});
});
