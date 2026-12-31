/** A second scene, made while the first one plays: its parts are heard, whenever they were made, and none is lost on the way. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openPanel } from '../flows/studio-page';
import { launchStudio } from './helpers/studio-harness';
import { listenAtSpeakers, loudest } from './helpers/speakers';

const DRUMS = '@signalsandsorcery/drum-generator';
const SYNTH = '@signalsandsorcery/synth-generator';
type Track = { id: string; name: string; sceneId: string; pluginId: string };
type Lab = { electronAPI: {
  pluginHost: { invoke<T>(plugin: string, method: string, args?: unknown[], scene?: string): Promise<T> };
  projectBinding: { getTracks(): Promise<{ tracks: Track[] }>; getCurrentProject(): Promise<{ project: { active_scene_id: string; scenes: { id: string }[] } }>; saveSceneContractPrompt(scene: string, prompt: string): Promise<unknown> };
  scene: { setBars(scene: string, bars: number): Promise<unknown> };
  deck: { getSceneQueue(): Promise<{ playing: boolean; activeSceneId: string; playingSceneId: string; queuedSceneId: string | null }> };
} };
const note = (pitch: number, startBeat: number) => ({ pitch, velocity: 110, startBeat, durationBeats: 0.5 });
const beats = (bars: number) => Array.from({ length: bars * 4 }, (_, beat) => note(60, beat));

const invoke = <T>(page: Page, plugin: string, method: string, args: unknown[] = []): Promise<T> =>
  page.evaluate(([p, m, a]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(p, m, a as unknown[]), [plugin, method, args] as const) as Promise<T>;
const project = (page: Page) => page.evaluate(async () => (await (window as unknown as Lab).electronAPI.projectBinding.getCurrentProject()).project);
const allTracks = (page: Page) => page.evaluate(async () => (await (window as unknown as Lab).electronAPI.projectBinding.getTracks()).tracks);
const queue = (page: Page) => page.evaluate(() => (window as unknown as Lab).electronAPI.deck.getSceneQueue());
const said = (page: Page) => page.getByTestId('browser-toast-item').allTextContents();

/** A signed-in studio whose first scene plays one part. The answers of the model wait while `hold` says so. */
async function firstScenePlays(page: Page, webLabUrl: string): Promise<{ hold(): () => void }> {
  let gate = Promise.resolve();
  await page.route(/\/v1\//, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/v1/me') return route.fulfill({ json: { id: 'tester', plan: 'free' } });
    if (pathname !== '/v1/gemini/chat/completions') return route.fulfill({ json: {} });
    await gate;
    return route.fulfill({ json: { choices: [{ message: { content: JSON.stringify({ role: 'kick', notes: beats(4) }) } }] } });
  });
  await page.addInitScript(() => { Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' }); });
  await listenAtSpeakers(page);
  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  // Long enough that a second scene waits while its parts are made.
  await page.evaluate(() => (window as unknown as Lab).electronAPI.scene.setBars('scene-1', 16));
  const { id } = await invoke<{ id: string }>(page, SYNTH, 'createTrack', [{ name: 'First', role: 'bass', meta: { presetId: 'bass-funky-pluck' } }]);
  await invoke(page, SYNTH, 'writeMidiClip', [id, { notes: beats(16) }]);
  await page.getByTestId('deck-play-button').click();
  await expect.poll(async () => (await loudest(page, 400))[0], { message: 'the first scene is heard', timeout: 20_000 }).toBeGreaterThan(-50);
  return { hold: () => { let open = (): void => undefined; gate = new Promise((done) => { open = done; }); return open; } };
}

/** Presses a scene in the list, beside its name and buttons. */
async function choose(page: Page, index: number): Promise<void> {
  const scenes = page.getByTestId('accordion-header-scenes');
  if ((await scenes.getAttribute('aria-expanded')) === 'false') await scenes.click();
  await page.getByTestId('vertical-scene-nav-scene').nth(index).click({ position: { x: 6, y: 15 } });
}

/** Adds a scene by hand, described, and shows it. */
async function addScene(page: Page, plays = true): Promise<string> {
  const before = (await project(page)).active_scene_id;
  const scenes = page.getByTestId('accordion-header-scenes');
  if ((await scenes.getAttribute('aria-expanded')) === 'false') await scenes.click();
  await page.getByTestId('vertical-scene-nav-add-btn').click();
  const rows = page.getByTestId('vertical-scene-nav-scene');
  await expect(rows).toHaveCount(2);
  if (plays) await choose(page, 1); // while the deck plays, a new scene is only listed
  await expect.poll(async () => (await project(page)).active_scene_id).not.toBe(before);
  const id = (await project(page)).active_scene_id;
  await page.evaluate((scene) => (window as unknown as Lab).electronAPI.projectBinding.saveSceneContractPrompt(scene, 'slow funk'), id);
  return id;
}

/** Add Track and Create in one panel, as a musician does it. */
async function create(page: Page, panel: 'drums' | 'synths', words: string, { made = true, add = true } = {}): Promise<void> {
  await openPanel(page, panel);
  const section = page.getByTestId(`accordion-section-${panel}`);
  if (add) await section.locator('button:visible', { hasText: /\badd\b/i }).first().click();
  const row = section.getByTestId('sdk-track-row-wrapper').last();
  await row.getByTestId('sdk-prompt-input').first().fill(words);
  await row.getByTestId('sdk-generate-button').first().click();
  if (made) await expect(row.getByTestId('sdk-generate-button').first()).toHaveText(/Re-gen/, { timeout: 20_000 });
}


test('second-scene: parts made while the first scene still plays are heard when their scene begins @web', async ({ page, webLabUrl }) => {
  test.setTimeout(120_000);
  await firstScenePlays(page, webLabUrl);
  const second = await addScene(page);
  await create(page, 'synths', 'slow keys');
  await create(page, 'drums', 'a kick');
  const made = (await allTracks(page)).filter(({ sceneId }) => sceneId === second);
  expect(made.map(({ pluginId }) => pluginId).sort()).toEqual([DRUMS, SYNTH].sort());
  await expect.poll(async () => (await queue(page)).playingSceneId, { timeout: 40_000 }).toBe(second);
  await page.waitForTimeout(1500); // the first scene's last notes
  expect((await loudest(page, 2500))[0], 'the second scene is heard').toBeGreaterThan(-50);
  expect((await said(page)).filter((words) => /fail|not in/i.test(words))).toEqual([]);
});

test('second-scene: a part that had no notes when its scene was chosen is heard with the notes it got since @web', async ({ page, webLabUrl }) => {
  test.setTimeout(120_000);
  await firstScenePlays(page, webLabUrl);
  await page.getByTestId('deck-play-button').click();
  const second = await addScene(page, false);
  await invoke(page, SYNTH, 'createTrack', [{ name: 'Later', role: 'bass', meta: { presetId: 'bass-funky-pluck' } }]);
  await choose(page, 0);
  await expect.poll(async () => (await project(page)).active_scene_id).toBe('scene-1');
  await page.getByTestId('deck-play-button').click();
  await expect.poll(async () => (await loudest(page, 400))[0], { timeout: 20_000 }).toBeGreaterThan(-50);
  await choose(page, 1);
  await expect.poll(async () => (await queue(page)).queuedSceneId).toBe(second);
  await create(page, 'synths', 'slow bass', { add: false });
  expect((await queue(page)).playingSceneId, 'the first scene still plays').toBe('scene-1');
  await expect.poll(async () => (await queue(page)).playingSceneId, { timeout: 40_000 }).toBe(second);
  await page.waitForTimeout(1500);
  expect((await loudest(page, 2500))[0], 'the second scene is heard').toBeGreaterThan(-50);
});

test('second-scene: a part goes to the scene it was made for, also when the musician goes to another one meanwhile @web', async ({ page, webLabUrl }) => {
  test.setTimeout(120_000);
  const { hold } = await firstScenePlays(page, webLabUrl);
  await page.getByTestId('deck-play-button').click();
  const second = await addScene(page, false);
  for (const [panel, plugin] of [['drums', DRUMS], ['synths', SYNTH]] as const) {
    const answer = hold();
    await create(page, panel, 'four on the floor', { made: false });
    await expect(page.getByTestId(`accordion-section-${panel}`).getByTestId('sdk-stop-generating').first()).toBeVisible();
    await choose(page, 0);
    await expect.poll(async () => (await project(page)).active_scene_id).toBe('scene-1');
    answer();
    const { id } = (await allTracks(page)).find((track) => track.pluginId === plugin && track.sceneId === second)!;
    await expect.poll(() => page.evaluate(([p, track, scene]) => (window as unknown as Lab).electronAPI.pluginHost
      .invoke<{ notes?: unknown[] }>(p, 'readMidiNotes', [track], scene).then(({ notes }) => notes?.length ?? 0), [plugin, id, second] as const), { message: `the notes of ${panel}` }).toBe(16);
    await choose(page, 1);
    await expect.poll(async () => (await project(page)).active_scene_id).toBe(second);
  }
  expect((await said(page)).filter((words) => /fail|not in/i.test(words))).toEqual([]);
  await page.getByTestId('deck-play-button').click();
  await page.waitForTimeout(1000);
  expect((await loudest(page, 2500))[0], 'the second scene is heard').toBeGreaterThan(-50);
});
