/**
 * The goal ledger's rules (S-388): what may be appended, checked BEFORE the store writes, so the log
 * only holds events that were valid when written (the reducer then folds without judging).
 *
 *   - depth ≤ 2: a sub-goal's parent must itself be top-level;
 *   - proposed goals never hold claims (README appendix E "Never auto-acts");
 *   - an exclusive claim excludes every other live claim on that scope, and vice versa;
 *   - the current goal resolves explicit selection → the single goal claiming the active scene →
 *     a typed ambiguity (never guessed).
 *
 * Callers (the tools; later S-389's verifier through `appendGoalEvent`) pass a context naming the
 * project and who acts; every read and write is scoped to that project.
 */

import type Database from 'better-sqlite3';
import {
  LIVE_GOAL_STATUSES,
  type ClaimMode,
  type GoalBlocker,
  type GoalEventRecord,
  type GoalHead,
  type GoalOrigin,
  type GoalScopeClaim,
  type GoalStatus,
  type OutcomeEnvelope,
} from '../../../shared/types/goal-ledger.types';
import { canonicalJson } from './canonical-json';
import { IntentLog } from '../intent-log';
import { computeClauseDiff, headOutcome, isOutcomeEnvelope, type GoalState } from './goal-reducer';
import { GoalLedgerError, type AppendGoalEventInput, type GoalLedgerStore } from './goal-store';
import type { MemoryStore } from './memory-store';
import { BRIEFING_BUDGETS, RUN_BOUNDARY_KINDS, type BriefingSnapshot } from './goal-briefing';
import type { Actor } from '../../../shared/types/actor';

/** A derived title is the brief's first line, cut to this many characters (a display limit). */
export const DERIVED_TITLE_MAX_CHARS = 80;
/** The shortest id prefix accepted as a goal reference (like a short git sha). */
export const MIN_GOAL_ID_PREFIX = 4;

/** Statuses whose claims still exclude others (paused goals keep their scenes; README appendix E). */
const CLAIM_HOLDING_STATUSES: readonly GoalStatus[] = ['active', 'blocked', 'paused'];

export interface GoalContext {
  store: GoalLedgerStore;
  projectId: string;
  /** The acting participant (S-387's `Actor.participantId`); NULL outside a tool call. */
  participantId: string | null;
  /** S-387: the structured Actor of the call in flight (recorded on every event; its runId binds the event to a run). */
  actor?: Actor | null;
  /** Legacy registry provenance (user | agent | cli | system). */
  provenance: string | null;
  newId: () => string;
}

export type GoalResolution =
  | { kind: 'resolved'; head: GoalHead; via: 'explicit' | 'activation' | 'scene' }
  | { kind: 'none' }
  | { kind: 'not_found'; ref: string }
  | { kind: 'ambiguous'; reason: string; candidates: GoalHead[] };

function event(ctx: GoalContext, goalId: string, kind: string, payload: unknown): AppendGoalEventInput {
  return {
    projectId: ctx.projectId,
    goalId,
    kind,
    payload,
    participantId: ctx.participantId,
    provenance: ctx.provenance,
    actor: ctx.actor ?? null,
    runId: ctx.actor?.runId ?? null,
  };
}

/** The title a goal gets when none is given: the brief's first non-empty line, whitespace collapsed. */
export function deriveTitle(brief: string): string {
  const first = brief.split('\n').map((l: string): string => l.replace(/\s+/g, ' ').trim()).find((l: string): boolean => l.length > 0) ?? '';
  const chars = [...first];
  return chars.length > DERIVED_TITLE_MAX_CHARS ? `${chars.slice(0, DERIVED_TITLE_MAX_CHARS - 1).join('')}…` : first;
}

// ── references and resolution ───────────────────────────────────────────

/** A goal by id or unique id prefix (≥ MIN_GOAL_ID_PREFIX chars). */
export function resolveGoalRef(ctx: GoalContext, ref: string): GoalResolution {
  const trimmed = ref.trim();
  const exact = ctx.store.getHead(ctx.projectId, trimmed);
  if (exact) return { kind: 'resolved', head: exact, via: 'explicit' };
  if ([...trimmed].length < MIN_GOAL_ID_PREFIX) return { kind: 'not_found', ref: trimmed };
  const matches = ctx.store.findByIdPrefix(ctx.projectId, trimmed);
  if (matches.length === 1) return { kind: 'resolved', head: matches[0], via: 'explicit' };
  if (matches.length === 0) return { kind: 'not_found', ref: trimmed };
  return { kind: 'ambiguous', reason: `'${trimmed}' matches ${matches.length} goals.`, candidates: matches.slice(0, 2) };
}

