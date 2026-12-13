/**
 * @jest-environment node
 *
 * The arranger's scene labels (S-099, found in the live run): the display
 * name; else a legacy human `name`; else "Scene N" by position (the
 * composition's fallback). A new project's default scene has no display name
 * and its `name` column holds the scene's uuid (the standard pattern), which
 * the arranger used to show as the instance label ("A1 0e8581fe-2a8b-…").
 */
import { buildSceneCatalog } from '../arrangement-catalog';
import { seedArrangerProject, type SeededArrangerProject } from './arranger-stem-fixtures';

let p: SeededArrangerProject;

beforeEach(async () => {
  p = await seedArrangerProject('scene-names');
});
afterEach(() => p.destroy());

const names = (): string[] => buildSceneCatalog(p.db, p.projectId).scenes.map((s) => s.name);
const position = (sceneId: string): number =>
  (p.db.prepare(`SELECT position FROM loop_sections WHERE id = ? AND project_id = ?`).get(sceneId, p.projectId) as { position: number }).position;

it('display name first, then a legacy human name; an unnamed scene is "Scene N" by its position — never its uuid', () => {
  expect(names()).toEqual(['Verse', 'Hook']); // legacy human names (no display name)
  p.db.prepare(`UPDATE loop_sections SET display_name = 'Chorus' WHERE id = ? AND project_id = ?`).run(p.sceneA, p.projectId);
  expect(names()).toEqual(['Chorus', 'Hook']);
  p.db.prepare(`UPDATE loop_sections SET display_name = NULL WHERE id = ? AND project_id = ?`).run(p.sceneA, p.projectId);
  p.db
    .prepare(`UPDATE loop_sections SET display_name = NULL, name = ? WHERE id = ? AND project_id = ?`)
    .run(p.sceneB, p.sceneB, p.projectId);
  const got = names();
  expect(got[0]).toBe('Verse');
  expect(got[1]).toBe(`Scene ${position(p.sceneB) + 1}`);
  expect(got.some((n) => n.includes(p.sceneB))).toBe(false);

  // Any uuid-shaped name (not only its own id) and an empty display name fall back the same way.
  p.db
    .prepare(`UPDATE loop_sections SET display_name = '', name = '0e8581fe-2a8b-4deb-9831-22bf0883771f' WHERE id = ? AND project_id = ?`)
    .run(p.sceneA, p.projectId);
  expect(names()[0]).toBe(`Scene ${position(p.sceneA) + 1}`);
});
