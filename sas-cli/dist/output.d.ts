/**
 * Output formatting — human-readable vs JSON.
 *
 * Renders the rich response envelope (`nextSteps`, `remediation`) defined in
 * sas-app's `src/shared/types/tool-result.ts`. The types are mirrored
 * here because the CLI is a sibling repo, not a workspace package — keep
 * `NextStep` and `Remediation` shapes equivalent on both sides (a CI shape-
 * equivalence test enforces drift-protection).
 */
import type { ApiEnvelope } from './client';
export declare function setJsonMode(enabled: boolean): void;
export declare function isJsonMode(): boolean;
export declare function setColorMode(enabled: boolean): void;
/**
 * Print API response. In JSON mode, outputs raw JSON.
 * In human mode, outputs formatted text.
 */
export declare function printResult<T>(envelope: ApiEnvelope<T>, humanFormatter?: (data: T) => string): void;
/**
 * Print a simple table from array of objects
 */
export declare function printTable(rows: Record<string, unknown>[], columns?: string[]): void;
/**
 * Get exit code from envelope
 */
export declare function exitCodeFromEnvelope(envelope: ApiEnvelope): number;
export interface NextStep {
    description: string;
    cli: string;
    mcp?: {
        tool: string;
        args: Record<string, unknown>;
    };
    priority?: 'primary' | 'secondary';
}
export type RemediationCategory = 'no_project_bound' | 'no_active_scene' | 'scene_not_found' | 'track_not_found' | 'engine_unreachable'
/** The engine answered, but this build does not serve the method. Permanent: never retryable. */
 | 'engine_feature_unavailable' | 'validation_failed' | 'transition_render_in_progress' | 'freeze_in_progress' | 'render_in_progress' | 'sample_not_found' | 'fs_path_invalid' | 'unsupported_value' | 'clarification_needed' | 'transition_not_found' | 'plugin_not_enabled' | 'sample_lib_not_indexed' | 'deck_busy' | 'concurrent_mutation_rejected' | 'approval_denied'
/** an irreversible call needed approval and no app window was attached to ask (`APPROVAL_REQUIRED`). */
 | 'approval_required' | 'consent_denied' | 'ui_unavailable' | 'audio_device_unavailable' | 'unknown';
/**
 * Status of a single prerequisite step. Mirror of sas-app's
 * PrereqStatus union.
 */
export type PrereqStatus = 'satisfied' | 'missing' | 'optional';
/**
 * Canonical id for each prerequisite a tool can depend on. Mirror of
 * sas-app's PrereqId.
 */
export type PrereqId = 'project_bound' | 'scene_active' | 'scene_exists' | 'track_exists' | 'track_role' | 'engine_running' | 'sample_in_lib' | 'transition_exists' | 'transition_not_rendering' | 'track_has_plugin' | 'track_has_midi' | 'deck_has_clip' | 'plugin_enabled' | 'sample_lib_indexed';
/**
 * One step in the prerequisite chain. Mirror of sas-app's
 * PrerequisiteStep — read by `printPrerequisiteChain` to render the full
 * "what's done / what's missing / next step" block in failure responses
 * and in `sas plan` output.
 */
export interface PrerequisiteStep {
    id: PrereqId;
    status: PrereqStatus;
    description: string;
    observed?: string;
    cli: string;
    mcp: {
        tool: string;
        args: Record<string, unknown>;
    };
}
export interface Remediation {
    reason: string;
    fix: string;
    cli?: string;
    mcp?: {
        tool: string;
        args: Record<string, unknown>;
    };
    category: RemediationCategory;
    /**
     * Ordered head→leaf list of every precondition the failed tool needs.
     * Painted in full — including already-satisfied steps — so the agent
     * can plan the next ~3 actions in one round-trip.
     */
    prerequisiteChain?: PrerequisiteStep[];
    /** Free-text goal label, e.g. "generate a bassline". */
    goal?: string;
    /**
     * The failure is transient (busy, not broken): the same call can succeed once the app is free.
     * Unset or false means do not retry (e.g. engine_feature_unavailable, an RPC timeout).
     */
    retryable?: boolean;
}
/** One choice in a clarification. Mirror of sas-app's ClarificationOption. */
export interface ClarificationOption {
    label: string;
    detail?: string;
    cli: string;
    mcp: {
        tool: string;
        args: Record<string, unknown>;
    };
}
/**
 * The request maps to several valid actions (e.g. an ambiguous scene name) —
 * `success: false` plus the choices. Mirror of sas-app's Clarification.
 */