function isLive(head: GoalHead): boolean {
  return LIVE_GOAL_STATUSES.includes(head.status);
}

/**
 * The current goal: explicit `ref` → this participant's last activation (if that goal is still
 * live) → the single live goal claiming the active scene → ambiguity listing the two most recent
 * live or paused goals. With no such goals at all: `none`.
 */
export function resolveCurrentGoal(ctx: GoalContext, opts: { ref?: string | null; activeSceneId: string | null }): GoalResolution {
  if (opts.ref) return resolveGoalRef(ctx, opts.ref);

  const activatedId = ctx.store.latestActivatedGoalId(ctx.projectId, ctx.participantId);
  if (activatedId) {
    const head = ctx.store.getHead(ctx.projectId, activatedId);
    if (head && isLive(head)) return { kind: 'resolved', head, via: 'activation' };
  }

  if (opts.activeSceneId) {
    const claimers = new Map<string, GoalHead>();
    for (const c of ctx.store.openClaimsOnScope(ctx.projectId, 'scene', opts.activeSceneId)) {
      const head = ctx.store.getHead(ctx.projectId, c.goalId);
      if (head && isLive(head)) claimers.set(head.id, head);
    }
    const heads = [...claimers.values()].sort((a, b) => b.headSeq - a.headSeq || a.id.localeCompare(b.id));
    if (heads.length === 1) return { kind: 'resolved', head: heads[0], via: 'scene' };
    if (heads.length > 1) {
      return { kind: 'ambiguous', reason: `${heads.length} goals claim the active scene.`, candidates: heads.slice(0, 2) };
    }
  }

  const recent = ctx.store.listHeads(ctx.projectId, { statuses: ['active', 'blocked', 'paused'] });
  if (recent.length === 0) return { kind: 'none' };
  return {
    kind: 'ambiguous',
    reason: 'No goal is selected and none claims the active scene.',
    candidates: recent.slice(0, 2),
  };
}

// ── claims ───────────────────────────────────────────────────────────────

/** Refuse a scene claim that collides with another goal's exclusive claim (or an exclusive one with any). */
function assertClaimable(ctx: GoalContext, goalId: string, sceneId: string, mode: ClaimMode): void {
  for (const c of ctx.store.openClaimsOnScope(ctx.projectId, 'scene', sceneId)) {
    if (c.goalId === goalId) continue;
    const holder = ctx.store.getHead(ctx.projectId, c.goalId);
    if (!holder) continue;
    // S-392 (mgmt ruling): an achieved goal's claims stay OPEN for ACHIEVED_CLAIM_HOLD_MS (then the sweep releases them
    // as scope.released events), but as SHARED: they never block another goal, which may take the scene even
    // exclusively ("finished the breakbeat, now add bass" must not wait a day). The other goal's briefing names it.
    if (!CLAIM_HOLDING_STATUSES.includes(holder.status)) continue;
    if (c.mode === 'exclusive' || mode === 'exclusive') {
      throw new GoalLedgerError(
        'conflict',
        `Scene '${sceneId}' is claimed${c.mode === 'exclusive' ? ' exclusively' : ''} by goal '${holder.id}' ("${holder.title}").`
      );
    }
  }
}

function assertScenesExist(ctx: GoalContext, sceneIds: readonly string[]): void {
  if (sceneIds.length === 0) return;
  const db: Database.Database = ctx.store.db;
  const placeholders = sceneIds.map((): string => '?').join(', ');
  const rows = db
    .prepare(`SELECT id FROM loop_sections WHERE project_id = ? AND id IN (${placeholders})`)
    .all(ctx.projectId, ...sceneIds) as Array<{ id: string }>;
  const found = new Set(rows.map((r): string => r.id));
  const missing = sceneIds.filter((id: string): boolean => !found.has(id));
  if (missing.length > 0) throw new GoalLedgerError('invalid', `No scene ${missing.map((m) => `'${m}'`).join(', ')} in this project.`);
}

function claimEvents(ctx: GoalContext, state: GoalState | null, goalId: string, sceneIds: readonly string[], mode: ClaimMode): AppendGoalEventInput[] {
  const wanted = [...new Set(sceneIds)].sort();
  const open = (state?.claims ?? []).filter((c: GoalScopeClaim): boolean => c.releasedAt === null && c.scopeKind === 'scene');
  const out: AppendGoalEventInput[] = [];
  for (const c of open) {
    if (!wanted.includes(c.scopeId)) out.push(event(ctx, goalId, 'scope.released', { scopeKind: 'scene', scopeId: c.scopeId }));
  }
  for (const sceneId of wanted) {
    const held = open.find((c) => c.scopeId === sceneId);
    if (held && held.mode === mode) continue;
    assertClaimable(ctx, goalId, sceneId, mode);
    out.push(event(ctx, goalId, 'scope.claimed', { scopeKind: 'scene', scopeId: sceneId, mode }));
  }
  return out;
}

