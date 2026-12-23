/** create_transition is gone; this checks the tool that replaced it, on a generated project. */
import { expect, test } from './_harness';

test('create_transition_scene makes a 2-bar scene between two scenes and opens it', async ({ page, cli }) => {
  const make = async (name: string) => {
    const r = await cli.execute('scene_create', { name });
    expect(r.success, String(r.error ?? r.message)).toBe(true);
    const track = await cli.execute('dsl_track_create', { name: `${name} lead`, role: 'lead', sceneId: r.changes?.sceneId });
    expect(track.success, String(track.error ?? track.message)).toBe(true);
    return r.changes?.sceneId as string;
  };
  const from = await make('Verse');
  const to = await make('Drop');
  const began = Date.now();
  const r = await cli.execute('create_transition_scene', { fromScene: 'Verse', toScene: 'Drop', barLength: 2 });
  console.log(`LAB-TRANSITION ${Date.now() - began}ms ${JSON.stringify(r).slice(0, 700)}`);
  expect(r.success, String(r.error ?? r.message)).toBe(true);
  expect(r.changes).toMatchObject({ sceneType: 'transition', transitionFromSceneId: from, transitionToSceneId: to, barLength: 2 });
  const project = await page.evaluate(async () => (await (window as any).electronAPI.projectBinding.getCurrentProject()).project);
  const scene = project.scenes.find((s: { id: string }) => s.id === r.changes?.sceneId);
  expect(scene).toBeTruthy();
  expect(project.active_scene_id).toBe(scene.id);
});
