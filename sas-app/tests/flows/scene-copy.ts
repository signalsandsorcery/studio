import { expect, type Page } from '@playwright/test';
import { openPanel } from './studio-page';

type Track = { id: string; name: string };
type Studio = { electronAPI: {
  projectBinding: {
    getCurrentProject(): Promise<{ project: { active_scene_id: string; scenes: { id: string }[] } }>;
    saveSceneContractPrompt(sceneId: string, prompt: string): Promise<{ success: boolean }>;
  };
  pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[]): Promise<T> };
} };

const plugin = '@signalsandsorcery/synth-generator';
const names = ['First', 'Second', 'Third'];

const sceneIds = (page: Page) => page.evaluate(async () => {
  const { project } = await (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject();
  return { active: project.active_scene_id, all: project.scenes.map(s => s.id) };
});
const tracks = (page: Page) => page.evaluate(async plugin =>
  (await (window as unknown as Studio).electronAPI.pluginHost.invoke<Track[]>(plugin, 'getPluginTracks', []))
    .map(({ id, name }) => ({ id, name })), plugin);
const pitches = (page: Page, ids: string[]) => page.evaluate(({ plugin, ids }) => Promise.all(ids.map(async id => {
  // Electron groups notes by clip. Web returns the track's notes directly.
  type Midi = { clips: { notes: { pitch: number }[] }[] } | { notes: { pitch: number }[] };
  const midi = await (window as unknown as Studio).electronAPI.pluginHost.invoke<Midi>(plugin, 'readMidiNotes', [id]);
  return ('clips' in midi ? midi.clips.flatMap(clip => clip.notes) : midi.notes).map(note => note.pitch);
})), { plugin, ids });
/** The musician's view: track names from top to bottom. */
const shown = (page: Page) => page.getByTestId('sdk-track-row').filter({ visible: true }).evaluateAll((rows, names) =>
  rows.map(row => {
    const text = [row.textContent, ...[...row.querySelectorAll('input, [title]')].map(n =>
      (n as HTMLInputElement).value || n.getAttribute('title'))].join(' ');
    return names.find(name => text.includes(name)) ?? text;
  }), names);

/** Start from a new project with one empty scene. A double click on Duplicate makes one copy, in its source's order. */
export async function exerciseSceneCopy(page: Page) {
  // After a reload the page's API arrives a moment after the load event (seen on WebKit).
  await page.waitForFunction(() => !!(window as unknown as Partial<Studio>).electronAPI?.projectBinding);
  const source = await sceneIds(page);
  expect(source.all).toHaveLength(1);
  for (const [i, name] of names.entries()) {
    await page.evaluate(async ({ plugin, name, pitch }) => {
      const host = (window as unknown as Studio).electronAPI.pluginHost;
      const track = await host.invoke<Track>(plugin, 'createTrack', [{ name, role: 'lead' }]);
      await host.invoke(plugin, 'writeMidiClip', [track.id, { startTime: 0, endTime: 8, tempo: 120,
        notes: [{ pitch, startBeat: 0, durationBeats: 1, velocity: 100 }] }]);
    }, { plugin, name, pitch: 60 + i });
  }
  // The panels stay locked until the scene is described.
  expect(await page.evaluate(id => (window as unknown as Studio).electronAPI.projectBinding
    .saveSceneContractPrompt(id, 'warm lofi'), source.active)).toMatchObject({ success: true });
  await page.reload();
  await openPanel(page, 'synths');
  await expect.poll(() => shown(page)).toHaveLength(names.length);
  const before = { shown: await shown(page), tracks: await tracks(page) };
  expect(before.shown.slice().sort()).toEqual(names.slice().sort());
  const notes = await pitches(page, before.tracks.map(t => t.id));
  expect(notes.flat().sort()).toEqual([60, 61, 62]);

  // No wait for the status pill: copying a scene needs no synth or presets, and a host without them
  // (a test runner with no plugins) never shows "All Systems Connected". The click waits for its button.
  const scenes = page.getByTestId('accordion-header-scenes');
  if (await scenes.getAttribute('aria-expanded') === 'false') await scenes.click();
  await page.getByTitle(/^Duplicate /).filter({ visible: true }).first().dblclick();
  await expect.poll(async () => (await sceneIds(page)).active).not.toBe(source.active);
  // Long enough for a second copy to land.
  await page.waitForTimeout(1500);
  const copied = await sceneIds(page);
  expect.soft(copied.all, 'One gesture, one copy').toHaveLength(2);
  await openPanel(page, 'synths');
  await expect.poll(() => shown(page)).toHaveLength(names.length);
  expect.soft(await shown(page), 'Displayed order equals the source').toEqual(before.shown);
  const copy = await tracks(page);
  expect.soft(copy.map(t => t.name.replace(/ \(copy\)$/, ''))).toEqual(before.tracks.map(t => t.name));
  expect.soft(await pitches(page, copy.map(t => t.id)), 'The copy keeps its notes').toEqual(notes);
  expect(copy.some(t => before.tracks.some(s => s.id === t.id)), 'The copy has its own tracks').toBe(false);
}