// ── operations ────────────────────────────────────────────────────────────

export interface CreateGoalInput {
  brief: string;
  title?: string;
  origin: GoalOrigin;
  outcome?: unknown;
  thresholdsVersion?: string;
  parentGoalId?: string;
  scenes?: readonly string[];
  claimMode?: ClaimMode;
  /** Make it this participant's current goal (default true). A `ui-inferred` goal is always proposed. */
  activate?: boolean;
}

export interface OperationOutcome {
  state: GoalState;
  events: GoalEventRecord[];
  previousStatus: GoalStatus | null;
}

function appendAll(ctx: GoalContext, inputs: AppendGoalEventInput[], goalId: string, previous: GoalStatus | null): OperationOutcome {
  const results = ctx.store.appendEvents(inputs);
  const last = results[results.length - 1];
  if (!last) throw new GoalLedgerError('invalid', `Nothing to append for goal '${goalId}'.`);
  return { state: last.state, events: results.map((r) => r.event), previousStatus: previous };
}

export function createGoal(ctx: GoalContext, input: CreateGoalInput): OperationOutcome {
  ctx.store.assertLedger();
  if (input.brief.trim().length === 0) throw new GoalLedgerError('invalid', 'A goal needs a brief (the user’s words).');
  if (input.outcome !== undefined && !isOutcomeEnvelope(input.outcome)) {
    throw new GoalLedgerError('invalid', 'outcome must be {"version": "<spec version>", "clauses": [ … ]}.');
  }
  let parentGoalId: string | null = null;
  if (input.parentGoalId) {
    const parent = resolveGoalRef(ctx, input.parentGoalId);
    if (parent.kind !== 'resolved') throw new GoalLedgerError('goal_not_found', `No parent goal '${input.parentGoalId}' in this project.`);
    if (parent.head.parentGoalId !== null) {
      throw new GoalLedgerError('invalid', `Goal '${parent.head.id}' is already a sub-goal; goals nest at most two deep.`);
    }
    parentGoalId = parent.head.id;
  }
  const proposed = input.origin === 'ui-inferred' || input.activate === false;
  const scenes = input.scenes ?? [];
  if (proposed && scenes.length > 0) throw new GoalLedgerError('invalid', 'A proposed goal cannot claim scenes; activate it first.');
  assertScenesExist(ctx, scenes);

  const goalId = ctx.newId();
  const title = input.title !== undefined && input.title.trim().length > 0 ? input.title.trim() : deriveTitle(input.brief);
  const inputs: AppendGoalEventInput[] = [
    event(ctx, goalId, 'goal.created', {
      title,
      brief: input.brief,
      origin: input.origin,
      status: proposed ? 'proposed' : 'active',
      parentGoalId,
      outcome: input.outcome,
      thresholdsVersion: input.thresholdsVersion,
    }),
    ...claimEvents(ctx, null, goalId, scenes, input.claimMode ?? 'shared'),
  ];
  if (!proposed) inputs.push(event(ctx, goalId, 'goal.activated', {}));
  return appendAll(ctx, inputs, goalId, null);
}

export interface UpdateGoalInput {
  title?: string;
  outcome?: unknown;
  thresholdsVersion?: string;
  /** Replace the goal's scene claims with exactly these scenes. */
  scenes?: readonly string[];
  claimMode?: ClaimMode;
  blocker?: GoalBlocker;
  clearBlocker?: GoalBlocker['kind'];
}

