import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { freezeScene, freezeSnapshot, inspectStem, openFreezeProject, reopenProject } from './helpers/stem-freeze';

type Tool = (name: string, args: Record<string, unknown>) => Promise<unknown>;
type Studio = { electronAPI: {
  setup: { installBundledDeps(): Promise<unknown>; reinstallAudioTool(): Promise<unknown> };
  audioDevice: {
    startInputMonitoring(device: string): Promise<unknown>;
    setInput(device: string): Promise<unknown>;
    getCurrentInput(): Promise<unknown>;
    setBufferSize(samples: number): Promise<unknown>;
    autoSetInputGain(): Promise<unknown>;
  };
  audioRouting: { applyConfig(config: { outputDeviceId: string }): Promise<unknown> };
  deck: { setOutputDevice(deck: string, device: string): Promise<unknown> };
  trackControl: {
    setMute(id: string, value: boolean): Promise<unknown>; setSolo(id: string, value: boolean): Promise<unknown>;
    setVolume(id: string, value: number): Promise<unknown>; setPan(id: string, value: number): Promise<unknown>;
  };
  projectBinding: {
    createScene(name: string): Promise<{ success: boolean; sceneId: string }>;
    getCurrentProject(): Promise<{ project: { scenes: { id: string; name: string }[] } }>;
  };
  loopProject: { updateSceneDisplayName(id: string, name: string): Promise<{ success: boolean }> };
  tools: { execute: Tool };
  mcp: { execute: Tool; callTool: Tool };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId: string): Promise<unknown> };
} };

test('desktop setup and hardware requests cannot pretend to route or monitor audio @web', async ({ page }) => {
  const { errors } = await openFreezeProject(page);
  const result = await page.evaluate(async () => {
    const { setup, audioDevice, audioRouting, deck } = (window as unknown as Studio).electronAPI;
    const before = await audioDevice.getCurrentInput();
    const replies = [
      await setup.installBundledDeps(), await setup.reinstallAudioTool(),
      await audioDevice.startInputMonitoring('missing'),
      await audioDevice.setBufferSize(123), await audioDevice.autoSetInputGain(),
      await deck.setOutputDevice('loop-a', 'missing'), await audioRouting.applyConfig({ outputDeviceId: 'missing' }),
    ];
    // Web can choose a microphone, but not one that is not there.
    const noSuchInput = await audioDevice.setInput('missing');
    return { before, replies, noSuchInput, after: await audioDevice.getCurrentInput() };
  });
  for (const reply of result.replies) {
    expect(reply).toMatchObject({ success: false, unsupported: true, error: expect.stringMatching(/\S/) });
  }
  expect(result.noSuchInput).toMatchObject({ success: false, error: expect.stringMatching(/\S/) });
  expect(result.after).toEqual(result.before);
  await errors.assertClean();
});

test('missing tracks and invalid mixer edits cannot create phantom playback state @web', async ({ page }) => {
  const { source, errors } = await openFreezeProject(page);
  const replies = await page.evaluate(async id => {
    const { trackControl: mix } = (window as unknown as Studio).electronAPI;
    return [
      await mix.setMute('missing', true), await mix.setSolo('missing', true),
      await mix.setVolume('missing', 0.5), await mix.setPan('missing', -0.25),
      await mix.setVolume(id, NaN), await mix.setPan(id, Infinity),
    ];
  }, source.tracks[0].id);
  for (const reply of replies) expect(reply).toMatchObject({ success: false, error: expect.stringMatching(/\S/) });
  expect((await freezeSnapshot(page)).tracks).toEqual(source.tracks);
  await errors.assertClean();
});

async function addEmptyScene(page: Page) {
  const created = await page.evaluate(() =>
    (window as unknown as Studio).electronAPI.projectBinding.createScene('Empty verse'));
  expect(created.success).toBe(true);
  expect(created.sceneId).toBeTruthy();
  return created.sceneId;
}

test('an empty scene cannot claim a freeze while a populated scene renders real audio @web', async ({ page }) => {
  const { source, errors } = await openFreezeProject(page);
  const empty = await addEmptyScene(page);
  const before = await freezeSnapshot(page);
  expect(before.tracks.some(track => track.sceneId === empty)).toBe(false);
  for (const unfreeze of [false, true]) {
    const result = await freezeScene(page, empty, unfreeze);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/\S/);
    expect(await freezeSnapshot(page)).toEqual(before);
  }

  expect((await freezeScene(page, source.sceneId)).success).toBe(true);
  await inspectStem(page, source.tracks[0]);
  expect((await freezeScene(page, source.sceneId, true)).success).toBe(true);
  expect(await freezeSnapshot(page)).toEqual(before);
  await errors.assertClean();
});

