/**
 * Goal ledger tools (S-388, Chat-to-DAW M0 track E): `sas goal …` and `sas memory …`.
 *
 * A goal is the user's words (verbatim), an outcome spec, and the decisions, blockers, scope claims
 * and memories gathered while working it. Any agent resumes a goal from `goal_briefing` (≈6 KB,
 * deterministic) instead of a blank slate. The log (`goal_events`) is the truth; the head is a fold
 * of it (`goal_rebuild` proves it). Rules live in `services/goals/goal-operations.ts`; this file
 * maps them onto the registry: project-scoped, deferred (reach via tool_search / `sas goal …`),
 * read tools `readOnly`, mutations emit `goal:*` / `memory:*` domain events.
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import type { ClarificationOption, NextStep } from '../../shared/types/tool-result';
import { makeDomainEvent, type DomainEvent } from '../../shared/types/domain-events';
import {
  CLAIM_MODES,
  GOAL_BLOCKER_KINDS,
  GOAL_ORIGINS,
  GOAL_STATUSES,
  MEMORY_KINDS,
  MEMORY_SCOPES,
  MEMORY_SOURCES,
  WRITABLE_MEMORY_SCOPES,
  type ClaimMode,
  type GoalBlockerKind,
  type GoalHead,
  type GoalOrigin,
  type GoalScopeClaim,
  type GoalStatus,
  type Memory,
  type MemoryKind,
  type MemoryScope,
  type MemorySource,
} from '../../shared/types/goal-ledger.types';
import { mkRemediation } from '../services/next-steps-engine';
import { requireProjectAsync } from './lib/prerequisites';
import { goalContext, openGoalLedger } from '../services/goals/goal-ledger';
import { GoalLedgerError } from '../services/goals/goal-store';
import {
  abandonGoal,
  activateGoal,
  createGoal,
  loadBriefingSnapshot,
  parkGoal,
  recordDecision,
  resolveCurrentGoal,
  resolveGoalRef,
  updateGoal,
  type GoalContext,
  type GoalResolution,
} from '../services/goals/goal-operations';
import { buildGoalBriefing, briefingSha256, utf8Bytes } from '../services/goals/goal-briefing';
import { headBlockers, headOutcome, headPinnedCheckpoints } from '../services/goals/goal-reducer';
import { isMemorySubject } from '../services/goals/memory-store';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';

// ── input readers ────────────────────────────────────────────────────────────

function optString(params: Record<string, unknown>, key: string): string | undefined {
  const v = params[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function optStringArray(params: Record<string, unknown>, key: string): string[] | undefined {
  const v = params[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') return v.split(',').map((s: string): string => s.trim()).filter((s: string): boolean => s.length > 0);
  if (Array.isArray(v)) return v.filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim());
  return undefined;
}

function optEnum<T extends string>(params: Record<string, unknown>, key: string, allowed: readonly T[]): T | undefined | 'invalid' {
  const v = params[key];
  if (v === undefined || v === null || v === '') return undefined;
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : 'invalid';
}

/**
 * An object / array param. A string is parsed as JSON when it looks like JSON (the in-tree `sas`
 * binary and plain HTTP callers send structured flags as strings); otherwise it is the value itself.
 */