export function updateGoal(ctx: GoalContext, head: GoalHead, input: UpdateGoalInput): OperationOutcome & { fields: string[] } {
  const state = ctx.store.getState(ctx.projectId, head.id);
  if (!state) throw new GoalLedgerError('goal_not_found', `No goal '${head.id}' in this project.`);
  const inputs: AppendGoalEventInput[] = [];
  const fields: string[] = [];
  if (input.title !== undefined) {
    const title = input.title.trim();
    if (title.length === 0) throw new GoalLedgerError('invalid', 'title cannot be empty.');
    if (title !== head.title) {
      inputs.push(event(ctx, head.id, 'goal.updated', { title }));
      fields.push('title');
    }
  }
  if (input.outcome !== undefined || input.thresholdsVersion !== undefined) {
    let next: OutcomeEnvelope | null = headOutcome(head);
    if (input.outcome !== undefined) {
      if (!isOutcomeEnvelope(input.outcome)) {
        throw new GoalLedgerError('invalid', 'outcome must be {"version": "<spec version>", "clauses": [ … ]}.');
      }
      next = input.outcome;
    }
    if (!next) throw new GoalLedgerError('invalid', 'thresholdsVersion needs an outcome; pass outcome as well.');
    const sameOutcome = head.outcomeJson === canonicalJson(next);
    const sameThresholds = input.thresholdsVersion === undefined || input.thresholdsVersion === head.thresholdsVersion;
    if (!(sameOutcome && sameThresholds)) {
      inputs.push(
        event(ctx, head.id, 'outcome.revised', {
          outcome: next,
          thresholdsVersion: input.thresholdsVersion,
          diff: computeClauseDiff(headOutcome(head), next),
        })
      );
      fields.push('outcome');
    }
  }
  if (input.scenes !== undefined || input.claimMode !== undefined) {
    if (head.status === 'proposed' || head.status === 'abandoned') {
      throw new GoalLedgerError('invalid', `A ${head.status} goal cannot claim scenes; activate it first.`);
    }
    const currentScenes = state.claims.filter((c) => c.releasedAt === null && c.scopeKind === 'scene').map((c) => c.scopeId);
    const scenes = input.scenes ?? currentScenes;
    assertScenesExist(ctx, scenes);
    const claims = claimEvents(ctx, state, head.id, scenes, input.claimMode ?? 'shared');
    if (claims.length > 0) fields.push('claims');
    inputs.push(...claims);
  }
  if (input.blocker !== undefined) {
    inputs.push(event(ctx, head.id, 'blocker.set', { kind: input.blocker.kind, detail: input.blocker.detail }));
    fields.push('blockers');
  }
  if (input.clearBlocker !== undefined) {
    inputs.push(event(ctx, head.id, 'blocker.cleared', { kind: input.clearBlocker }));
    if (!fields.includes('blockers')) fields.push('blockers');
  }
  if (inputs.length === 0) throw new GoalLedgerError('invalid', 'Nothing to change: pass title, outcome, thresholdsVersion, scenes, claimMode, blocker or clearBlocker.');
  return { ...appendAll(ctx, inputs, head.id, head.status), fields };
}

export function activateGoal(ctx: GoalContext, head: GoalHead): OperationOutcome {
  return appendAll(ctx, [event(ctx, head.id, 'goal.activated', {})], head.id, head.status);
}

export function parkGoal(ctx: GoalContext, head: GoalHead, input: { note: string; checkpointId?: string }): OperationOutcome {
  if (!(['active', 'blocked', 'paused'] as readonly GoalStatus[]).includes(head.status)) {
    throw new GoalLedgerError('invalid', `A ${head.status} goal cannot be parked; only an active, blocked or paused one.`);
  }
  const note = input.note.trim();
  if (note.length === 0) throw new GoalLedgerError('invalid', 'Parking needs a note (where you stopped, what is next).');
  if (input.checkpointId) {
    const row = ctx.store.db
      .prepare(`SELECT id FROM checkpoints WHERE id = ? AND project_id = ?`)
      .get(input.checkpointId, ctx.projectId) as { id: string } | undefined;
    if (!row) throw new GoalLedgerError('invalid', `No checkpoint '${input.checkpointId}' in this project.`);
  }
  const sceneIds = ctx.store
    .claims(ctx.projectId, head.id, { openOnly: true })
    .filter((c) => c.scopeKind === 'scene')
    .map((c) => c.scopeId)
    .sort();
  let trackIds: string[] = [];
  if (sceneIds.length > 0) {
    const placeholders = sceneIds.map((): string => '?').join(', ');
    trackIds = (
      ctx.store.db
        .prepare(`SELECT id FROM tracks WHERE project_id = ? AND scene_id IN (${placeholders}) ORDER BY id`)
        .all(ctx.projectId, ...sceneIds) as Array<{ id: string }>
    ).map((r): string => r.id);
  }
  return appendAll(
    ctx,
    [
      event(ctx, head.id, 'goal.parked', {
        note,
        checkpointId: input.checkpointId,
        endSnapshot: { goalEventSeq: head.headSeq, sceneIds, trackIds },
      }),
    ],
    head.id,
    head.status
  );
}