export interface Clarification {
    question: string;
    options: ClarificationOption[];
    context?: string;
}
/**
 * Tool dispatch ("/api/v1/execute") returns a doubly-wrapped envelope:
 *   - Outer ApiEnvelope.success — was the HTTP call OK?
 *   - Inner OperationResult.success — did the tool itself succeed?
 *
 * Most CLI commands want to surface either failure as a single error and
 * format the changes payload on success. These helpers do that consistently.
 */
export interface OperationResultLike {
    success: boolean;
    message?: string;
    error?: string;
    /** Failure evidence from the app; unknown is not equivalent to false. */
    errorDetails?: Record<string, unknown>;
    /** @deprecated use `remediation` for new code; kept for back-compat. */
    suggestion?: string;
    remediation?: Remediation;
    clarification?: Clarification;
    nextSteps?: NextStep[];
    changes?: Record<string, unknown>;
    events?: unknown[];
}
/**
 * Render the prerequisite chain block to stderr/stdout. The chain is the
 * ordered head→leaf list of every precondition the failed tool needs;
 * already-satisfied steps are shown too so the agent sees the whole road.
 *
 * Renders to stderr by default (matches `printRemediation`) — pass
 * `{ stream: 'stdout' }` from `sas plan` so the structured output flows
 * through stdout.
 */
declare function printPrerequisiteChain(steps: PrerequisiteStep[], goal?: string, opts?: {
    stream?: 'stdout' | 'stderr';
}): void;
/**
 * Render a `remediation` block to stderr (success=false case).
 *
 *   Reason: ...
 *   Fix:    ...
 *   Try:    sas ...
 *   <prerequisite chain block, when present>
 */
declare function printRemediation(r: Remediation): void;
/**
 * Render a `clarification` block's choices to stderr (success=false case).
 * The question is the failure's message; without the numbered choices an
 * agent reading the human output could not act on it.
 *
 *   Options:
 *     1. <label>  (<detail>)
 *          <cli>
 */
declare function printClarification(c: Clarification): void;
/**
 * Render the `nextSteps` block to stdout (success=true case).
 *
 *   Next steps:
 *     • <primary description>
 *         <cli>
 *     • <secondary description>          (dim)
 *         <cli>                          (dim)
 */
declare function printNextSteps(steps: NextStep[]): void;
export declare function printToolResult<T extends OperationResultLike>(envelope: ApiEnvelope<T>, humanFormatter?: (op: T) => void): void;
export declare function exitCodeFromToolResult<T extends OperationResultLike>(envelope: ApiEnvelope<T>): number;
export declare const __testing: {
    printRemediation: typeof printRemediation;
    printClarification: typeof printClarification;
    printNextSteps: typeof printNextSteps;
    printPrerequisiteChain: typeof printPrerequisiteChain;
    setColorMode: typeof setColorMode;
    ANSI: {
        readonly reset: "\u001B[0m";
        readonly bold: "\u001B[1m";
        readonly dim: "\u001B[2m";
        readonly red: "\u001B[31m";
        readonly green: "\u001B[32m";
        readonly yellow: "\u001B[33m";
        readonly cyan: "\u001B[36m";
    };
};
export { printPrerequisiteChain };
//# sourceMappingURL=output.d.ts.map