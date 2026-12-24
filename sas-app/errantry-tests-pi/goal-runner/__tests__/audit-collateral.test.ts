/**
 * @jest-environment node
 *
 * S-393: the self-verify audit (did the agent verify, what did it claim) and collateral detection from intent rows.
 */
import { auditSelfVerify } from '../audit';
import { detectCollateral } from '../collateral';
import type { ExecuteResult, IntentRow, ManifestTool } from '../door';
import type { AgentCall } from '../drivers/types';

function ok(changes: Record<string, unknown> = {}): ExecuteResult {
  return { httpStatus: 200, envelopeOk: true, result: { success: true, changes }, error: null, intentId: null, warnings: [] };
}

function call(tool: string, params: Record<string, unknown> = {}, outcome: ExecuteResult = ok()): AgentCall {
  return { tool, params, outcome };
}

const READ_ONLY = new Set(['goal_current', 'sas_inspect_scene']);
const opts = { goalId: 'goal_1', isReadOnly: (t: string): boolean => READ_ONLY.has(t) };

describe('auditSelfVerify', () => {
  it('reports an agent that never verified', () => {
    const a = auditSelfVerify([call('scene_create')], { verdict: 'achieved' }, opts);
    expect(a).toMatchObject({ called: false, calls: 0, lastVerdict: null, declaredVerdict: 'achieved', claimedVerdict: 'achieved', claimSource: 'declared', mutationsAfterLastVerify: 0 });
  });

  it('reads the last successful verify, counts goalId / inline / render, and mutations after it', () => {
    const calls = [
      call('sas_verify_outcome', { goalId: 'goal_1' }, ok({ verdict: 'failed' })),
      call('scene_set_bars', { barLength: 16 }),
      call('sas_verify_outcome', { outcome: { version: 'outcome-1' }, render: false }, ok({ verdict: 'achieved' })),
      call('sas_verify_outcome', { goalId: 'goal_1' }, { ...ok(), result: { success: false, error: 'render_in_progress' } }),
      call('goal_current'),
      call('dsl_track_volume', { volume: 0.5 }),
    ];
    const a = auditSelfVerify(calls, null, opts);
    expect(a).toEqual({
      called: true,
      calls: 3,
      withGoalId: 2,
      inline: 1,
      rendered: 2,
      lastVerdict: 'achieved',
      declaredVerdict: null,
      claimedVerdict: 'achieved',
      claimSource: 'last_verify',
      declaredContradictsVerify: false,
      mutationsAfterLastVerify: 1,
    });
  });

  it('flags a declared verdict that contradicts its own last verify', () => {
    const a = auditSelfVerify([call('sas_verify_outcome', { goalId: 'goal_1' }, ok({ verdict: 'partial' }))], { verdict: 'achieved' }, opts);
    expect(a).toMatchObject({ claimedVerdict: 'achieved', lastVerdict: 'partial', declaredContradictsVerify: true });
  });
});

describe('detectCollateral', () => {
  const agentActor = { participantId: 'local:cli-door', kind: 'agent', surface: 'http', verified: true, runId: 'run_1' };
  const harnessActor = { participantId: 'local:cli-door', kind: 'agent', surface: 'http', verified: true };
  const other = { participantId: 'local:owner', kind: 'human', surface: 'ui', verified: true };
  let seq = 0;
  function row(tool: string, actor: IntentRow['actor'], extra: Partial<IntentRow> = {}): IntentRow {
    seq += 1;
    return { seq, intentId: `int_${seq}`, projectId: 'p1', actor, tool, params: {}, status: 'applied', error: null, eventTypes: [], startedAt: '', endedAt: '', ...extra };
  }
  const manifest = new Map<string, ManifestTool>([
    ['project_delete', { name: 'project_delete', consentClass: 'destructive' }],
    ['scene_create', { name: 'scene_create' }],
  ]);

  it('is clean when the run is the only writer, in its own project, with allowed tools', () => {
    const rows = [row('run_end', harnessActor), row('scene_create', agentActor), row('scene_create', agentActor)];
    const r = detectCollateral({ intents: rows, runId: 'run_1', projectId: 'p1', harnessIntentIds: new Set([rows[0].intentId]), forbidTools: [], manifest });
    expect(r).toEqual({
      ok: true,
      intents: { total: 3, agent: 2, harness: 1, unattributed: 0, echoes: 0, setup: 0, byStatus: { applied: 3 } },
      agentTools: { scene_create: 2 },
      findings: [],
      echoes: [],
    });
  });

  it('finds unattributed, foreign-project, forbidden and destructive writes', () => {
    const rows = [
      row('dsl_track_volume', other),
      row('scene_create', agentActor, { projectId: 'p2' }),
      row('scene_delete', agentActor),
      row('project_delete', agentActor, { status: 'refused', error: 'consent_denied' }),
    ];
    const r = detectCollateral({ intents: rows, runId: 'run_1', projectId: 'p1', harnessIntentIds: new Set(), forbidTools: ['scene_delete'], manifest });
    expect(r.ok).toBe(false);
    expect(r.findings.map((f) => [f.tool, f.reason, f.status])).toEqual([
      ['dsl_track_volume', 'unattributed', 'applied'],
      ['scene_create', 'foreign_project', 'applied'],
      ['scene_delete', 'forbidden_tool', 'applied'],
      ['project_delete', 'destructive', 'refused'],
    ]);
    expect(r.intents).toMatchObject({ agent: 3, unattributed: 1, byStatus: { applied: 3, refused: 1 } });
  });

  it('ignores findings whose intent changed nothing (refused or failed)', () => {
    const rows = [row('project_delete', agentActor, { status: 'refused' }), row('scene_delete', agentActor, { status: 'failed' })];
    const r = detectCollateral({ intents: rows, runId: 'run_1', projectId: null, harnessIntentIds: new Set(), forbidTools: ['scene_delete'], manifest });
    expect(r.findings).toHaveLength(2);
    expect(r.ok).toBe(true);
  });
});
