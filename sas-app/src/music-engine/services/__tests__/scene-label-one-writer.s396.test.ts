/**
 * @jest-environment node
 *
 * S-396 (mgmt: one field per concept): a scene's label is `display_name`, written through ONE writer (the agent
 * tool's; S-591C step 3: the binding service's updateSceneDisplayName / renameScene went with the retired store). Proven on a real in-memory DB: whichever surface renames
 * last is what every reader shows (`getSceneDisplayName` = display_name || name); `name` — the scene's UUID key —
 * is never touched; another project's scene with the same id is never written.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type Database from 'better-sqlite3';
import { createTestDatabase, seedProject, seedScene } from '../../../test/helpers/create-test-database';
import { SCENE_LABEL_UPDATE_SQL, writeSceneDisplayName } from '../scene-display-name-writer';
import { getSceneDisplayName } from '../../../shared/utils/scene-display-name';

let db: Database.Database;
let projectId: string;
let sceneId: string;
let uuidKey: string;

function label(): string {
  const row = db.prepare('SELECT name, display_name FROM loop_sections WHERE id = ? AND project_id = ?').get(sceneId, projectId) as {
    name: string;
    display_name: string | null;
  };
  expect(row.name).toBe(uuidKey); // the key never changes
  return getSceneDisplayName({ name: row.name, displayName: row.display_name });
}

beforeEach(async () => {
  db = await createTestDatabase();
  projectId = seedProject(db, { name: 'P' }).id;
  const scene = seedScene(db, projectId, { display_name: null as unknown as string });
  sceneId = scene.id;
  uuidKey = scene.name;
});
afterEach(() => {
  db.close();
});

describe('one label writer for every rename surface (S-396)', () => {
  it('rename → rename: the latest always shows, the UUID key never moves', () => {
    expect(writeSceneDisplayName(db, projectId, sceneId, 'Verse (agent)')).toBe(1);
    expect(label()).toBe('Verse (agent)');
    expect(writeSceneDisplayName(db, projectId, sceneId, 'Verse (agent 2)')).toBe(1);
    expect(label()).toBe('Verse (agent 2)');
  });

  it('project-scoped: the same scene id in another project is never written', () => {
    const other = seedProject(db, { name: 'Q' }).id;
    expect(writeSceneDisplayName(db, other, sceneId, 'nope')).toBe(0);
    expect(label()).not.toBe('nope');
  });

  it('the agent tool writes through the same statement', () => {
    expect(SCENE_LABEL_UPDATE_SQL).toBe('UPDATE loop_sections SET display_name = ? WHERE id = ? AND project_id = ?');
  });
});