function optStructured(params: Record<string, unknown>, key: string): unknown {
  const v = params[key];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'string' && /^\s*[[{]/.test(v)) {
    try {
      return JSON.parse(v) as unknown;
    } catch {
      return v;
    }
  }
  return v;
}

function optArray(params: Record<string, unknown>, key: string): unknown[] | undefined {
  const v = optStructured(params, key);
  if (v === undefined) return undefined;
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') return v.split(',').map((s: string): string => s.trim()).filter((s: string): boolean => s.length > 0);
  return [v];
}

// ── envelopes ───────────────────────────────────────────────────────────────

function invalid(action: string, message: string, fix?: string): OperationResult {
  return {
    success: false,
    action,
    message,
    error: 'invalid_input',
    remediation: mkRemediation('validation_failed', { reason: message, ...(fix ? { fix } : {}) }),
  };
}

function ledgerFailure(action: string, err: unknown): OperationResult {
  if (!(err instanceof GoalLedgerError)) throw err;
  switch (err.code) {
    case 'no_ledger':
      return {
        success: false,
        action,
        message: err.message,
        error: 'goal_ledger_unavailable',
        remediation: mkRemediation('unsupported_value', {
          reason: err.message,
          fix: `Update ${APP_DISPLAY_NAME}: this build’s database has no goal ledger.`,
        }),
      };
    case 'goal_not_found':
      return {
        success: false,
        action,
        message: err.message,
        error: 'goal_not_found',
        remediation: mkRemediation('validation_failed', {
          reason: err.message,
          fix: 'List this project’s goals and pass one of their ids.',
          cli: 'sas goal list',
          mcp: { tool: 'goal_list', args: {} },
        }),
      };
    case 'memory_not_found':
      return {
        success: false,
        action,
        message: err.message,
        error: 'memory_not_found',
        remediation: mkRemediation('validation_failed', {
          reason: err.message,
          fix: 'Query this project’s memories and pass one of their ids.',
          cli: 'sas memory query',
          mcp: { tool: 'memory_query', args: {} },
        }),
      };
    case 'conflict':
      return {
        success: false,
        action,
        message: err.message,
        error: 'goal_conflict',
        remediation: mkRemediation('validation_failed', { reason: err.message, fix: 'Pick another scope, or release it from the goal that holds it.' }),
      };
    case 'invalid':
    default:
      return invalid(action, err.message);
  }
}

function goalSummary(head: GoalHead, claims: readonly GoalScopeClaim[] = []): Record<string, unknown> {
  return {
    id: head.id,
    title: head.title,
    status: head.status,
    statusReason: head.statusReason,
    origin: head.origin,
    parentGoalId: head.parentGoalId,
    outcomeVersion: head.outcomeVersion,
    headSeq: head.headSeq,
    claims: claims.filter((c) => c.releasedAt === null).map((c) => ({ scopeKind: c.scopeKind, scopeId: c.scopeId, mode: c.mode })),
    updatedAt: head.updatedAt,
  };
}

function memorySummary(m: Memory): Record<string, unknown> {
  return {
    id: m.id,
    scope: m.scope,
    goalId: m.goalId,
    kind: m.kind,
    statement: m.statement,
    source: m.source,
    confidence: m.confidence,
    tags: m.tags,
    subject: m.subject,
    evidence: m.evidence,
    supersededBy: m.supersededBy,
    status: m.status,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}

/** Turn a non-resolved `GoalResolution` into a failure (clarification when ambiguous). */
function unresolved(action: string, command: string, res: Exclude<GoalResolution, { kind: 'resolved' }>): OperationResult {
  if (res.kind === 'not_found') {
    return ledgerFailure(action, new GoalLedgerError('goal_not_found', `No goal '${res.ref}' in this project.`));
  }
  if (res.kind === 'none') {
    return {
      success: false,
      action,
      message: 'This project has no goal in progress.',
      error: 'no_current_goal',
      remediation: mkRemediation('validation_failed', {
        reason: 'This project has no active, blocked or paused goal.',
        fix: 'Create one from the user’s words.',
        cli: 'sas goal create --brief "<the user’s words>"',
        mcp: { tool: 'goal_create', args: {} },
      }),
    };
  }
  const options: ClarificationOption[] = res.candidates.map((h: GoalHead): ClarificationOption => ({
    label: `${h.title} [${h.status}]`,
    detail: h.id,
    cli: `sas ${command} --goal ${h.id}`,
    mcp: { tool: action, args: { goal: h.id } },
  }));
  if (options.length < 2) {
    options.push({
      label: 'A new goal',
      detail: 'Create one from the user’s words',
      cli: 'sas goal create --brief "<the user’s words>"',
      mcp: { tool: 'goal_create', args: {} },
    });
  }
  const question = 'Which goal do you mean?';
  return {
    success: false,
    action,
    message: `${res.reason} ${question}`,
    error: 'goal_ambiguous',
    clarification: { question, options, context: res.reason },
    remediation: mkRemediation('clarification_needed', { reason: res.reason, fix: 'Pass --goal <id> (or activate one with goal_activate).' }),
  };
}

function statusChanged(projectId: string, head: GoalHead, from: GoalStatus | null): DomainEvent {
  return makeDomainEvent('goal:status-changed', {
    projectId,
    goalId: head.id,
    from,
    to: head.status,
    reason: head.statusReason,
    headSeq: head.headSeq,
  });
}

const GOAL_PARAM = {
  type: 'string',
  aliases: ['goalId', 'goal_id', 'id'],
  description: 'Goal id (or a unique prefix of ≥4 characters) from `sas goal list`.',
} as const;

// ── goal_create ─────────────────────────────────────────────────────────────

export const goal_create: ToolDefinition = {
  name: 'goal_create',
  deferLoading: true,
  emits: ['goal:created'],
  cli: {
    command: 'goal create',
    examples: [
      'sas goal create --brief "make the chorus hit harder, keep the 4-bar loop"',
      'sas goal create --brief "add a saxophone answer in bar 3" --scenes <sceneId> --claim-mode exclusive',
    ],
  },
  description: `goal_create: start a goal in the bound project from the user's words — the unit an agent works, verifies and resumes.

WHEN TO USE: The user asks for an outcome that takes more than one step ("make the chorus hit harder"). Pass their words verbatim as brief; the goal becomes your current goal (goal_current), and goal_briefing resumes it later.
WHEN NOT TO USE: A single direct edit (just run that tool). Revising an existing goal (goal_update). Free-form notes (sas_project_notes_write).
INPUTS: brief (required, the user's words verbatim), title (optional; default = the brief's first line), outcome ({"version":"outcome-1","clauses":[…]}, optional), thresholdsVersion, parentGoalId (a top-level goal; goals nest two deep), scenes (scene ids to claim), claimMode shared|exclusive, origin chat|ui-inferred|cli|harness|participant, activate (default true; false or origin ui-inferred = a proposed goal, which never claims scenes).
OUTPUTS: { changes: { goalId, goal: { id, title, status, claims, … } } } + goal:created. Failure: invalid_input / goal_conflict (a scene held exclusively) / goal_not_found (parent) with remediation.`,
  inputSchema: {
    type: 'object',
    properties: {
      brief: { type: 'string', description: 'The user’s words, verbatim (never paraphrase).' },
      title: { type: 'string', description: 'Short title (default: the brief’s first line).' },
      outcome: { type: 'object', description: 'Outcome spec envelope: {"version": "outcome-1", "clauses": [ … ]}.' },
      thresholdsVersion: { type: 'string', description: 'Thresholds file version the outcome is judged against (e.g. thresholds-v1).' },
      parentGoalId: { type: 'string', description: 'Parent goal id (must be top-level).' },
      scenes: { type: 'array', items: { type: 'string' }, description: 'Scene ids (DB ids) this goal claims.' },
      claimMode: { type: 'string', enum: [...CLAIM_MODES], description: "Claim mode for scenes (default 'shared')." },
      origin: { type: 'string', enum: [...GOAL_ORIGINS], description: "Where the goal came from (default: 'chat' for an agent, else 'cli')." },
      activate: { type: 'boolean', description: 'Make it the current goal (default true).' },
    },
    required: ['brief'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('goal_create');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const brief = params.brief;
    if (typeof brief !== 'string' || brief.trim().length === 0) return invalid('goal_create', 'brief must be the user’s words (a non-empty string).');
    const origin = optEnum<GoalOrigin>(params, 'origin', GOAL_ORIGINS);
    const claimMode = optEnum<ClaimMode>(params, 'claimMode', CLAIM_MODES);
    if (origin === 'invalid') return invalid('goal_create', `origin must be one of ${GOAL_ORIGINS.join(', ')}.`);
    if (claimMode === 'invalid') return invalid('goal_create', `claimMode must be one of ${CLAIM_MODES.join(', ')}.`);
    const projectId = projectCheck.project.id;
    const { store } = openGoalLedger();
    const ctx = goalContext(store, projectId);
    try {
      const out = createGoal(ctx, {
        brief,
        title: optString(params, 'title'),
        origin: origin ?? (ctx.provenance === 'agent' ? 'chat' : 'cli'),
        outcome: optStructured(params, 'outcome'),
        thresholdsVersion: optString(params, 'thresholdsVersion'),
        parentGoalId: optString(params, 'parentGoalId'),
        scenes: optStringArray(params, 'scenes'),
        claimMode,
        activate: typeof params.activate === 'boolean' ? params.activate : undefined,
      });
      const head = out.state.head;
      const nextSteps: NextStep[] = [
        { description: 'Read the goal’s briefing', cli: `sas goal briefing --goal ${head.id}`, mcp: { tool: 'goal_briefing', args: { goal: head.id } } },
      ];
      if (head.outcomeVersion === 0) {
        nextSteps.unshift({
          description: 'Write the outcome the goal is verified against',
          cli: `sas goal update --goal ${head.id} --outcome '{"version":"outcome-1","clauses":[]}'`,
          mcp: { tool: 'goal_update', args: { goal: head.id } },
        });
      }
      return {
        success: true,
        action: 'goal_create',
        message: `Created goal "${head.title}" (${head.id}) — ${head.status}`,
        changes: { goalId: head.id, goal: goalSummary(head, out.state.claims) },
        nextSteps,
        events: [
          makeDomainEvent('goal:created', {
            projectId,
            goalId: head.id,
            title: head.title,
            status: head.status,
            origin: head.origin,
            parentGoalId: head.parentGoalId,
          }),
        ],
      };
    } catch (err: unknown) {
      return ledgerFailure('goal_create', err);
    }
  },
};

// ── goal_update ─────────────────────────────────────────────────────────────

export const goal_update: ToolDefinition = {
  name: 'goal_update',
  deferLoading: true,
  emits: ['goal:updated'],
  cli: {
    command: 'goal update',
    examples: [
      'sas goal update --goal <id> --outcome \'{"version":"outcome-1","clauses":[…]}\'',
      'sas goal update --goal <id> --scenes <sceneA>,<sceneB>',
      'sas goal update --goal <id> --blocker missing_plugin --blocker-detail "needs a saxophone instrument"',
    ],
  },
  description: `goal_update: revise a goal — its title, its outcome (every revision is logged with the clause diff), its scene claims, or its blockers.

WHEN TO USE: The user refines what "done" means (rewrite the outcome), the goal moves to other scenes, or work is blocked on something only the user can resolve (blocker) and later unblocked (clearBlocker).
WHEN NOT TO USE: Status changes (goal_activate / goal_park / goal_abandon). Recording a choice you made (goal_decide). The brief is the user's words and never changes: start a new goal for a new request.
INPUTS: goal (required id), title, outcome ({"version","clauses"}), thresholdsVersion, scenes (replaces the claimed scene set), claimMode shared|exclusive, blocker consent_pending|missing_plugin|quota|engine_unreachable|needs_user_choice + blockerDetail, clearBlocker (same kinds).
OUTPUTS: { changes: { goalId, fields, goal } } + goal:updated (+ goal:status-changed when a blocker moves the status). Failure: invalid_input / goal_not_found / goal_conflict.`,
  inputSchema: {
    type: 'object',
    properties: {
      goal: GOAL_PARAM,
      title: { type: 'string', description: 'New title.' },
      outcome: { type: 'object', description: 'The whole new outcome envelope {"version", "clauses"}.' },
      thresholdsVersion: { type: 'string', description: 'Thresholds file version.' },
      scenes: { type: 'array', items: { type: 'string' }, description: 'The complete set of scene ids to claim (others are released).' },
      claimMode: { type: 'string', enum: [...CLAIM_MODES], description: "Mode for the claimed scenes (default 'shared')." },
      blocker: { type: 'string', enum: [...GOAL_BLOCKER_KINDS], description: 'Set a blocker of this kind.' },
      blockerDetail: { type: 'string', description: 'What exactly blocks (shown in the briefing).' },
      clearBlocker: { type: 'string', enum: [...GOAL_BLOCKER_KINDS], description: 'Clear the blocker of this kind.' },
    },
    required: ['goal'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('goal_update');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const ref = optString(params, 'goal');
    if (!ref) return invalid('goal_update', 'goal is required.', 'Pass --goal <id> (sas goal list).');
    const claimMode = optEnum<ClaimMode>(params, 'claimMode', CLAIM_MODES);
    const blocker = optEnum<GoalBlockerKind>(params, 'blocker', GOAL_BLOCKER_KINDS);
    const clearBlocker = optEnum<GoalBlockerKind>(params, 'clearBlocker', GOAL_BLOCKER_KINDS);
    if (claimMode === 'invalid') return invalid('goal_update', `claimMode must be one of ${CLAIM_MODES.join(', ')}.`);
    if (blocker === 'invalid' || clearBlocker === 'invalid') {
      return invalid('goal_update', `blocker / clearBlocker must be one of ${GOAL_BLOCKER_KINDS.join(', ')}.`);
    }
    const projectId = projectCheck.project.id;
    const { store } = openGoalLedger();
    const ctx = goalContext(store, projectId);
    try {
      store.assertLedger();
      const res = resolveGoalRef(ctx, ref);
      if (res.kind !== 'resolved') return unresolved('goal_update', 'goal update', res);
      const out = updateGoal(ctx, res.head, {
        title: typeof params.title === 'string' ? params.title : undefined,
        outcome: optStructured(params, 'outcome'),
        thresholdsVersion: optString(params, 'thresholdsVersion'),
        scenes: optStringArray(params, 'scenes'),
        claimMode,
        blocker: blocker ? { kind: blocker, detail: optString(params, 'blockerDetail') ?? '' } : undefined,
        clearBlocker,
      });
      const head = out.state.head;
      const events: DomainEvent[] = [makeDomainEvent('goal:updated', { projectId, goalId: head.id, fields: out.fields, headSeq: head.headSeq })];
      if (out.previousStatus !== head.status) events.push(statusChanged(projectId, head, out.previousStatus));
      return {
        success: true,
        action: 'goal_update',
        message: `Updated ${out.fields.join(', ')} of goal "${head.title}" — ${head.status}`,
        changes: { goalId: head.id, fields: out.fields, goal: goalSummary(head, out.state.claims) },
        events,
      };
    } catch (err: unknown) {
      return ledgerFailure('goal_update', err);
    }
  },
};

// ── goal_list ───────────────────────────────────────────────────────────────

export const goal_list: ToolDefinition = {
  name: 'goal_list',
  deferLoading: true,
  readOnly: true,
  cli: { command: 'goal list', examples: ['sas goal list', 'sas goal list --status active'] },
  description: `goal_list: list the bound project's goals, most recently touched first.

WHEN TO USE: To find a goal's id, see what is in progress, or pick a goal to resume.
WHEN NOT TO USE: One goal in detail (goal_show) or as a resumable brief (goal_briefing). The current goal (goal_current).
INPUTS: status (optional: proposed|active|paused|blocked|achieved|abandoned), limit (default 50).
OUTPUTS: { changes: { goals: [{ id, title, status, statusReason, origin, parentGoalId, outcomeVersion, headSeq, claims, updatedAt }], total } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: [...GOAL_STATUSES], description: 'Only goals with this status.' },
      limit: { type: 'number', description: 'Maximum goals to return (default 50).' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('goal_list');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const status = optEnum<GoalStatus>(params, 'status', GOAL_STATUSES);
    if (status === 'invalid') return invalid('goal_list', `status must be one of ${GOAL_STATUSES.join(', ')}.`);
    const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.floor(params.limit) : 50;
    const projectId = projectCheck.project.id;
    const { store } = openGoalLedger();
    try {
      store.assertLedger();
      const heads = store.listHeads(projectId, status ? { statuses: [status] } : {});
      const goals = heads.slice(0, limit).map((h: GoalHead) => goalSummary(h, store.claims(projectId, h.id, { openOnly: true })));
      return {
        success: true,
        action: 'goal_list',
        message: heads.length === 0 ? 'No goals in this project yet' : `${heads.length} goal${heads.length === 1 ? '' : 's'}`,
        changes: { goals, total: heads.length },
      };
    } catch (err: unknown) {
      return ledgerFailure('goal_list', err);
    }
  },
};

// ── goal_show ───────────────────────────────────────────────────────────────

export const goal_show: ToolDefinition = {
  name: 'goal_show',
  deferLoading: true,
  readOnly: true,
  cli: { command: 'goal show', examples: ['sas goal show', 'sas goal show --goal <id> --events 50'] },
  description: `goal_show: one goal in full — head, outcome, blockers, claims, sub-goals, and its latest ledger events.

WHEN TO USE: To inspect a goal's complete state or history (its brief whole, every recent event).
WHEN NOT TO USE: Resuming work (goal_briefing is the budgeted, deterministic summary). Listing goals (goal_list).
INPUTS: goal (optional id; default = the current goal, see goal_current), events (how many latest events, default 20, max 200).
OUTPUTS: { changes: { goal: { …head, brief, outcome, blockers, pinnedCheckpointIds, parkNote }, claims, children, events: [{ seq, kind, payload, provenance, createdAt }], eventTotal } }. Failure: goal_not_found / goal_ambiguous (clarification) / no_current_goal.`,
  inputSchema: {
    type: 'object',
    properties: {
      goal: GOAL_PARAM,
      events: { type: 'number', description: 'Latest events to include (default 20, max 200).' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('goal_show');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const projectId = projectCheck.project.id;
    const { store } = openGoalLedger();
    const ctx = goalContext(store, projectId);
    try {
      store.assertLedger();
      const res = resolveCurrentGoal(ctx, { ref: optString(params, 'goal'), activeSceneId: projectCheck.project.activeSceneId });
      if (res.kind !== 'resolved') return unresolved('goal_show', 'goal show', res);
      const head = res.head;
      const count = typeof params.events === 'number' && params.events > 0 ? Math.min(200, Math.floor(params.events)) : 20;
      const events = store.events(projectId, head.id, { limit: count, newestFirst: true }).reverse();
      return {
        success: true,
        action: 'goal_show',
        message: `Goal "${head.title}" (${head.id}) — ${head.status}`,
        changes: {
          goal: {
            ...goalSummary(head),
            brief: head.brief,
            outcome: headOutcome(head),
            thresholdsVersion: head.thresholdsVersion,
            blockers: headBlockers(head),
            pinnedCheckpointIds: headPinnedCheckpoints(head),
            parkNote: head.parkNote,
            createdAt: head.createdAt,
          },
          resolvedVia: res.via,
          claims: store.claims(projectId, head.id),
          children: store.childHeads(projectId, head.id).map((c: GoalHead) => goalSummary(c)),
          events: events.map((e) => ({ seq: e.seq, kind: e.kind, payload: e.payload, provenance: e.provenance, runId: e.runId, createdAt: e.createdAt })),
          eventTotal: store.countEvents(projectId, head.id),
        },
      };
    } catch (err: unknown) {
      return ledgerFailure('goal_show', err);
    }
  },
};

// ── goal_activate ───────────────────────────────────────────────────────────

export const goal_activate: ToolDefinition = {
  name: 'goal_activate',
  deferLoading: true,
  emits: ['goal:status-changed'],
  cli: { command: 'goal activate', examples: ['sas goal activate --goal <id>'] },
  description: `goal_activate: make a goal the one you are working on — confirm a proposed goal, resume a parked one, or reopen a finished one.

WHEN TO USE: Switching goals ("let's get back to the bassline"), confirming a proposed goal, resuming after goal_park. Then read goal_briefing (it shows the park note and what changed since).
WHEN NOT TO USE: Creating a goal (goal_create activates it already). Switching does not stop an in-flight run.
INPUTS: goal (required id).
OUTPUTS: { changes: { goalId, from, goal } } + goal:status-changed. Failure: goal_not_found / goal_ambiguous.`,
  inputSchema: { type: 'object', properties: { goal: GOAL_PARAM }, required: ['goal'] },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('goal_activate');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const ref = optString(params, 'goal');
    if (!ref) return invalid('goal_activate', 'goal is required.', 'Pass --goal <id> (sas goal list).');
    const projectId = projectCheck.project.id;
    const { store } = openGoalLedger();
    const ctx = goalContext(store, projectId);
    try {
      store.assertLedger();
      const res = resolveGoalRef(ctx, ref);
      if (res.kind !== 'resolved') return unresolved('goal_activate', 'goal activate', res);
      const out = activateGoal(ctx, res.head);
      const head = out.state.head;
      return {
        success: true,
        action: 'goal_activate',
        message: `Goal "${head.title}" is now active${out.previousStatus !== 'active' ? ` (was ${out.previousStatus})` : ''}`,
        changes: { goalId: head.id, from: out.previousStatus, goal: goalSummary(head, out.state.claims) },
        nextSteps: [{ description: 'Read the briefing before acting', cli: `sas goal briefing --goal ${head.id}`, mcp: { tool: 'goal_briefing', args: { goal: head.id } } }],
        events: [statusChanged(projectId, head, out.previousStatus)],
      };
    } catch (err: unknown) {
      return ledgerFailure('goal_activate', err);
    }
  },
};

// ── goal_park ───────────────────────────────────────────────────────────────

export const goal_park: ToolDefinition = {
  name: 'goal_park',
  deferLoading: true,
  emits: ['goal:status-changed'],
  cli: { command: 'goal park', examples: ['sas goal park --note "verse done; next: the saxophone answer in bar 3"'] },
  description: `goal_park: pause a goal with a note saying where you stopped and what is next, optionally pinning a checkpoint to come back to.

WHEN TO USE: The user moves on to something else, or a session ends mid-goal. The note and an end snapshot (claimed scenes, their tracks, the ledger seq) are what goal_briefing shows on resume.
WHEN NOT TO USE: Giving up on the goal (goal_abandon). A blocker the user must resolve (goal_update --blocker).
INPUTS: note (required), goal (optional id; default = the current goal), checkpointId (optional, a checkpoint of this project to pin).
OUTPUTS: { changes: { goalId, from, goal } } + goal:status-changed. Failure: invalid_input (not active/blocked/paused, empty note, unknown checkpoint) / goal_ambiguous / no_current_goal.`,
  inputSchema: {
    type: 'object',
    properties: {
      goal: GOAL_PARAM,
      note: { type: 'string', description: 'Where you stopped and what is next.' },
      checkpointId: { type: 'string', description: 'A checkpoint id (sas history) to pin with the goal.' },
    },
    required: ['note'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('goal_park');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const note = params.note;
    if (typeof note !== 'string' || note.trim().length === 0) return invalid('goal_park', 'note is required (where you stopped, what is next).');
    const projectId = projectCheck.project.id;
    const { store } = openGoalLedger();
    const ctx = goalContext(store, projectId);
    try {
      store.assertLedger();
      const res = resolveCurrentGoal(ctx, { ref: optString(params, 'goal'), activeSceneId: projectCheck.project.activeSceneId });
      if (res.kind !== 'resolved') return unresolved('goal_park', 'goal park', res);
      const out = parkGoal(ctx, res.head, { note, checkpointId: optString(params, 'checkpointId') });
      const head = out.state.head;
      return {
        success: true,
        action: 'goal_park',
        message: `Parked goal "${head.title}"`,
        changes: { goalId: head.id, from: out.previousStatus, goal: goalSummary(head, out.state.claims) },
        events: [statusChanged(projectId, head, out.previousStatus)],
      };
    } catch (err: unknown) {
      return ledgerFailure('goal_park', err);
    }
  },
};

// ── goal_abandon ────────────────────────────────────────────────────────────

export const goal_abandon: ToolDefinition = {
  name: 'goal_abandon',
  deferLoading: true,
  emits: ['goal:status-changed'],
  cli: { command: 'goal abandon', examples: ['sas goal abandon --goal <id> --reason "the user went another way"'] },
  description: `goal_abandon: stop a goal for good and release its scene claims. Its log stays; goal_activate can reopen it.

WHEN TO USE: The user drops the request, or it is superseded by a new goal.
WHEN NOT TO USE: Pausing to come back later (goal_park). A goal that was met (the verifier marks it achieved).
INPUTS: goal (required id), reason (required).
OUTPUTS: { changes: { goalId, from, goal } } + goal:status-changed. Failure: invalid_input (already abandoned, empty reason) / goal_not_found.`,
  inputSchema: {
    type: 'object',
    properties: { goal: GOAL_PARAM, reason: { type: 'string', description: 'Why the goal is dropped.' } },
    required: ['goal', 'reason'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('goal_abandon');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const ref = optString(params, 'goal');
    if (!ref) return invalid('goal_abandon', 'goal is required.', 'Pass --goal <id> (sas goal list).');
    const reason = typeof params.reason === 'string' ? params.reason : '';
    const projectId = projectCheck.project.id;
    const { store } = openGoalLedger();
    const ctx = goalContext(store, projectId);
    try {
      store.assertLedger();
      const res = resolveGoalRef(ctx, ref);
      if (res.kind !== 'resolved') return unresolved('goal_abandon', 'goal abandon', res);
      const out = abandonGoal(ctx, res.head, reason);
      const head = out.state.head;
      return {
        success: true,
        action: 'goal_abandon',
        message: `Abandoned goal "${head.title}"`,
        changes: { goalId: head.id, from: out.previousStatus, goal: goalSummary(head, out.state.claims) },
        events: [statusChanged(projectId, head, out.previousStatus)],
      };
    } catch (err: unknown) {
      return ledgerFailure('goal_abandon', err);
    }
  },
};

// ── goal_decide ─────────────────────────────────────────────────────────────

export const goal_decide: ToolDefinition = {
  name: 'goal_decide',
  deferLoading: true,
  emits: ['goal:decision-recorded'],
  cli: {
    command: 'goal decide',
    examples: ['sas goal decide --choice "Surge XT brass patch" --why "closest to a saxophone on this machine" --alternatives "flute,clarinet"'],
  },
  description: `goal_decide: record a decision on a goal — what was chosen, what was not, and why — so a resumed agent does not re-litigate it.

WHEN TO USE: After a meaningful creative or technical choice while working a goal (an instrument, a structure, rejecting an option). The last 8 show in goal_briefing.
WHEN NOT TO USE: Lasting facts or preferences the user stated (memory_write). Changing what "done" means (goal_update --outcome).
INPUTS: choice (required), why (required), alternatives (list), evidence (list of measurement ids or facts), by (default: the caller's provenance), goal (optional id; default = the current goal).
OUTPUTS: { changes: { goalId, seq } } + goal:decision-recorded. Failure: invalid_input / goal_ambiguous / no_current_goal.`,
  inputSchema: {
    type: 'object',
    properties: {
      goal: GOAL_PARAM,
      choice: { type: 'string', description: 'What was chosen.' },
      why: { type: 'string', description: 'Why.' },
      alternatives: { type: 'array', items: { type: 'string' }, description: 'Options considered and not taken.' },
      evidence: { type: 'array', description: 'Measurement ids or facts behind the choice.' },
      by: { type: 'string', description: 'Who decided (default: user / agent / cli from the call).' },
    },
    required: ['choice', 'why'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('goal_decide');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const choice = typeof params.choice === 'string' ? params.choice : '';
    const why = typeof params.why === 'string' ? params.why : '';
    const projectId = projectCheck.project.id;
    const { store } = openGoalLedger();
    const ctx = goalContext(store, projectId);
    try {
      store.assertLedger();
      const res = resolveCurrentGoal(ctx, { ref: optString(params, 'goal'), activeSceneId: projectCheck.project.activeSceneId });
      if (res.kind !== 'resolved') return unresolved('goal_decide', 'goal decide', res);
      const out = recordDecision(ctx, res.head, {
        choice,
        why,
        alternatives: optStringArray(params, 'alternatives'),
        evidence: optArray(params, 'evidence'),
        by: optString(params, 'by') ?? ctx.provenance ?? 'system',
      });
      const ev = out.events[0];
      return {
        success: true,
        action: 'goal_decide',
        message: `Recorded decision #${ev.seq} on "${out.state.head.title}"`,
        changes: { goalId: out.state.head.id, seq: ev.seq },
        events: [makeDomainEvent('goal:decision-recorded', { projectId, goalId: out.state.head.id, seq: ev.seq, choice: choice.trim() })],
      };
    } catch (err: unknown) {
      return ledgerFailure('goal_decide', err);
    }
  },
};

// ── goal_briefing / goal_current ──────────────────────────────────────────

function renderBriefing(ctx: GoalContext, head: GoalHead): { briefing: string; bytes: number; sha256: string } {
  const { memories } = openGoalLedger();
  const briefing = buildGoalBriefing(loadBriefingSnapshot(ctx, memories, head));
  return { briefing, bytes: utf8Bytes(briefing), sha256: briefingSha256(briefing) };
}

export const goal_briefing: ToolDefinition = {
  name: 'goal_briefing',
  deferLoading: true,
  readOnly: true,
  cli: { command: 'goal briefing', examples: ['sas goal briefing', 'sas goal briefing --goal <id>'] },
  description: `goal_briefing: the resumable summary of a goal (≈6 KB, deterministic: the same ledger state gives the same bytes) — start every turn on a goal from this, not from the chat transcript.

WHEN TO USE: Resuming a goal (after goal_activate, a restart, or a new session), or before acting on it. Sections: header · brief verbatim · outcome clauses · last verdict's failing/unknown clauses · last 8 decisions · blockers · top 10 memories (+ conflicts) · since last run · park note · pointers.
WHEN NOT TO USE: The full history (goal_show). Choosing among goals (goal_list).
INPUTS: goal (optional id; default = the current goal, see goal_current).
OUTPUTS: { changes: { goalId, briefing, bytes, sha256 } }. Failure: goal_ambiguous (clarification) / no_current_goal / goal_not_found.`,
  inputSchema: { type: 'object', properties: { goal: GOAL_PARAM }, required: [] },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('goal_briefing');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const projectId = projectCheck.project.id;
    const { store } = openGoalLedger();
    const ctx = goalContext(store, projectId);
    try {
      store.assertLedger();
      const res = resolveCurrentGoal(ctx, { ref: optString(params, 'goal'), activeSceneId: projectCheck.project.activeSceneId });
      if (res.kind !== 'resolved') return unresolved('goal_briefing', 'goal briefing', res);
      const out = renderBriefing(ctx, res.head);
      return {
        success: true,
        action: 'goal_briefing',
        message: `Briefing for "${res.head.title}" (${out.bytes} bytes)`,
        changes: { goalId: res.head.id, ...out },
      };
    } catch (err: unknown) {
      return ledgerFailure('goal_briefing', err);
    }
  },
};

export const goal_current: ToolDefinition = {
  name: 'goal_current',
  deferLoading: true,
  readOnly: true,
  cli: { command: 'goal current', examples: ['sas goal current', 'sas goal current --brief'] },
  description: `goal_current: which goal is being worked right now — the explicit selection (goal / your last goal_activate), else the single goal claiming the active scene, else a clarification. Never guessed.

WHEN TO USE: At the start of a turn, to know which goal the user's words belong to. With brief=true the message is exactly the goal_briefing text (sas goal current --brief prints the briefing bytes).
WHEN NOT TO USE: Listing every goal (goal_list).
INPUTS: goal (optional id, the explicit selection), brief (boolean; include the briefing).
OUTPUTS: { changes: { goal, resolvedVia: explicit|activation|scene, briefing?, bytes?, sha256? } }; success with goal null when the project has no goal in progress. Failure: goal_ambiguous with a clarification listing the two most recent goals.`,
  inputSchema: {
    type: 'object',
    properties: {
      goal: GOAL_PARAM,
      brief: { type: 'boolean', description: 'Print the goal’s briefing as the message.' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('goal_current');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const projectId = projectCheck.project.id;
    const { store } = openGoalLedger();
    const ctx = goalContext(store, projectId);
    try {
      store.assertLedger();
      const res = resolveCurrentGoal(ctx, { ref: optString(params, 'goal'), activeSceneId: projectCheck.project.activeSceneId });
      if (res.kind === 'none') {
        return {
          success: true,
          action: 'goal_current',
          message: 'No goal in progress in this project',
          changes: { goal: null, resolvedVia: null },
          nextSteps: [{ description: 'Start a goal from the user’s words', cli: 'sas goal create --brief "<the user’s words>"', mcp: { tool: 'goal_create', args: {} } }],
        };
      }
      if (res.kind !== 'resolved') return unresolved('goal_current', 'goal current', res);
      const head = res.head;
      const summary = goalSummary(head, store.claims(projectId, head.id, { openOnly: true }));
      if (params.brief === true) {
        const out = renderBriefing(ctx, head);
        // The message IS the briefing (the CLI prints it verbatim); no next steps after it.
        return { success: true, action: 'goal_current', message: out.briefing, changes: { goal: summary, resolvedVia: res.via, ...out }, nextSteps: [] };
      }
      return {
        success: true,
        action: 'goal_current',
        message: `Current goal: "${head.title}" (${head.id}) — ${head.status}, via ${res.via}`,
        changes: { goal: summary, resolvedVia: res.via },
      };
    } catch (err: unknown) {
      return ledgerFailure('goal_current', err);
    }
  },
};

// ── goal_rebuild ────────────────────────────────────────────────────────────

export const goal_rebuild: ToolDefinition = {
  name: 'goal_rebuild',
  deferLoading: true,
  emits: ['goal:rebuilt'],
  cli: { command: 'goal rebuild', examples: ['sas goal rebuild'] },
  description: `goal_rebuild: replay the project's goal ledger log and rewrite every goal head and scope claim from it (idempotent; the log is the truth).

WHEN TO USE: A goal's head looks inconsistent with its history, or after an import or a crash, to prove head = fold(log). changedGoalIds empty means everything already matched.
WHEN NOT TO USE: Normal work: every ledger write already re-folds its goal.
INPUTS: none.
OUTPUTS: { changes: { goalCount, changedGoalIds, orphanHeadIds } } + goal:rebuilt.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('goal_rebuild');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const projectId = projectCheck.project.id;
    const { store } = openGoalLedger();
    try {
      const report = store.rebuild(projectId);
      return {
        success: true,
        action: 'goal_rebuild',
        message:
          report.changedGoalIds.length === 0 && report.orphanHeadIds.length === 0
            ? `Rebuilt ${report.goalCount} goal${report.goalCount === 1 ? '' : 's'}: every head already matched its log`
            : `Rebuilt ${report.goalCount} goal${report.goalCount === 1 ? '' : 's'}: ${report.changedGoalIds.length} head(s) rewritten, ${report.orphanHeadIds.length} orphan head(s) removed`,
        changes: { ...report },
        events: [makeDomainEvent('goal:rebuilt', { projectId, goalCount: report.goalCount, changedGoalIds: report.changedGoalIds })],
      };
    } catch (err: unknown) {
      return ledgerFailure('goal_rebuild', err);
    }
  },
};

// ── memory_write ────────────────────────────────────────────────────────────

export const memory_write: ToolDefinition = {
  name: 'memory_write',
  deferLoading: true,
  emits: ['memory:written'],
  cli: {
    command: 'memory write',
    examples: [
      'sas memory write --statement "keep the kick dry, no reverb" --kind preference --source user_said',
      'sas memory write --scope goal --goal <id> --statement "the brass patch clips above -6 dB" --kind know_how',
    ],
  },
  description: `memory_write: remember something durable about this project or one goal — a fact, a preference, know-how, a rejected option, or a constraint. The only durable memory: session caches are not.

WHEN TO USE: The user states a lasting preference or constraint ("never use reverb on the kick"), an option was tried and rejected, or you learned how something works here. Name the memory it contradicts with supersedes: a newer user_said wins over everything; a user_said memory beats an inference (which is then recorded as a conflict, never merged silently).
WHEN NOT TO USE: One-off choices inside a goal (goal_decide). Free-form journals (sas_project_notes_write).
INPUTS: statement (required), kind fact|preference|know_how|rejected_option|constraint (required), scope goal|project (default: goal when goal is given, else project), goal (id, for goal scope), source user_said|user_action|brain_inferred|verifier (default: user_action for a UI call, else brain_inferred), subject ({"kind":"scene","id":"…"}), tags (list), confidence 0..1, evidence (list), supersedes (memory id).
OUTPUTS: { changes: { memory, supersededId, conflict } } + memory:written. Failure: invalid_input (producer/room scope is not writable yet) / goal_not_found / memory_not_found / goal_conflict.`,
  inputSchema: {
    type: 'object',
    properties: {
      statement: { type: 'string', description: 'The memory, one sentence.' },
      kind: { type: 'string', enum: [...MEMORY_KINDS], description: 'What sort of memory.' },
      scope: { type: 'string', enum: [...MEMORY_SCOPES], description: 'goal | project (producer / room are not writable yet).' },
      goal: GOAL_PARAM,
      source: { type: 'string', enum: [...MEMORY_SOURCES], description: 'Who it comes from.' },
      subject: { type: 'object', description: 'What it is about: {"kind": "project|scene|track|plugin|goal|other", "id"?, "name"?}.' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Tags for retrieval.' },
      confidence: { type: 'number', description: 'Confidence 0..1.' },
      evidence: { type: 'array', description: 'Measurement ids or facts.' },
      supersedes: { type: 'string', description: 'Id of the memory this contradicts or replaces.' },
    },
    required: ['statement', 'kind'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('memory_write');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const statement = params.statement;
    if (typeof statement !== 'string' || statement.trim().length === 0) return invalid('memory_write', 'statement is required.');
    const kind = optEnum<MemoryKind>(params, 'kind', MEMORY_KINDS);
    if (kind === undefined || kind === 'invalid') return invalid('memory_write', `kind must be one of ${MEMORY_KINDS.join(', ')}.`);
    const scopeIn = optEnum<MemoryScope>(params, 'scope', MEMORY_SCOPES);
    if (scopeIn === 'invalid') return invalid('memory_write', `scope must be one of ${WRITABLE_MEMORY_SCOPES.join(', ')}.`);
    const sourceIn = optEnum<MemorySource>(params, 'source', MEMORY_SOURCES);
    if (sourceIn === 'invalid') return invalid('memory_write', `source must be one of ${MEMORY_SOURCES.join(', ')}.`);
    const subject = optStructured(params, 'subject');
    if (subject !== undefined && !isMemorySubject(subject)) {
      return invalid('memory_write', 'subject must be {"kind": "project|scene|track|plugin|goal|other", "id"?: string, "name"?: string}.');
    }
    const confidence = params.confidence;
    if (confidence !== undefined && confidence !== null && typeof confidence !== 'number') return invalid('memory_write', 'confidence must be a number 0..1.');
    const projectId = projectCheck.project.id;
    const { store, memories } = openGoalLedger();
    const ctx = goalContext(store, projectId);
    try {
      store.assertLedger();
      const goalRef = optString(params, 'goal');
      let goalId: string | null = null;
      if (goalRef) {
        const res = resolveGoalRef(ctx, goalRef);
        if (res.kind !== 'resolved') return unresolved('memory_write', 'memory write', res);
        goalId = res.head.id;
      }
      const scope: MemoryScope = scopeIn ?? (goalId ? 'goal' : 'project');
      const source: MemorySource = sourceIn ?? (ctx.provenance === 'user' ? 'user_action' : 'brain_inferred');
      const out = memories.write(
        {
          projectId,
          scope,
          goalId,
          kind,
          statement,
          source,
          subject: isMemorySubject(subject) ? subject : null,
          tags: optStringArray(params, 'tags'),
          confidence: typeof confidence === 'number' ? confidence : null,
          evidence: optArray(params, 'evidence'),
          supersedes: optString(params, 'supersedes') ?? null,
        },
        { participantId: ctx.participantId, provenance: ctx.provenance }
      );
      // The memory that lost: the old one when this write wins, this write itself when a user_said memory stands.
      const supersededId = out.superseded ? out.superseded.id : null;
      return {
        success: true,
        action: 'memory_write',
        message: out.conflict
          ? `Remembered, but it contradicts a user_said memory (${out.memory.supersededBy ?? ''}), which stands`
          : `Remembered (${scope}/${kind}): ${out.memory.statement}`,
        changes: { memory: memorySummary(out.memory), supersededId, conflict: out.conflict },
        events: [
          makeDomainEvent('memory:written', {
            projectId,
            memoryId: out.memory.id,
            scope,
            goalId,
            kind,
            supersededId,
            conflict: out.conflict,
          }),
        ],
      };
    } catch (err: unknown) {
      return ledgerFailure('memory_write', err);
    }
  },
};

// ── memory_query ────────────────────────────────────────────────────────────

export const memory_query: ToolDefinition = {
  name: 'memory_query',
  deferLoading: true,
  readOnly: true,
  cli: { command: 'memory query', examples: ['sas memory query', 'sas memory query --kind preference --tags kick,drums'] },
  description: `memory_query: find this project's memories, ranked narrowest scope first, then most recent, then most confident, then best evidenced.

WHEN TO USE: Before a choice the user may already have an opinion on ("do they like reverb on drums?"), or to find a memory id to supersede or retire.
WHEN NOT TO USE: A goal's resumable summary (goal_briefing already includes its top memories).
INPUTS: scope goal|project, goal (id), kind, tags (any of), includeRetired (default false), includeSuperseded (default false), limit (default 20, max 100).
OUTPUTS: { changes: { memories: [{ id, scope, goalId, kind, statement, source, confidence, tags, subject, evidence, supersededBy, status, createdAt, updatedAt }], total } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      scope: { type: 'string', enum: [...MEMORY_SCOPES], description: 'Only this scope.' },
      goal: GOAL_PARAM,
      kind: { type: 'string', enum: [...MEMORY_KINDS], description: 'Only this kind.' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Memories carrying any of these tags.' },
      includeRetired: { type: 'boolean', description: 'Include retired memories.' },
      includeSuperseded: { type: 'boolean', description: 'Include superseded memories.' },
      limit: { type: 'number', description: 'Maximum to return (default 20, max 100).' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('memory_query');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const scope = optEnum<MemoryScope>(params, 'scope', MEMORY_SCOPES);
    const kind = optEnum<MemoryKind>(params, 'kind', MEMORY_KINDS);
    if (scope === 'invalid') return invalid('memory_query', `scope must be one of ${MEMORY_SCOPES.join(', ')}.`);
    if (kind === 'invalid') return invalid('memory_query', `kind must be one of ${MEMORY_KINDS.join(', ')}.`);
    const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.min(100, Math.floor(params.limit)) : 20;
    const projectId = projectCheck.project.id;
    const { store, memories } = openGoalLedger();
    const ctx = goalContext(store, projectId);
    try {
      store.assertLedger();
      const goalRef = optString(params, 'goal');
      let goalId: string | undefined;
      if (goalRef) {
        const res = resolveGoalRef(ctx, goalRef);
        if (res.kind !== 'resolved') return unresolved('memory_query', 'memory query', res);
        goalId = res.head.id;
      }
      const out = memories.query(projectId, {
        scope,
        goalId,
        kind,
        tags: optStringArray(params, 'tags'),
        includeRetired: params.includeRetired === true,
        includeSuperseded: params.includeSuperseded === true,
        limit,
      });
      return {
        success: true,
        action: 'memory_query',
        message: out.total === 0 ? 'No matching memories' : `${out.memories.length} of ${out.total} memor${out.total === 1 ? 'y' : 'ies'}`,
        changes: { memories: out.memories.map(memorySummary), total: out.total },
      };
    } catch (err: unknown) {
      return ledgerFailure('memory_query', err);
    }
  },
};

// ── memory_retire ───────────────────────────────────────────────────────────

export const memory_retire: ToolDefinition = {
  name: 'memory_retire',
  deferLoading: true,
  emits: ['memory:retired'],
  cli: { command: 'memory retire', examples: ['sas memory retire --memory <id>'] },
  description: `memory_retire: retire a memory that no longer holds — it stays for history but leaves every briefing and default query.

WHEN TO USE: The user withdraws a preference or a fact stops being true and nothing replaces it.
WHEN NOT TO USE: Replacing a memory with a new one (memory_write --supersedes keeps the link between them).
INPUTS: memory (required id).
OUTPUTS: { changes: { memory } } + memory:retired. Failure: memory_not_found.`,
  inputSchema: {
    type: 'object',
    properties: { memory: { type: 'string', aliases: ['memoryId', 'memory_id', 'id'], description: 'Memory id (sas memory query).' } },
    required: ['memory'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('memory_retire');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const memoryId = optString(params, 'memory');
    if (!memoryId) return invalid('memory_retire', 'memory is required.', 'Pass --memory <id> (sas memory query).');
    const projectId = projectCheck.project.id;
    const { memories } = openGoalLedger();
    try {
      const m = memories.retire(projectId, memoryId);
      return {
        success: true,
        action: 'memory_retire',
        message: `Retired memory: ${m.statement}`,
        changes: { memory: memorySummary(m) },
        events: [makeDomainEvent('memory:retired', { projectId, memoryId: m.id })],
      };
    } catch (err: unknown) {
      return ledgerFailure('memory_retire', err);
    }
  },
};

export const goalTools: ToolDefinition[] = [
  goal_create,
  goal_update,
  goal_list,
  goal_show,
  goal_activate,
  goal_park,
  goal_abandon,
  goal_decide,
  goal_briefing,
  goal_current,
  goal_rebuild,
  memory_write,
  memory_query,
  memory_retire,
];
