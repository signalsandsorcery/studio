import { expect, type Page } from '@playwright/test';
import { apiReady, loadedOnce, openPanel, project, SYNTH, type Studio } from './studio-page';

/** How one host lets an agent add a track to the active scene. The panel loads its tracks again after it. */
export interface PromptHost {
  agentAddsTrack(name: string): Promise<string>;
}

const call = <T>(page: Page, method: string, args: unknown[]) => page.evaluate(({ plugin, method, args }) =>
  (window as unknown as Studio).electronAPI.pluginHost.invoke(plugin, method, args) as Promise<T>, { plugin: SYNTH, method, args });

/**
 * A prompt is saved half a second after the last key. Until then the words on the screen are the only copy: no load of
 * the panel may replace them, and an agent's prompt that arrives meanwhile does not either.
 * Start from a new project whose scene is described and has no tracks.
 */
export async function exerciseUnsavedPrompt(page: Page, host: PromptHost) {
  const row = (id: string) => page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${id}"]`);
  const prompt = (id: string) => row(id).getByTestId('sdk-prompt-input');
  const scene = (await project(page)).active_scene_id;
  const saved = (id: string) => call<string | null>(page, 'getSceneData', [scene, `track:${id}:prompt`]);

  const lead = await call<{ id: string }>(page, 'createTrack', [{ name: 'Typed lead' }]);
  await page.reload();
  await apiReady(page);
  await openPanel(page, 'synths');
  await expect(prompt(lead.id)).toBeVisible({ timeout: 15000 });
  const replaces = (id: string) => row(id).getByTestId('sdk-generate-button').getAttribute('title').then(title => /replaces/.test(title ?? ''));
  expect(await replaces(lead.id), 'a new track has no MIDI to replace').toBe(false);
  const shownWithoutReload = await loadedOnce(page);

  // The agent's track arrives while the musician types.
  await prompt(lead.id).fill('warm analog');
  const second = await host.agentAddsTrack('Agent one');
  await expect(prompt(second), 'the panel has loaded its tracks again').toBeVisible({ timeout: 5000 });
  expect(await replaces(second), 'a role alone is no MIDI').toBe(false);
  await expect(prompt(lead.id), 'the typed words stay').toHaveValue('warm analog');
  await expect.poll(() => saved(lead.id), 'and are saved').toBe('warm analog');

  // An agent writes this prompt while the musician goes on typing: the musician's words are shown and saved.
  await prompt(lead.id).fill('warm analog lead');
  await call(page, 'setSceneData', [scene, `track:${lead.id}:prompt`, 'cold digital']);
  const third = await host.agentAddsTrack('Agent two');
  await expect(prompt(third)).toBeVisible({ timeout: 5000 });
  await expect(prompt(lead.id)).toHaveValue('warm analog lead');
  await expect.poll(() => saved(lead.id)).toBe('warm analog lead');

  // With nothing unsaved, the agent's prompt is shown at the next load.
  await call(page, 'setSceneData', [scene, `track:${lead.id}:prompt`, 'cold digital']);
  const fourth = await host.agentAddsTrack('Agent three');
  await expect(prompt(fourth)).toBeVisible({ timeout: 5000 });
  await expect(prompt(lead.id)).toHaveValue('cold digital');

  // Another scene right after the last key: the words are saved for their own track and scene, and nowhere else.
  // Opening Scenes folds the panel the words were typed in.
  const header = page.getByTestId('accordion-header-scenes').first();
  await prompt(lead.id).fill('last words');
  if (await header.getAttribute('aria-expanded') === 'false') await header.click();
  await page.getByRole('button', { name: 'Add Scene' }).first().click();
  await expect.poll(async () => (await project(page)).active_scene_id).not.toBe(scene);
  await expect.poll(() => saved(lead.id)).toBe('last words');
  expect(await saved(second)).toBeFalsy();
  await shownWithoutReload();

  const next = (await project(page)).active_scene_id;
  expect(await page.evaluate(scene => (window as unknown as { electronAPI: { projectBinding: {
    saveSceneContractPrompt(sceneId: string, prompt: string): Promise<{ success: boolean }> } } }).electronAPI.projectBinding
    .saveSceneContractPrompt(scene, 'warm lofi'), next)).toMatchObject({ success: true });
  const last = await call<{ id: string }>(page, 'createTrack', [{ name: 'Typed bass' }]);
  await page.reload();
  await apiReady(page);
  await openPanel(page, 'synths');
  await expect(prompt(last.id)).toBeVisible({ timeout: 15000 });
  // The page goes right after the last key.
  await prompt(last.id).fill('gone in a moment');
  await page.reload();
  await apiReady(page);
  await expect(prompt(last.id), 'the last words are there after a reload').toHaveValue('gone in a moment', { timeout: 15000 });

  // Create asks about replacing only while the track holds notes.
  const notes = [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }];
  await call(page, 'writeMidiClip', [last.id, { startTime: 0, endTime: 8, tempo: 120, notes }]);
  await page.reload();
  await apiReady(page);
  await expect.poll(() => replaces(last.id), 'a track with notes').toBe(true);
  await call(page, 'clearMidi', [last.id]);
  await page.reload();
  await apiReady(page);
  await openPanel(page, 'synths');
  await expect(prompt(last.id)).toBeVisible({ timeout: 15000 });
  await expect.poll(() => replaces(last.id), 'its notes were all deleted').toBe(false);
}
