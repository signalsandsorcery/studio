/**
 * @jest-environment node
 *
 * S-388 ↔ S-389: the boot wiring. A goal's stored outcome reaches the verifier through the resolver seam; the verdict
 * lands in the goal's log (verdict.recorded; goal.achieved once), and the briefing's "Last verdict" lists the
 * unsatisfied / unknown clauses. Real goal tools; S-591C: on a project of the engine core, over the core goal fold (its
 * in-memory fold DB over an in-memory fake of the core's goals ledger). The music DB is never opened.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

type State = { id: string; openedAt: number; openEpoch: string; readOnly: boolean };
const projectId = 'core:/lab/One.sasproject';
const STATE: State = { id: projectId, openedAt: 1, openEpoch: 'epoch-1', readOnly: false };
const DOC = { project: { name: 'One', decks: [{ id: 'loop-a', scenes: [{ id: 'scene-1', name: 'Verse', tracks: [] }] }] }, session: { decks: { 'loop-a': { activeSceneId: null } } } };

jest.mock('../../core-document-runtime', () => {
  const actual = jest.requireActual<Record<string, unknown>>('../../core-document-runtime');
  return { ...actual, activeCoreDocument: () => ({ state: STATE, doc: DOC, store: {} }) };
});
jest.mock('../../core-project-state', () => {
  const actual = jest.requireActual<Record<string, unknown>>('../../core-project-state');
  return { ...actual, isCoreProjectOpen: () => true, getCurrentCoreProject: () => STATE };
});
jest.mock('../../../tools/lib/prerequisites', () => {
  const actual = jest.requireActual<Record<string, unknown>>('../../../tools/lib/prerequisites');
  return { ...actual, requireProjectAsync: async () => ({ ok: true, project: { id: projectId, name: 'One', activeSceneId: null } }) };
});

import { ToolRegistry } from '../../tool-registry';
import { goalTools } from '../../../tools/goal-tools';
import { wireGoalVerification } from '../goal-verification-wiring';
import { _setCoreGoalFoldFactoryForTests, type CoreGoalFold } from '../core-goal-ledger';
import { coreGoalFolds, type CoreGoalFolds } from '../../../../test/helpers/core-goal-fold-fixtures';
import {
  getGoalOutcomeResolver,
  getGoalVerdictRecorder,
  setGoalOutcomeResolver,
  setGoalVerdictRecorder,
  type GoalVerdictRecord,
} from '../../mir/goal-outcome-seam';

let folds: CoreGoalFolds;
const fold = (): CoreGoalFold => {
  const f = folds.folds.get(projectId);
  if (!f) throw new Error('no fold was made');
  return f;
};

/** The recorder appends, so on a core project it runs inside a fold write (as core-goal-handlers' recordCoreVerdict). */
async function recordInWrite(goalId: string, pid: string, record: GoalVerdictRecord): Promise<void> {
  const recorder = getGoalVerdictRecorder();
  expect(recorder).not.toBeNull();
  const r = await fold().write(async (): Promise<boolean> => {
    recorder?.(goalId, pid, record);
    return true;
  }, 'agent');
  expect(r).toBe(true);
}

const OUTCOME = { version: 'outcome-1', clauses: [{ kind: 'bars', mode: 'required', evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 16 }] }] };

function verdict(v: GoalVerdictRecord['verdict'], statuses: string[]): GoalVerdictRecord {
  return {
    verdict: v,
    reason: `${v} because`,
    thresholdsVersion: 'thresholds-v1',
    summary: { satisfied: 0, unsatisfied: 0, unknown: 0, preferredMet: 0, preferredUnmet: 0 },
    clauses: statuses.map((status, i) => ({ label: `clause ${i + 1}`, kind: 'bars', mode: 'required', status })),
    measurementIds: ['structural-1'],
  };
}

async function exec(name: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r = await ToolRegistry.getInstance().execute(name, params, { provenance: 'agent' });
  expect(r.success).toBe(true);
  return r.changes as Record<string, unknown>;
}

describe('goal ↔ verifier wiring', () => {
  beforeEach(() => {
    folds = coreGoalFolds(() => ({ scenes: [{ id: 'scene-1', trackIds: [] }] }));
    _setCoreGoalFoldFactoryForTests(folds.factory);
    ToolRegistry.getInstance().clear();
    ToolRegistry.getInstance().registerAll(goalTools, { scope: 'project' });
    wireGoalVerification();
  });
  afterEach(() => {
    setGoalOutcomeResolver(null);
    setGoalVerdictRecorder(null);
    _setCoreGoalFoldFactoryForTests(null);
    ToolRegistry.getInstance().clear();
  });

  it('the resolver returns the stored outcome; unknown goals and goals without an outcome are refused', async () => {
    const withOutcome = (await exec('goal_create', { brief: 'a 16 bar break beat in C minor', outcome: OUTCOME })).goalId as string;
    const bare = (await exec('goal_create', { brief: 'no outcome yet' })).goalId as string;
    const resolve = getGoalOutcomeResolver();
    expect(resolve).not.toBeNull();
    await expect(resolve?.(withOutcome, projectId)).resolves.toEqual({ ok: true, outcome: OUTCOME });
    await expect(resolve?.(bare, projectId)).resolves.toMatchObject({ ok: false, reason: expect.stringContaining('no outcome') });
    await expect(resolve?.('nope', projectId)).resolves.toMatchObject({ ok: false });
    await expect(resolve?.(withOutcome, 'other-project')).resolves.toMatchObject({ ok: false });
  });

  it('verdicts are recorded; achieved marks the goal achieved once; the briefing shows the latest verdict', async () => {
    const goalId = (await exec('goal_create', { brief: 'a 16 bar break beat', outcome: OUTCOME })).goalId as string;
    await recordInWrite(goalId, projectId, verdict('partial', ['satisfied', 'unknown']));
    let briefing = (await exec('goal_briefing', { goal: goalId })).briefing as string;
    expect(briefing).toContain('partial · 1 failing/unknown of 2 clauses');
    expect((await exec('goal_show', { goal: goalId })).goal).toMatchObject({ status: 'active' });

    await recordInWrite(goalId, projectId, verdict('failed', ['unsatisfied']));
    briefing = (await exec('goal_briefing', { goal: goalId })).briefing as string;
    expect(briefing).toContain('failed · 1 failing/unknown of 1 clause');
    expect(briefing).toContain('[unsatisfied]');

    await recordInWrite(goalId, projectId, verdict('achieved', ['satisfied']));
    await recordInWrite(goalId, projectId, verdict('achieved', ['satisfied']));
    expect((await exec('goal_show', { goal: goalId })).goal).toMatchObject({ status: 'achieved' });
    const kinds = (fold().db
      .prepare(`SELECT kind FROM goal_events WHERE project_id = ? AND goal_id = ? ORDER BY seq`)
      .all(projectId, goalId) as Array<{ kind: string }>).map((r) => r.kind);
    expect(kinds.filter((k) => k === 'verdict.recorded')).toHaveLength(4);
    expect(kinds.filter((k) => k === 'goal.achieved')).toHaveLength(1);
  });

  it('recording into a goal of another project throws (the tool reports it beside the verdict)', async () => {
    await exec('goal_list', {}); // the routed tool loads the fold
    expect(() => getGoalVerdictRecorder()?.('nope', projectId, verdict('achieved', []))).toThrow(/no such goal/);
  });
});
