import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { exerciseMusicalContext } from '../flows/musical-context';
import { project } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

type Saved = Promise<{ success: boolean }>;
type Web = { electronAPI: { projectBinding: {
  saveTempo(bpm: number): Saved;
  saveSceneGenre(sceneId: string, genre: string): Saved;
  saveSceneChordProgression(params: {
    sceneId: string;
    chordProgression: { key: { tonic: string; mode: string }; chords: { root: string; quality: string; position: number }[] };
  }): Saved;
} } };

test('musical-context: a tempo, key, chords and genre set through the page API are what the Contract section shows; a track locks the key @web', async ({ page }) => {
  const web = await openNewProject(page, 'Context');
  await exerciseMusicalContext(page, {
    setContext: async ({ bpm, key, chords, genre }) => {
      const sceneId = (await project(page)).active_scene_id;
      // The page API takes a chord for every beat: one chord a bar is that chord four times.
      const beats = chords.flatMap(chord => [chord, chord, chord, chord]).map((chord, position) => {
        const [root, quality] = chord.split(':');
        return { root, quality, position };
      });
      const saved = await page.evaluate(async ({ sceneId, bpm, key, beats, genre }) => {
        const api = (window as unknown as Web).electronAPI.projectBinding;
        return [
          await api.saveTempo(bpm),
          await api.saveSceneChordProgression({ sceneId, chordProgression: { key, chords: beats } }),
          await api.saveSceneGenre(sceneId, genre),
        ];
      }, { sceneId, bpm, key, beats, genre });
      expect(saved).toEqual([expect.objectContaining({ success: true }), expect.objectContaining({ success: true }), expect.objectContaining({ success: true })]);
    },
    addTrack: async name => { await web.plugin('createTrack', [{ name, role: 'lead' }]); },
  });
});
