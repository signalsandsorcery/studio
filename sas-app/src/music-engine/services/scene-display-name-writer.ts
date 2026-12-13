/**
 * The ONE writer of a scene's user-facing label (S-396; the M0 invariant "one field per concept").
 *
 * A scene's label is `loop_sections.display_name` — what every reader shows first (the scene card, the navigator,
 * export labels, the arranger catalogue and snapshot, the inspect / scene tools: `display_name || name`). `name` is
 * NOT a label: it holds the scene's DB UUID, which is also the engine scene's name (the join key every scene tool
 * resolves through). The agent tool (scene_rename), the scene card's editor (`updateSceneDisplayName`) and the
 * legacy `renameScene` all write through here, so a rename from any surface is the rename every surface shows.
 * Project-scoped (CLAUDE.md). Returns the rows changed (0 = no such scene in the project).
 */
import type Database from 'better-sqlite3';

export const SCENE_LABEL_UPDATE_SQL = 'UPDATE loop_sections SET display_name = ? WHERE id = ? AND project_id = ?';

export function writeSceneDisplayName(db: Database.Database, projectId: string, sceneId: string, label: string | null): number {
  return db.prepare(SCENE_LABEL_UPDATE_SQL).run(label, sceneId, projectId).changes;
}
