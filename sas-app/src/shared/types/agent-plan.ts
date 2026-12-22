/**
 * Plan-as-artifact types — Phase 5.
 *
 * Plans are first-class JSON artifacts that an agent can read, edit,
 * validate, and apply *or* reject. The pattern (per Anthropic, MCP, and
 * the DAWZY DAW-agent prototype):
 *
 *     inspect → plan → validate → preview → commit → undo
 *
 * Mutations begin life as a typed `Plan`. `plan-validator.ts` checks
 * preconditions, schema validity, and risk; `plan-executor.ts` runs the
 * steps idempotently against `ToolRegistry`, with auto-checkpoint via
 * `checkpoint-service.ts`. Failures replay compensate hooks LIFO; the
 * checkpoint can be manually restored with `user_undo` (the plan is one undo step).
 *
 * This is the *contract* between deterministic systems (S&S) and
 * non-deterministic agents (Claude / Cursor / etc.) — the schema must
 * stay stable. `plan_schema_version: 1` is the first ABI; future bumps
 * require a migrator.
 */

/**
 * Top-level type tag identifying what kind of mutation a plan describes.
 * Each PlanType has its own builder in `plan-builder.ts` and its own
 * validator branch in `plan-validator.ts`.
 *
 * `composite` is reserved for plans emitted by creative composites
 * (`make_beat`, `revise_*`, etc.) where the plan's `steps` may chain
 * multiple primitive types.
 */
export type PlanType =
  | 'scene_create'
  | 'scene_revise'
  | 'track_revise'
  | 'transition_create'
  | 'mix_balance'
  | 'render_preview'
  | 'composite';

/**
 * Risk level for `wouldDelete` / `wouldModify` previews. Drives the
 * agent's confirmation strategy: `'low'` → auto-apply; `'medium'` →
 * single-user-confirm; `'high'` → require explicit `--require-confirmation`.
 */
export type PlanRiskLevel = 'low' | 'medium' | 'high';

/**
 * Source of a plan — used for analytics, audit trails, and to scope
 * eviction policies. CLI-emitted plans default to a 24h checkpoint TTL;
 * MCP-emitted plans default to 1h (agents iterate fast).
 */
export type PlanCreatedBy = 'cli' | 'mcp' | 'workflow';

/**
 * A single step in the plan. Steps run sequentially. Each step's
 * `outputs` may be referenced by later steps via `${steps.<id>.outputs.<key>}`
 * placeholders in `inputs` (resolved by the executor at run-time).
 *
 * `compensate` is the inverse operation that fires LIFO when a later
 * step fails. Auto-derived for known step types — explicit only when
 * a tool's compensation differs from the canonical mapping
 * (e.g., `create_track` → `delete_track`).
 */
export interface PlanStep {
  /**
   * Deterministic, stable id. Convention: `${plan.id}.${index}.${type}`.
   * Used as the idempotency key for re-runs after partial failure.
   */
  id: string;
  /**
   * The ToolRegistry action this step invokes (e.g. `'scene_create'`,
   * `'dsl_track_create'`, `'dsl_generate_midi'`). Plan-validator checks
   * the action exists in the registry.
   */
  type: string;
  /**
   * Inputs forwarded to the tool. Values may be literals OR
   * `${steps.<id>.outputs.<key>}` references, resolved at run-time.
   */
  inputs: Record<string, unknown>;
  /**
   * Captured at apply time; populated incrementally as the executor
   * runs. Reading these mid-plan from a sibling step is how plan
   * graphs chain (e.g. `create_scene` outputs `sceneId`, which
   * `create_track` inputs reference).
   */
  outputs?: Record<string, unknown>;
  /**
   * Inverse operation. Auto-derived from `type` if omitted; explicit
   * only when the canonical compensation differs.
   *
   * Compensation runs LIFO when a later step fails — i.e., this step's
   * `compensate` only fires if the step *succeeded* and a *subsequent*
   * step failed.
   */
  compensate?: { tool: string; args: Record<string, unknown> };
  /** Lifecycle status. Updated by the executor as the plan runs. */
  status?: 'pending' | 'in_progress' | 'completed' | 'failed' | 'compensated';
  /** Populated when `status === 'failed'`. */
  error?: string;
  /**
   * Optional human-readable label. Lets the validator's `preview`
   * block describe the plan in user-facing terms ("Create scene
   * 'Verse'" vs "scene_create").
   */
  label?: string;
}

/**
 * Top-level plan. Self-describing JSON that an agent can read, edit,
 * and explain to the user before touching the project.
 */
