import type { BrowserContext, Dialog, Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';
import { freezeScene, inspectStem, openFreezeProject, trackFreezeState } from './helpers/stem-freeze';

const plugin = '@signalsandsorcery/synth-generator';
const clip = (pitch: number) => ({ notes: [{ pitch, velocity: 98, startBeat: 0.25, durationBeats: 1.5 }] });
type Reply = { success: boolean; error?: string; projectId?: string };
type Track = { id: string; name: string; sceneId: string; pluginId: string };
type Host = { electronAPI: {
  deck: {
    getState(id: string): Promise<{ deck: { activeSceneId: string; loopBars: number; bpm: number } }>;
    getSceneQueue(): Promise<{ playingSceneId: string }>;
    setActiveScene(id: string, scene: string): Promise<Reply>;
    setLoopBars(id: string, bars: number): Promise<Reply>;
    setGlobalBPM(bpm: number): Promise<Reply>;
  };
  engineState: { getState(): Promise<{ activeSceneId: string; tracks: Track[]; transport: { bpm: number } }> };
  binding: {
    newProject(payload: { name: string }): Promise<Reply>;
    saveProject(): Promise<Reply>;
    saveProjectAs(id: string): Promise<Reply>;
    openProject(id: string): Promise<Reply>;
    removeProject(id: string): Promise<Reply>;
    getState(): Promise<{ projects: { id: string; name: string }[] }>;
  };
  projectBinding: {
    createScene(name: string): Promise<Reply & { sceneId: string }>;
    switchActiveScene(id: string): Promise<boolean>;
    deleteScene(id: string): Promise<Reply>;
    getCurrentProject(): Promise<{ project: {
      tempo: number; tracks: Track[]; currentLoop: { tracks: Track[] };
      id: string; name: string; activeSceneId: string; scenes: { id: string; length_bars: number }[];
    } }>;
    getTracks(): Promise<{ tracks: Track[] }>;
  };
  pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], sceneId?: string): Promise<T> };
  undo: { canUndo(): Promise<boolean>; undo(): Promise<Reply> };
  scene: { setBars(id: string, bars: number): Promise<Reply> };
} };

// No Clerk session or remote song is involved, even when testing a deployed build.
test.beforeEach(async ({ webContext }) => {
  await webContext.route('**/s/_/config.json', route => route.fulfill({ json: {} }));
});

async function ready(page: Page) {
  await page.waitForFunction(() => !!(window as unknown as Host).electronAPI?.binding);
}

async function tab(context: BrowserContext) {
  const page = await context.newPage();
  const errors = await launchStudio(page, { e2eTestMode: true, dismissModal: false });
  await ready(page);
  return { page, check: errors.assertClean };
}

async function read(page: Page) {
  return page.evaluate(async () => {
    const { projectBinding, pluginHost } = (window as unknown as Host).electronAPI;
    const { project } = await projectBinding.getCurrentProject();
    const { tracks } = await projectBinding.getTracks();
    return {
      id: project.id, name: project.name, scene: project.activeSceneId,
      scenes: project.scenes.map(s => ({ id: s.id, bars: s.length_bars })),
      tracks: await Promise.all(tracks.map(async ({ id, name, pluginId, sceneId }) => {
        const midi = await pluginHost.invoke<ReturnType<typeof clip>>(pluginId, 'readMidiNotes', [id], sceneId);
        return { id, name, sceneId, pluginId, notes: midi.notes };
      })),
    };
  });
}

type Song = Awaited<ReturnType<typeof read>>;
type Edit =
  | { op: 'new'; name: string; at?: number }
  | { op: 'copy'; id: string; name: string; at?: number }
  | { op: 'open' | 'remove' | 'deleteTrack'; id: string }
  | { op: 'write'; id: string; data: ReturnType<typeof clip> }
  | { op: 'bars'; id: string; bars: number }
  | { op: 'undo' | 'save' };

async function edit(page: Page, change: Edit): Promise<Reply> {
  // A stale writer can be refused before the name prompt appears.
  const accept = (dialog: Dialog) => dialog.accept(change.op === 'copy' ? change.name : undefined);
  if (change.op === 'copy') page.on('dialog', accept);
  try {
    return await page.evaluate(async ({ plugin, change }): Promise<Reply> => {
      const { binding, pluginHost, undo, scene } = (window as unknown as Host).electronAPI;
      const now = Date.now;
      const fixed = 'at' in change ? change.at : undefined;
      if (fixed !== undefined) Date.now = () => fixed;
      try {
        switch (change.op) {
          case 'new': return await binding.newProject({ name: change.name });
          case 'copy': return await binding.saveProjectAs(change.id);
          case 'open': return await binding.openProject(change.id);
          case 'remove': return await binding.removeProject(change.id);
          case 'undo': return await undo.undo();
          case 'save': return await binding.saveProject();
          case 'bars': return await scene.setBars(change.id, change.bars);
          case 'deleteTrack': return await pluginHost.invoke<Reply>(plugin, 'deleteTrack', [change.id]);
          case 'write': return await pluginHost.invoke<Reply>(plugin, 'writeMidiClip', [change.id, change.data]);
        }
      } catch (error) {
        // Plug-in calls can reject. Do not count broken APIs or Playwright
        // failures (navigation, timeouts, closed pages) as a refused edit.
        if (!(error instanceof Error) || error instanceof TypeError ||
            error instanceof ReferenceError || !error.message.trim()) throw error;
        return { success: false, error: error.message };
      } finally {
        if (fixed !== undefined) Date.now = now;
      }
    }, { plugin, change });
  } finally {
    if (change.op === 'copy') page.off('dialog', accept);
  }
}

