/** The scene row that the anchor mix reads from a project of the old kind; an in-memory database, nothing else. */
import { describe, expect, it, jest } from '@jest/globals';
import { createTestDatabase, seedProject, seedScene } from '../../../test/helpers/create-test-database';
import { readSceneRow } from '../transition-designer-service';

jest.mock('../llm-service', () => ({ getLLMService: () => ({}) }));

describe('readSceneRow', () => {
  it('reads transition metadata of its own project only', async () => {
    const db = await createTestDatabase();
    const project = seedProject(db, { tempo: 120, active_scene_id: null });
    const [from, to, transition] = ['Verse', 'Drop', 'Verse → Drop'].map((display_name) => seedScene(db, project.id, { name: display_name, display_name, length_bars: 4 }));
    db.prepare("UPDATE loop_sections SET scene_type = 'transition', transition_from_scene_id = ?, transition_to_scene_id = ? WHERE id = ?").run(from.id, to.id, transition.id);
    expect(readSceneRow(db, project.id, transition.id)).toEqual({
      dbSceneId: transition.id, name: 'Verse → Drop', sceneType: 'transition', fromSceneId: from.id, toSceneId: to.id, bars: 4, timeSignature: '4/4',
    });
    expect(readSceneRow(db, 'other-project', transition.id)).toBeNull();
    expect(readSceneRow(db, project.id, from.id)?.sceneType).toBe('scene');
  });
});