export interface Plan {
  /**
   * Stable plan id. Convention: `plan-${type}-${timestamp}-${shortuuid}`.
   * Agents key revisions by this — `revise_track` may reference a prior
   * plan's id to inherit defaults.
   */
  id: string;
  /**
   * Free-text user-facing goal — mirrored straight from the user's
   * input. Used in the rendered "To <intent> we'd…" header.
   */
  intent: string;
  type: PlanType;
  /**
   * State the plan assumes at apply time. Validator confirms before
   * `apply` runs — failure produces a `prerequisiteChain`-shaped
   * remediation (Phase 3 work).
   */
  preconditions: {
    /** True ⇔ a project must be bound for this plan to apply. */
    project_bound?: boolean;
    /** True ⇔ a scene must be active. Implies `project_bound`. */
    scene_active?: boolean;
    /** When set, plan applies to this specific scene. */
    scene_id?: string;
    /** When set, plan operates on these tracks. */
    track_ids?: string[];
    /** Required tempo at apply time — warns if scene differs. */
    bpm?: number;
    /** Required key at apply time — warns if scene differs. */
    key?: string;
    /** Plan-specific extras (chord progressions, role coverage, …). */
    [k: string]: unknown;
  };
  /** Ordered steps. Executor runs sequentially; references via outputs. */
  steps: PlanStep[];
  /**
   * Rollback strategy. `checkpoint_undo` is the default — auto-create
   * a checkpoint pre-apply, restore on failure. `compensate_per_step`
   * uses LIFO compensate hooks (good for rapid agent iteration with
   * no engine snapshot). `no_rollback` for pure read plans.
   */
  rollback: {
    strategy: 'checkpoint_undo' | 'compensate_per_step' | 'no_rollback';
    /** Populated by `apply` after the checkpoint is saved. */
    checkpoint?: string;
  };
  metadata: {
    /** ISO-8601. */
    created_at: string;
    created_by: PlanCreatedBy;
    /** Composite tool that emitted this plan, e.g. `'make_beat'`. */
    tool_origin?: string;
    /**
     * Schema version. Bump only when the Plan/PlanStep shape changes
     * incompatibly. v1 is the first ABI.
     */
    plan_schema_version: 1;
    /** Optional free-form annotations from the agent. */
    notes?: string;
  };
}

/**
 * Plan validation outcome. Returned by `plan-validator.ts` and shown by
 * `sas validate` (and by `sas apply --dry-run`).
 *
 * Errors block `apply`. Warnings don't, but agents should surface them
 * to the user before proceeding (e.g. "BPM differs from scene context").
 */
export interface PlanValidationResult {
  valid: boolean;
  errors: PlanValidationIssue[];
  warnings: PlanValidationIssue[];
  /**
   * What this plan would do if applied. Drives `--dry-run` output and
   * the `requiresConfirmation` heuristic. All counts are best-effort
   * static analysis; the executor may discover additional details at
   * run-time.
   */
  preview: PlanPreview;
}

export interface PlanValidationIssue {
  /** JSONPath into the offending Plan, e.g. `'$.steps[2].inputs.role'`. */
  path: string;
  /**
   * Stable error code for programmatic dispatch. Examples:
   * `'missing_precondition'`, `'unknown_step_type'`, `'invalid_chord'`,
   * `'duplicate_step_id'`, `'unresolved_reference'`,
   * `'capacity_exceeded'`.
   */
  code: string;
  message: string;
  /**
   * What the agent should call to fix the issue. Mirror of the Phase 3
   * `Remediation.mcp` shape — agents pattern-match on this rather than
   * re-parse the message.
   */
  suggestedFix?: { tool: string; args: Record<string, unknown> };
}

export interface PlanPreview {
  /** Counts of net-new objects this plan creates. */
  wouldCreate?: {
    scenes?: number;
    tracks?: number;
    clips?: number;
    plugins?: number;
  };
  /** Names/IDs of objects this plan modifies in place. */
  wouldModify?: {
    tracks?: string[];
    scenes?: string[];
    clips?: string[];
  };
  /** Names/IDs this plan deletes — high-risk. */
  wouldDelete?: {
    tracks?: string[];
    scenes?: string[];
    clips?: string[];
  };
  /**
   * Aggregate risk class. Drives the `requiresConfirmation` flag and
   * the `apply`-time UX.
   *   - low:    no deletes, ≤2 modifications, no schema changes
   *   - medium: ≤5 modifications OR creates ≥1 new resource
   *   - high:   any delete, OR ≥6 modifications
   */
  riskLevel: PlanRiskLevel;
  /** Convenience: agents check this before auto-applying. */
  requiresConfirmation: boolean;
}

/**
 * Result of a successful `apply`. Embedded into `OperationResult.changes`
 * via the `plan` field on the result envelope.
 */
export interface PlanApplyResult {
  plan_id: string;
  type: PlanType;
  /** Checkpoint name created pre-apply (for undo). */
  checkpoint?: string;
  /** How many of plan.steps actually ran (may be < total on partial failure). */
  applied_steps: number;
  total_steps: number;
  /** Errors from compensated steps, ordered LIFO. */
  compensated_steps?: Array<{ step_id: string; error?: string }>;
}