async function accepted(page: Page, change: Edit) {
  const reply = await edit(page, change);
  expect(reply.success, reply.error).toBe(true);
  return reply;
}

async function refused(page: Page, change: Edit) {
  const reply = await edit(page, change);
  expect(reply, change.op).toMatchObject({ success: false });
}

async function song(page: Page, name: string, pitch: number, at?: number) {
  const created = await accepted(page, { op: 'new', name, at });
  expect(created.projectId).toBeTruthy();
  const empty = await read(page);
  expect(empty).toMatchObject({ id: created.projectId, name, tracks: [] });
  const track = await page.evaluate(plugin => (window as unknown as Host).electronAPI.pluginHost.invoke<Track>(
    plugin, 'createTrack', [{ name: 'Lead', role: 'lead', meta: { presetId: 'lead-bright-square' } }],
  ), plugin);
  expect(track.id).toBeTruthy();
  const source = { ...empty, tracks: [{ id: track.id, name: 'Lead', sceneId: empty.scene, pluginId: plugin, ...clip(pitch) }] };
  await accepted(page, { op: 'write', id: track.id, data: clip(pitch) });
  expect(await read(page)).toEqual(source);
  return source;
}

function withPitch(source: Song, pitch: number) {
  return { ...source, tracks: [{ ...source.tracks[0], ...clip(pitch) }] };
}

test('deck and editor report the same scene, tempo and tracks before and after reload @web', async ({ webContext }) => {
  const { page, check } = await tab(webContext);
  const source = await song(page, 'Shared state', 61);
  const second = await page.evaluate(async () => {
    const { deck, projectBinding } = (window as unknown as Host).electronAPI;
    if (!(await deck.setGlobalBPM(139)).success) throw Error('Tempo not set'); // with one scene; the second one holds it
    const result = await projectBinding.createScene('Chorus');
    if (!result.success || !await projectBinding.switchActiveScene(result.sceneId)) throw Error('Scene unavailable');
    return result.sceneId;
  });
  const view = () => page.evaluate(async () => {
    const { projectBinding, deck, engineState } = (window as unknown as Host).electronAPI;
    const { project } = await projectBinding.getCurrentProject();
    const { deck: playing } = await deck.getState('loop-a');
    const engine = await engineState.getState();
    return {
      scenes: [project.activeSceneId, engine.activeSceneId, playing.activeSceneId, (await deck.getSceneQueue()).playingSceneId],
      bars: playing.loopBars, tempos: [project.tempo, playing.bpm, engine.transport.bpm],
      project: project.tracks.map(t => t.id), active: project.currentLoop.tracks.map(t => t.id),
      engine: engine.tracks.map(t => t.id),
    };
  });
  const ids = [source.tracks[0].id];
  expect((await view()).scenes).toEqual(Array(4).fill(second));
  const changed = await page.evaluate(async scene => {
    const { deck, projectBinding } = (window as unknown as Host).electronAPI;
    const delayed = await deck.setActiveScene('loop-a', scene);
    if (delayed.success || (await projectBinding.getCurrentProject()).project.activeSceneId === scene) {
      throw Error('A delayed deck update overrode the active project scene');
    }
    if (!await projectBinding.switchActiveScene(scene)) throw Error('Scene selection was not saved');
    return [await deck.setActiveScene('loop-a', scene), await deck.setLoopBars('loop-a', 8),
      await deck.setGlobalBPM(150), await deck.setActiveScene('loop-a', 'missing')];
  }, source.scene);
  expect(changed.map(r => r.success)).toEqual([true, true, false, false]);
  const expected = { scenes: Array(4).fill(source.scene), bars: 8, tempos: [139, 139, 139], project: ids, active: ids, engine: ids };
  expect(await view()).toEqual(expected);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready(page);
  expect(await view()).toEqual(expected);
  expect(await read(page)).toMatchObject({ tracks: source.tracks });
  await check();
});

