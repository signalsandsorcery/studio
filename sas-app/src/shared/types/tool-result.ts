/**
 * Rich response envelope types for tool results.
 *
 * Every ToolRegistry tool result carries semantic feedback for agent
 * consumers (CLI, MCP, HTTP API): on success, a list of suggested
 * `nextSteps` with the IDs already substituted; on failure, a structured
 * `remediation` block telling the caller WHY it failed and WHAT to do.
 *
 * Both `nextSteps[].mcp` and `remediation.mcp` are the canonical structured
 * forms — agents should call those rather than re-parse the human-readable
 * `cli` strings.
 *
 * See docs-ai-planning/ai-orchestration-design.md §8 (Standard Response Envelope).
 */

/**
 * A suggested follow-up command an agent could run after a successful tool
 * call. Carries both a human-readable CLI string (with IDs already
 * substituted) and an optional structured form for MCP/HTTP callers.
 */
export interface NextStep {
  /** One-line human description, e.g. "Compose tracks for this scene" */
  description: string;
  /** Exact CLI command, with IDs substituted, e.g. `sas run scene_activate -p sceneId=a1b2c3d4` */
  cli: string;
  /** Structured form for MCP / direct HTTP callers. Preferred over parsing `cli`. */
  mcp?: { tool: string; args: Record<string, unknown> };
  /**
   * Rendering hint for the CLI. `'primary'` is shown solid; `'secondary'` is
   * dimmed. Defaults to `'primary'` when unset.
   */
  priority?: 'primary' | 'secondary';
}

/**
 * Canonical taxonomy of error categories. Every `Remediation` carries one
 * — used for metrics, dedupe, and for agents to dispatch on the cause
 * rather than parse free-text error messages.
 */
export type RemediationCategory =
  | 'no_project_bound'
  | 'no_active_scene'
  | 'scene_not_found'
  | 'track_not_found'
  | 'engine_unreachable'
  /** S-468 H4: the engine answered, but this build does not serve the method (METHOD_NOT_FOUND / NOT_AVAILABLE). Permanent: never retryable. */
  | 'engine_feature_unavailable'
  | 'validation_failed'
  | 'transition_render_in_progress'
  | 'freeze_in_progress'
  | 'render_in_progress'
  | 'sample_not_found'
  | 'fs_path_invalid'
  | 'unsupported_value'
  | 'clarification_needed'
  | 'transition_not_found'
  | 'plugin_not_enabled'
  | 'sample_lib_not_indexed'
  | 'deck_busy'
  | 'concurrent_mutation_rejected'
  | 'approval_denied'
  /** S-645: an irreversible call needed approval and no app window was attached to ask (typed `APPROVAL_REQUIRED`). */
  | 'approval_required'
  | 'consent_denied'
  | 'ui_unavailable'
  /** D-872: an audio device the user must connect, start or choose (no input, or one that will not open). */
  | 'audio_device_unavailable'
  | 'unknown';

/**
 * Status of a single prerequisite step.
 *
 *   - `satisfied`: the precondition is met right now.
 *   - `missing`:   the precondition isn't met; the agent must act.
 *   - `optional`:  not required for the action to succeed, but recommended
 *                  (e.g., set a key/BPM before generating).
 */
export type PrereqStatus = 'satisfied' | 'missing' | 'optional';

/**
 * Canonical id for each prerequisite a tool can depend on. The
 * AST-derived graph references these ids, and `materializeStep()` knows
 * how to turn each into a `PrerequisiteStep` against the current state.
 *
 * Adding a new id requires (a) a corresponding `materializeStep` branch
 * and (b) at least one prereq helper in `src/main/tools/lib/prerequisites.ts`
 * that produces it (so the AST walker has something to detect).
 */
export type PrereqId =
  | 'project_bound'
  | 'scene_active'
  | 'scene_exists'
  | 'track_exists'
  | 'track_role'
  | 'engine_running'
  | 'sample_in_lib'
  | 'transition_exists'
  | 'transition_not_rendering'
  | 'track_has_plugin'
  | 'track_has_midi'
  | 'deck_has_clip'
  | 'plugin_enabled'
  | 'sample_lib_indexed';

/**
 * One step in the prerequisite chain. The chain is the entire ordered list
 * of preconditions a tool needs to succeed; each step carries its current
 * status plus a copy-pasteable next-step CLI command and structured MCP
 * call. Agents read the whole chain in one round-trip and can plan ahead
 * instead of failing-recovering-failing-recovering.
 */
export interface PrerequisiteStep {
  /** Stable id — drives metrics and lets agents pattern-match without parsing strings. */
  id: PrereqId;
  /** Computed against the current project/engine state at response time. */
  status: PrereqStatus;
  /** Human-readable label, e.g. "A bound project". */
  description: string;
  /** What we observed, e.g. "no project bound" | "Verse" | "track 'Bass' (role=bass)". */
  observed?: string;
  /** Exact CLI command to satisfy this step, with any known IDs substituted. */
  cli: string;
  /** Structured form preferred by MCP / HTTP callers. */
  mcp: { tool: string; args: Record<string, unknown> };
}

