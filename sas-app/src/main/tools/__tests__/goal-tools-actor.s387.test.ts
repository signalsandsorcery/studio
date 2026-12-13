/**
 * @jest-environment node
 *
 * S-388 on S-387: goal events record the structured Actor of the tool call (participant, run) beside the legacy
 * provenance. Real registry; S-591C: on a project of the engine core, over the core goal fold (its in-memory fold DB
 * over an in-memory fake of the core's goals ledger). The music DB is never opened.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';
import type { Actor } from '../../../shared/types/actor';

type State = { id: string; openedAt: number; openEpoch: string; readOnly: boolean };
const projectId = 'core:/lab/One.sasproject';
const STATE: State = { id: projectId, openedAt: 1, openEpoch: 'epoch-1', readOnly: false };
const DOC = { project: { name: 'One', decks: [{ id: 'loop-a', scenes: [{ id: 'scene-1', name: 'Verse', tracks: [] }] }] }, session: { decks: { 'loop-a': { activeSceneId: null } } } };

jest.mock('../../services/core-document-runtime', () => {
  const actual = jest.requireActual<Record<string, unknown>>('../../services/core-document-runtime');
  return { ...actual, activeCoreDocument: () => ({ state: STATE, doc: DOC, store: {} }) };
});
jest.mock('../../services/core-project-state', () => {
  const actual = jest.requireActual<Record<string, unknown>>('../../services/core-project-state');
  return { ...actual, isCoreProjectOpen: () => true, getCurrentCoreProject: () => STATE };
});
jest.mock('../lib/prerequisites', () => {
  const actual = jest.requireActual<Record<string, unknown>>('../lib/prerequisites');
  return { ...actual, requireProjectAsync: async () => ({ ok: true, project: { id: projectId, name: 'One', activeSceneId: null } }) };
});

import { ToolRegistry } from '../../services/tool-registry';
import { goalTools } from '../goal-tools';
import { _setCoreGoalFoldFactoryForTests } from '../../services/goals/core-goal-ledger';
import { coreGoalFolds, type CoreGoalFolds } from '../../../test/helpers/core-goal-fold-fixtures';

let folds: CoreGoalFolds;
/** The core goal fold's database (the core path's in-memory fold DB): the event rows the tools wrote. */
const foldDb = (): Database.Database => {
  const fold = folds.folds.get(projectId);
  if (!fold) throw new Error('no fold was made');
  return fold.db;
};

const DOOR: Actor = { participantId: 'local:cli-door', kind: 'agent', surface: 'http', verified: true, runId: 'run_42' };

describe('goal events carry the Actor (S-387 + S-388)', () => {
  beforeEach(() => {
    folds = coreGoalFolds(() => ({ scenes: [{ id: 'scene-1', trackIds: [] }] }));
    _setCoreGoalFoldFactoryForTests(folds.factory);
    ToolRegistry.getInstance().clear();
    ToolRegistry.getInstance().registerAll(goalTools, { scope: 'project' });
  });
  afterEach(() => {
    _setCoreGoalFoldFactoryForTests(null);
    ToolRegistry.getInstance().clear();
  });

  it('goal_create through the door records participant, actor and run', async () => {
    const r = await ToolRegistry.getInstance().execute('goal_create', { brief: 'a 16 bar break beat in C minor' }, { actor: DOOR });
    expect(r.success).toBe(true);
    const row = foldDb()
      .prepare(`SELECT participant_id, provenance, actor_json, run_id FROM goal_events WHERE project_id = ? ORDER BY seq LIMIT 1`)
      .get(projectId) as { participant_id: string | null; provenance: string | null; actor_json: string | null; run_id: string | null };
    expect(row.participant_id).toBe('local:cli-door');
    expect(row.provenance).toBe('agent');
    expect(row.run_id).toBe('run_42');
    expect(JSON.parse(row.actor_json ?? 'null')).toEqual(DOOR);
  });

  it('a provenance-only caller gets the lifted actor (participant local:owner for the UI)', async () => {
    await ToolRegistry.getInstance().execute('goal_create', { brief: 'mine' }, { provenance: 'user' });
    const row = foldDb()
      .prepare(`SELECT participant_id, provenance FROM goal_events WHERE project_id = ? ORDER BY seq LIMIT 1`)
      .get(projectId) as { participant_id: string | null; provenance: string | null };
    expect(row).toEqual({ participant_id: 'local:owner', provenance: 'user' });
  });
});
