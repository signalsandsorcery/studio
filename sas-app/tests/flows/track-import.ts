import { expect, type Page } from '@playwright/test';
import { readMidiFile, unzip } from './midi-files';
import { apiReady, openPanel, project, rows, SYNTH, tracks, type Studio } from './studio-page';

type Api = Studio & { electronAPI: {
  projectBinding: {
    createScene(name: string): Promise<{ success: boolean; id: string }>;
    switchActiveScene(id: string): Promise<boolean>;
    saveSceneContractPrompt(sceneId: string, prompt: string): Promise<{ success: boolean }>;
    saveSceneChordProgression(params: { sceneId: string; chordProgression: {
      key: { tonic: string; mode: string }; chords: { root: string; quality: string; position: number }[];
    } }): Promise<{ success: boolean }>;
  };
  scene: { setBars(id: string, bars: number): Promise<{ success: boolean }> };
  undo: { undo(): Promise<{ ok: boolean }>; redo(): Promise<{ ok: boolean }> };
} };

export interface ImportHost {
  /** Presses the control and answers the ZIP file that the musician then has. */
  savedZip(press: () => Promise<void>): Promise<Buffer>;
  /** The copy is heard, on a host whose synths can sound here. */
  heard?(): Promise<void>;
}

const notesOf = (page: Page, id: string) => page.evaluate(async ({ plugin, id }) => {
  type Notes = { notes: { pitch: number; startBeat: number }[] };
  const api = (window as unknown as Api).electronAPI;
  const scene = (await api.projectBinding.getCurrentProject()).project.active_scene_id;
  // Electron groups notes by clip. Web returns the track's notes directly.
  const midi = await api.pluginHost.invoke(plugin, 'readMidiNotes', [id], scene) as Notes | { clips: Notes[] };
  return ('clips' in midi ? midi.clips.flatMap(clip => clip.notes) : midi.notes)
    .map(({ pitch, startBeat }) => ({ pitch, beat: startBeat })).sort((a, b) => a.beat - b.beat);
}, { plugin: SYNTH, id });

/**
 * The Import button brings a two-bar part into a four-bar scene, where it is repeated, and the Export button saves it
 * as a MIDI file. Start from a new project with one empty scene.
 */
export async function exerciseTrackImport(page: Page, host: ImportHost): Promise<void> {
  const first = (await project(page)).active_scene_id;
  const { source, answer, ready } = await page.evaluate(async ({ plugin, first }) => {
    const api = (window as unknown as Api).electronAPI;
    await api.scene.setBars(first, 2);
    const track = await api.pluginHost.invoke(plugin, 'createTrack', [{ name: 'Lead', role: 'lead' }], first) as { id: string };
    await api.pluginHost.invoke(plugin, 'writeMidiClip', [track.id, { startTime: 0, endTime: 4, tempo: 120, notes: [
      { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }, { pitch: 64, startBeat: 5, durationBeats: 1, velocity: 100 },
    ] }], first);
    const scene = await api.projectBinding.createScene('Answer');
    await api.projectBinding.switchActiveScene(scene.id);
    const bars = await api.scene.setBars(scene.id, 4);
    // The panels stay locked until the scene is described and has chords. A melody is imported only between scenes whose keys agree.
    const key = (sceneId: string, beats: number) => api.projectBinding.saveSceneChordProgression({ sceneId, chordProgression: {
      key: { tonic: 'A', mode: 'minor' }, chords: Array.from({ length: beats }, (_, position) => ({ root: 'A', quality: 'min', position })),
    } });
    const keys = [await key(first, 8), await key(scene.id, 16)];
    const described = await api.projectBinding.saveSceneContractPrompt(scene.id, 'warm lofi');
    return { source: track.id, answer: scene.id, ready: [bars, described, ...keys].map(reply => reply.success) };
  }, { plugin: SYNTH, first });
  expect(ready).toEqual([true, true, true, true]);
  await page.reload();
  await apiReady(page);
  await expect.poll(async () => (await project(page)).active_scene_id).toBe(answer);
  await expect.poll(() => rows(page)).toEqual([]);

  const pick = async () => {
    await openPanel(page, 'synths');
    await page.getByTestId('import-from-scene-synth-button').click();
    await page.locator('[data-testid$="-scene-list"] [data-testid$="-scene"]').first().click();
    return page.locator('[data-testid$="-track-list"] [data-testid$="-track"]').filter({ hasText: 'Lead' });
  };
  await (await pick()).click();
  await expect.poll(async () => (await rows(page)).map(row => row.name), 'the row is shown').toEqual(['Lead']);
  const [copy] = await tracks(page);
  expect(copy.id, 'it is a track of its own').not.toBe(source);
  const repeated = [{ pitch: 60, beat: 0 }, { pitch: 64, beat: 5 }, { pitch: 60, beat: 8 }, { pitch: 64, beat: 13 }];
  expect(await notesOf(page, copy.id), 'two bars, played twice').toEqual(repeated);

  const again = await pick();
  await expect(again, 'it cannot be imported a second time').toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(again).toHaveCount(0);

  const step = (action: 'undo' | 'redo') => page.evaluate(action => (window as unknown as Api).electronAPI.undo[action](), action);
  expect(await step('undo')).toMatchObject({ ok: true });
  await expect.poll(() => rows(page), 'one Undo takes it away').toEqual([]);
  expect(await step('redo')).toMatchObject({ ok: true });
  await expect.poll(async () => (await rows(page)).length).toBe(1);

  await page.reload();
  await apiReady(page);
  await expect.poll(async () => (await rows(page)).map(row => row.name), 'saved').toEqual(['Lead']);
  expect(await notesOf(page, copy.id)).toEqual(repeated);
  await host.heard?.();

  await openPanel(page, 'synths');
  const files = unzip(await host.savedZip(() => page.getByTestId('export-midi-tracks-button').filter({ visible: true }).click()));
  expect([...files.keys()]).toEqual(['Lead.mid']);
  const midi = readMidiFile(files.get('Lead.mid')!);
  expect(midi.notes, 'the file holds the notes').toEqual(repeated);
  expect(midi.bpm).toBeCloseTo((await project(page)).tempo, 1);
}