test('a rejected track write rolls back scene deletion including its melody @web', async ({ webContext }) => {
  const { page, check } = await tab(webContext);
  const source = await song(page, 'Protected song', 64);
  await page.evaluate(() => (window as unknown as Host).electronAPI.projectBinding.createScene('Keep'));
  const before = await read(page);
  expect(before.scenes).toHaveLength(2);
  const deleted = await page.evaluate(async sceneId => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.endsWith('sas-web-plugin-state-v1')) throw new DOMException('Storage full', 'QuotaExceededError');
      save.call(this, key, value);
    };
    try {
      return await (window as unknown as Host).electronAPI.projectBinding.deleteScene(sceneId);
    } finally {
      Storage.prototype.setItem = save;
    }
  }, source.scene);
  expect(deleted.success).toBe(false);
  expect(await read(page)).toEqual(before);
  await verifySaved(page, before);
  await check();
});

async function copy(page: Page, source: Song, name: string, at?: number) {
  const reply = await accepted(page, { op: 'copy', id: source.id, name, at });
  if (!reply.projectId || reply.projectId === source.id) throw Error('Save As did not create an independent project');
  const result = { ...source, id: reply.projectId, name };
  expect(await read(page)).toEqual(result);
  return result;
}

// First verify the active song straight from disk, before any open command
// could checkpoint the in-memory tracks. Then do a clean reload of every song.
async function verifySaved(page: Page, active: Song, ...others: Song[]) {
  for (const song of [active, ...others]) {
    if (song !== active) await accepted(page, { op: 'open', id: song.id });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await ready(page);
    expect(await read(page)).toEqual(song);
  }
  const projects = await page.evaluate(async () =>
    (await (window as unknown as Host).electronAPI.binding.getState()).projects.map(project => project.id));
  expect(projects.sort()).toEqual([active, ...others].map(song => song.id).sort());
}

test('a second tab switching projects blocks stale MIDI, deletion, undo and scene edits @web', async ({ webContext }) => {
  const stale = await tab(webContext);
  const seed = await song(stale.page, 'Original', 60);
  await accepted(stale.page, { op: 'bars', id: seed.scene, bars: 8 });
  const a = { ...seed, scenes: [{ id: seed.scene, bars: 8 }] };
  expect(await stale.page.evaluate(() => (window as unknown as Host).electronAPI.undo.canUndo())).toBe(true);
  const live = await tab(webContext);
  expect(await read(live.page)).toEqual(a);
  // Save As keeps the scene and track IDs identical, so missing-track checks
  // alone cannot protect the second project.
  const b = withPitch(await copy(live.page, a, 'Variation'), 72);
  await accepted(live.page, { op: 'write', id: b.tracks[0].id, data: clip(72) });
  await refused(stale.page, { op: 'write', id: a.tracks[0].id, data: clip(48) });
  await refused(stale.page, { op: 'deleteTrack', id: a.tracks[0].id });
  await refused(stale.page, { op: 'undo' });
  await refused(stale.page, { op: 'bars', id: a.scene, bars: 2 });
  await refused(stale.page, { op: 'remove', id: a.id });
  expect(await read(live.page)).toEqual(b);
  await verifySaved(live.page, b, a);
  await stale.check();
  await live.check();
});

test('returning to the same project ID cannot let an older tab reopen or copy stale music @web', async ({ webContext }) => {
  const stale = await tab(webContext);
  const verse = await song(stale.page, 'Verse', 60);
  await accepted(stale.page, { op: 'bars', id: verse.scene, bars: 8 });
  const a = { ...verse, scenes: [{ id: verse.scene, bars: 8 }] };
  expect(await stale.page.evaluate(() => (window as unknown as Host).electronAPI.undo.canUndo())).toBe(true);
  const live = await tab(webContext);
  expect(await read(live.page)).toEqual(a);
  const b = await song(live.page, 'Bridge', 69);
  await accepted(live.page, { op: 'open', id: a.id });
  // The active ID and MIDI now match the stale tab byte for byte. Reopening
  // the same ID must still notice that a different writer switched projects.
  expect(await read(live.page)).toEqual(a);
  await refused(stale.page, { op: 'open', id: a.id });
  await accepted(live.page, { op: 'write', id: a.tracks[0].id, data: clip(62) });
  const downloads: string[] = [];
  stale.page.on('download', file => downloads.push(file.suggestedFilename()));
  await refused(stale.page, { op: 'copy', id: a.id, name: 'Stale copy' });
  await refused(stale.page, { op: 'undo' });
  await verifySaved(live.page, withPitch(a, 62), b);
  expect(downloads).toEqual([]);
  await stale.check();
  await live.check();
});