/**
 * Audio preview reference returned by tools that produce or reference
 * a rendered scene/track. Drops directly into `OperationResult.changes.audio`.
 *
 * `url` is a `file://` URL the agent can pass to a media player or
 * inline transcription model. `summary` is a 1-line description suitable
 * for the agent to paste straight into a user-facing response.
 *
 * Mirror of `AudioPreview` in `src/main/services/audio-preview-service.ts`.
 */
export interface AudioPreviewEnvelope {
  url: string;
  durationSeconds: number;
  sampleRate: number;
  contentHash: string;
  summary: string;
  cacheHit: boolean;
  staleness: 'fresh' | 'stale_render' | 'no_render' | 'rendered_now';
}

/**
 * Per-track quality signals for a generated MIDI clip. Mirrors
 * `MidiQualityOutput` in `src/main/services/midi-quality-signals.ts`.
 *
 * Drops directly into `OperationResult.changes.quality`.
 */
export interface QualityEnvelope {
  notes_generated: number;
  density_class: 'silent' | 'sparse' | 'moderate' | 'busy' | 'dense';
  /** Sorted unique pitch classes 0-11 used by the clip. */
  pitch_class_set: number[];
  repair_attempts: number;
  /** 1-line agent-readable warning when role/pitch coherence is suspect. */
  coherence_warning?: string;
}

/**
 * Plan reference returned alongside results from tools that executed a
 * plan (typically `sas_apply_plan` and the creative composites).
 * Mirrors `PlanApplyResult` in `src/shared/types/agent-plan.ts`.
 */
export interface PlanEnvelope {
  plan_id: string;
  type: string;
  checkpoint?: string;
  applied_steps: number;
  total_steps: number;
}

/**
 * One option in a clarification choice list. Carries both a human label
 * (rendered as a numbered choice in the CLI / chat UI) and the structured
 * forms an agent or script picks up to follow through.
 */
export interface ClarificationOption {
  /** Human-readable label, e.g. "A → B (the most recent transition)". */
  label: string;
  /** Optional one-line explanation rendered under the label. */
  detail?: string;
  /** Exact CLI command that selects this option, with IDs substituted. */
  cli: string;
  /** Structured form preferred by MCP / HTTP callers. */
  mcp: { tool: string; args: Record<string, unknown> };
}

/**
 * Clarification envelope for ambiguous requests.
 *
 * When a tool can't unambiguously act on the user's request — e.g. the
 * user said "regenerate the transition" and there are three transitions —
 * it returns `success: false` plus a `clarification` block. The PI-Agent
 * renders this as a multiple-choice question instead of an error; the CLI
 * human mode prints the options as a numbered list.
 *
 * Distinct from `Remediation`: a remediation says "you need X first";
 * a clarification says "your request maps to multiple valid actions —
 * which one?".
 */
export interface Clarification {
  /** Question to render to the user, e.g. "Which transition did you mean?". */
  question: string;
  /** 2+ options to choose between. */
  options: ClarificationOption[];
  /** Free-text context the agent can show as a preamble. */
  context?: string;
}

/**
 * Structured remediation for a tool failure. Replaces the legacy
 * `suggestion: string` field. Tells the caller why something failed and
 * what to do next.
 */
export interface Remediation {
  /** Why it failed, in plain English. */
  reason: string;
  /** What to do — one-sentence directive. */
  fix: string;
  /** Optional concrete CLI command the caller can run to recover. */
  cli?: string;
  /** Structured form of the remediation step for MCP / HTTP callers. */
  mcp?: { tool: string; args: Record<string, unknown> };
  /** Canonical category — used for metrics and programmatic dispatch. */
  category: RemediationCategory;
  /**
   * Ordered head→leaf list of every precondition the failed tool needs.
   * Painted in full — including already-satisfied steps — so the agent can
   * see the whole road and plan the next ~3 actions in one round-trip.
   * Populated by `getPrerequisiteChain()` in the prereq-graph service.
   */
  prerequisiteChain?: PrerequisiteStep[];
  /**
   * Free-text goal label, e.g. "generate a bassline". Used in the rendered
   * header ("To <goal> you need (in order):"). When unset, the renderer
   * falls back to the tool's action name.
   */
  goal?: string;
  /**
   * The failure is transient — the system is busy, not broken. Tools that
   * wrap inherently-racy gates (e.g. `tracksLoaded`, `engineReady`,
   * `graphReady` waits in workflows/gates.ts) set this to `true` when the
   * autoResolve timeout elapses. Agents (chat-plugin, sas CLI) treat
   * `retryable === true` as a signal to retry the SAME call once before
   * surfacing the failure to the user. Keeps the prompt out of pattern-
   * matching error strings ("in flight", "loading", etc.) — the structural
   * signal is the contract instead.
   */
  retryable?: boolean;
}
