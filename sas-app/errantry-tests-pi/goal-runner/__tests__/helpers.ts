/**
 * S-393 test helpers: the shipped goals and thresholds, a fixed clock, a goal from an inline document.
 * No app, no engine, no LLM: everything runs against the fake door.
 */
import * as path from 'path';

import { loadThresholdsFile, type Thresholds } from '../../../src/main/services/mir/thresholds';
import { goalTracePath, loadGoalsDir, parseGoal, type GoalSpec, type LoadedGoal } from '../goal-spec';
import type { Clock } from '../goal-runner';
import { loadTraceFile } from '../cli';
import type { GoalTrace } from '../trace';

export const GOALS_DIR = path.resolve(__dirname, '..', '..', 'goals');
export const THRESHOLDS_FILE = path.resolve(__dirname, '..', '..', '..', 'resources', 'mir', 'thresholds-v1.json');

export function thresholds(): Thresholds {
  return loadThresholdsFile(THRESHOLDS_FILE);
}

export function shippedGoals(): LoadedGoal[] {
  return loadGoalsDir(GOALS_DIR, thresholds());
}

export function shippedGoal(id: string): LoadedGoal {
  const goal = shippedGoals().find((g: LoadedGoal) => g.spec.id === id);
  if (!goal) throw new Error(`no shipped goal ${id}`);
  return goal;
}

export function shippedTrace(goal: LoadedGoal): GoalTrace {
  const file = goalTracePath(goal);
  if (file === null) throw new Error(`goal ${goal.spec.id} has no trace`);
  return loadTraceFile(file);
}

/** A clock that advances 5 ms per read (so durations are positive and identical across runs). */
export function fixedClock(start = Date.UTC(2026, 9, 25, 12, 0, 0)): Clock {
  let t = start;
  return {
    now: (): number => {
      t += 5;
      return t;
    },
  };
}

/** A minimal valid goal document (tests mutate a copy). */
export function minimalGoalDoc(): Record<string, unknown> {
  return {
    version: 'goal-1',
    id: 'tiny',
    title: 'Tiny',
    sentence: 'a 4 bar loop',
    tags: ['test'],
    setup: { project: { kind: 'blank' } },
    budgets: { turns: 5, wallClockSeconds: 30 },
    thresholdsVersion: 'thresholds-v1',
    outcome: {
      version: 'outcome-1',
      clauses: [{ kind: 'bars', mode: 'required', evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 4 }] }],
    },
  };
}

export function goalFromDoc(doc: Record<string, unknown>, file = '/virtual/tiny.goal.yaml'): LoadedGoal {
  const parsed = parseGoal(doc, { thresholds: thresholds() });
  if (!parsed.ok) throw new Error(parsed.errors.join('; '));
  const spec: GoalSpec = parsed.goal;
  return { spec, file, sha256: '0'.repeat(64) };
}

/** What claude prints: two lines for each answer, and the result when it got that far. */
export function claudeStream(answers: number, result?: Record<string, unknown>): string {
  const lines = Array.from({ length: answers }, (_, i) => [1, 2].map(() => ({ type: 'assistant', message: { id: `msg_${i}` } }))).flat();
  return [{ type: 'system', subtype: 'init' }, ...lines, ...(result ? [{ type: 'result', ...result }] : [])].map((e) => `${JSON.stringify(e)}\n`).join('');
}