test('a same-project edit invalidates stale Save, Save As, MIDI and undo without a project switch @web', async ({ webContext }) => {
  const stale = await tab(webContext);
  const initial = await song(stale.page, 'One opening', 60);
  await accepted(stale.page, { op: 'bars', id: initial.scene, bars: 8 });
  const live = await tab(webContext);
  await accepted(live.page, { op: 'write', id: initial.tracks[0].id, data: clip(67) });
  await accepted(live.page, { op: 'bars', id: initial.scene, bars: 9 });
  await accepted(live.page, { op: 'save' });
  const latest = { ...withPitch(initial, 67), scenes: [{ id: initial.scene, bars: 9 }] };
  expect(await read(live.page)).toEqual(latest);
  await refused(stale.page, { op: 'save' });
  await refused(stale.page, { op: 'copy', id: initial.id, name: 'Old take' });
  await refused(stale.page, { op: 'write', id: initial.tracks[0].id, data: clip(61) });
  await refused(stale.page, { op: 'undo' });
  await verifySaved(live.page, latest);
  await stale.check();
  await live.check();
});

test('a stale tab cannot unfreeze a newer take or publish over it @web', async ({ webContext }) => {
  const stale = await webContext.newPage();
  const { source, errors } = await openFreezeProject(stale);
  const live = await tab(webContext);
  const track = source.tracks[0];
  await accepted(live.page, { op: 'write', id: track.id, data: clip(77) });
  expect((await freezeScene(stale, source.sceneId)).success).toBe(false);
  expect((await freezeScene(live.page, source.sceneId)).success).toBe(true);
  const before = await trackFreezeState(live.page, track);
  expect(before?.frozen).toBe(true);
  expect((await freezeScene(stale, source.sceneId, true)).success).toBe(false);
  expect((await trackFreezeState(live.page, track))?.freezeId).toBe(before?.freezeId);
  await inspectStem(live.page, track);
  await live.check();
  await errors.assertClean();
});

for (const locks of ['with', 'without', 'mixed']) {
  test(`concurrent writers accept exactly one take ${locks} Web Locks @web`, async ({ webContext }) => {
    const disableLocks = () => webContext.addInitScript(() => {
      Object.defineProperty(navigator, 'locks', { value: undefined });
    });
    if (locks === 'without') await disableLocks();
    const first = await tab(webContext);
    const a = await song(first.page, 'Other song', 53);
    const b = await song(first.page, 'Shared take', 60);
    if (locks === 'mixed') await disableLocks();
    const second = await tab(webContext);
    for (const { page } of [first, second]) {
      expect(await page.evaluate(() => typeof navigator.locks?.request === 'function'))
        .toBe(locks === 'with' || (locks === 'mixed' && page === first.page));
      expect(await read(page)).toEqual(b);
    }
    const takes = [{ tab: first, pitch: 64 }, { tab: second, pitch: 72 }];
    const replies = await Promise.all(takes.map(({ tab, pitch }) =>
      edit(tab.page, { op: 'write', id: b.tracks[0].id, data: clip(pitch) })));
    expect(replies.map(r => r.success).sort()).toEqual([false, true]);
    const winner = takes[replies.findIndex(r => r.success)];
    const expected = withPitch(b, winner.pitch);
    expect(await read(winner.tab.page)).toEqual(expected);
    await verifySaved(winner.tab.page, expected, a);
    await first.check();
    await second.check();
  });
}

test('same-millisecond New and Save As preserve both original melodies and independent copies @web', async ({ webContext }) => {
  const { page, check } = await tab(webContext);
  const at = Date.now();
  const a = await song(page, 'First', 60, at);
  const b = await song(page, 'Second', 69, at);
  const copyB = await copy(page, b, 'Second copy', at);
  await accepted(page, { op: 'open', id: a.id });
  const copyA = await copy(page, a, 'First copy', at);
  expect(new Set([a.id, b.id, copyA.id, copyB.id]).size).toBe(4);
  await accepted(page, { op: 'write', id: copyA.tracks[0].id, data: clip(70) });
  await verifySaved(page, withPitch(copyA, 70), b, copyB, a);
  await check();
});

test('a malformed guest project index prevents creation without replacing the damaged bytes @web', async ({ webContext }) => {
  const { page, check } = await tab(webContext);
  const a = await song(page, 'First', 60);
  const b = await song(page, 'Second', 69);
  const key = 'studio:v2:guest:sas-browser-projects';
  const original = await page.evaluate(key => localStorage.getItem(key), key);
  if (!original) throw Error('Expected a guest project index');
  try {
    for (const raw of ['[{"id":', '{"projects":[]}']) {
      await page.evaluate(({ key, raw }) => localStorage.setItem(key, raw), { key, raw });
      await refused(page, { op: 'new', name: 'Would overwrite existing songs' });
      expect(await page.evaluate(key => localStorage.getItem(key), key)).toBe(raw);
    }
  } finally {
    await page.evaluate(({ key, original }) => localStorage.setItem(key, original), { key, original });
  }
  await verifySaved(page, b, a);
  await check();
});