test('unsupported tool and MCP edits leave an actual scene rename and its music intact @web', async ({ page }) => {
  const { source, errors } = await openFreezeProject(page);
  const { sceneId } = source;
  const sceneName = () => page.evaluate(async id => {
    const { project } = await (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject();
    return project.scenes.find(scene => scene.id === id)?.name;
  }, sceneId);
  const renamed = await page.evaluate(id =>
    (window as unknown as Studio).electronAPI.loopProject.updateSceneDisplayName(id, 'Verse'), sceneId);
  expect(renamed.success).toBe(true);
  expect(await sceneName()).toBe('Verse');
  const before = await freezeSnapshot(page);

  for (const route of ['tools.execute', 'mcp.execute', 'mcp.callTool'] as const) {
    const result = await page.evaluate(({ sceneId, route }) => {
      const { tools, mcp } = (window as unknown as Studio).electronAPI;
      // Same valid command and arguments as the desktop scene_rename handler.
      const args = { sceneId, newName: 'Chorus' };
      if (route === 'tools.execute') return tools.execute('scene_rename', args);
      if (route === 'mcp.execute') return mcp.execute('scene_rename', args);
      return mcp.callTool('scene_rename', args);
    }, { sceneId, route });
    expect(result, route).toMatchObject({ success: false, unsupported: true, error: expect.stringMatching(/\S/) });
    expect(await sceneName()).toBe('Verse');
  }
  await reopenProject(page, source.projectId);
  expect(await sceneName()).toBe('Verse');
  expect(await freezeSnapshot(page)).toEqual(before);
  await errors.assertClean();
});

type Target = { pluginId: string; sceneId: string; id: string };

test('MIDI writes require a valid clip and the owning plugin, track and scene @web', async ({ page }) => {
  const { source, errors } = await openFreezeProject(page);
  const empty = await addEmptyScene(page);
  const [track, sibling] = source.tracks;
  const before = await freezeSnapshot(page);
  expect(before.tracks).toEqual(source.tracks);
  const replacement = { notes: [{ ...track.notes[0], pitch: 67 }] };
  // Handle the expected refusal in the renderer. Firefox otherwise reports
  // the rejected promise as unhandled before it reaches the test process.
  const write = (target: Target, clip: unknown) => page.evaluate(async ({ target, clip }) => {
    try {
      return await (window as unknown as Studio).electronAPI.pluginHost.invoke(
        target.pluginId, 'writeMidiClip', [target.id, clip], target.sceneId,
      );
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'Error') throw error;
      return { success: false, error: error.message };
    }
  }, { target, clip });
  // A rejected write must not leave an orphan clip that could later appear
  // when a matching track is created or imported.
  const storedClip = (target: Target) => page.evaluate(({ pluginId, sceneId, id }) =>
    (window as unknown as Studio).electronAPI.pluginHost.invoke(
      pluginId, 'getSceneData', [sceneId, 'track:' + id + ':midi'], sceneId,
    ), target);
  const unowned = [
    { ...track, pluginId: '@signalsandsorcery/drum-generator' },
    { ...track, sceneId: empty },
    { ...track, id: 'missing-track' },
  ];
  for (const target of unowned) {
    expect(await storedClip(target)).toBeNull();
    expect(await write(target, replacement)).toEqual({ success: false, error: 'Track is not in the selected scene' });
    expect(await storedClip(target)).toBeNull();
    expect(await freezeSnapshot(page)).toEqual(before);
  }
  for (const invalid of [{}, { notes: [{ ...track.notes[0], pitch: 128 }] }]) {
    expect(await write(track, invalid)).toEqual({ success: false, error: 'These notes could not be written. Try again.' });
    expect(await freezeSnapshot(page)).toEqual(before);
  }

  expect(await write(track, replacement)).toMatchObject({ success: true, trackId: track.id, noteCount: 1 });
  await reopenProject(page, source.projectId);
  const after = await freezeSnapshot(page);
  expect(after.tracks).toEqual([{ ...track, ...replacement }, sibling]);
  for (const target of unowned) expect(await storedClip(target)).toBeNull();
  await errors.assertClean();
});