export function abandonGoal(ctx: GoalContext, head: GoalHead, reason: string): OperationOutcome {
  if (head.status === 'abandoned') throw new GoalLedgerError('invalid', `Goal '${head.id}' is already abandoned.`);
  const why = reason.trim();
  if (why.length === 0) throw new GoalLedgerError('invalid', 'Abandoning needs a reason.');
  return appendAll(ctx, [event(ctx, head.id, 'goal.abandoned', { reason: why })], head.id, head.status);
}

export interface DecisionInput {
  choice: string;
  why: string;
  alternatives?: readonly string[];
  evidence?: readonly unknown[];
  by: string;
}

export function recordDecision(ctx: GoalContext, head: GoalHead, input: DecisionInput): OperationOutcome {
  const choice = input.choice.trim();
  const why = input.why.trim();
  if (choice.length === 0 || why.length === 0) throw new GoalLedgerError('invalid', 'A decision needs a choice and a why.');
  const alternatives = (input.alternatives ?? []).map((a: string): string => a.trim()).filter((a: string): boolean => a.length > 0);
  return appendAll(
    ctx,
    [event(ctx, head.id, 'decision.recorded', { choice, why, alternatives, evidence: [...(input.evidence ?? [])], by: input.by })],
    head.id,
    head.status
  );
}

// ── briefing snapshot ───────────────────────────────────────────────────────

function tableExists(db: Database.Database, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

/** Everything `buildGoalBriefing` renders, read in deterministic order. */
export function loadBriefingSnapshot(ctx: GoalContext, memories: MemoryStore, head: GoalHead): BriefingSnapshot {
  const { store, projectId } = ctx;
  const decisionLimit = BRIEFING_BUDGETS.limits.decisions;
  const decisions = store.events(projectId, head.id, { kinds: ['decision.recorded'], limit: decisionLimit, newestFirst: true }).reverse();
  const [lastVerdict] = store.events(projectId, head.id, { kinds: ['verdict.recorded'], limit: 1, newestFirst: true });
  const [boundary] = store.events(projectId, head.id, { kinds: RUN_BOUNDARY_KINDS, limit: 1, newestFirst: true });
  const sinceLimit = BRIEFING_BUDGETS.limits.sinceEvents;
  const afterSeq = boundary ? boundary.seq : 0;
  const sinceNewest = store.events(projectId, head.id, { afterSeq, limit: sinceLimit, newestFirst: true }).reverse();
  const sinceTotal = (
    store.db.prepare(`SELECT COUNT(*) AS n FROM goal_events WHERE project_id = ? AND goal_id = ? AND seq > ?`).get(projectId, head.id, afterSeq) as {
      n: number;
    }
  ).n;
  const openClaims = store.claims(projectId, head.id, { openOnly: true });
  // S-392 (mgmt ruling): other goals that were achieved on this goal's scopes and still hold them (shared) — so
  // nothing is lost silently. Derived from open claims, not the clock: the sweep's release ends it (deterministic).
  const recentlyAchieved: Array<{ scopeKind: string; scopeId: string; goalId: string; title: string }> = [];
  for (const claim of openClaims) {
    for (const other of store.openClaimsOnScope(projectId, claim.scopeKind, claim.scopeId)) {
      if (other.goalId === head.id) continue;
      const otherHead = store.getHead(projectId, other.goalId);
      if (otherHead?.status === 'achieved') {
        recentlyAchieved.push({ scopeKind: claim.scopeKind, scopeId: claim.scopeId, goalId: otherHead.id, title: otherHead.title });
      }
    }
  }
  recentlyAchieved.sort((a, b) => `${a.scopeKind}:${a.scopeId}:${a.goalId}`.localeCompare(`${b.scopeKind}:${b.scopeId}:${b.goalId}`));
  return {
    head,
    openClaims,
    recentlyAchieved,
    lastVerdict: lastVerdict ?? null,
    decisions,
    decisionTotal: store.countEvents(projectId, head.id, 'decision.recorded'),
    memories: memories.forGoal(projectId, head.id),
    conflicts: memories.conflictsForGoal(projectId, head.id),
    boundary: boundary ?? null,
    sinceEvents: sinceNewest,
    sinceTotal,
    // S-731: a core song's intent log is in the song (its own action log), not this fold's DB.
    ...(projectId.startsWith('core:')
      ? { intentLogAvailable: IntentLog.getInstance().isDurable(projectId), intentLogInSong: true }
      : { intentLogAvailable: tableExists(store.db, 'session_intents') }),
    parent: head.parentGoalId ? store.getHead(projectId, head.parentGoalId) : null,
    children: store.childHeads(projectId, head.id),
  };
}
