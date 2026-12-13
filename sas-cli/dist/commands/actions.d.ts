/**
 * `sas` action-surface commands.
 *
 * These match the auto-discovery + help pattern described in Section 23.2 of
 * sas-app/docs-ai-planning/ai-orchestration-design.md: agents should
 * be able to discover every tool registered on the main process without
 * the CLI needing a hand-written subcommand per tool.
 *
 *   sas list-actions              — list visible (core) actions
 *   sas list-actions --all        — include deferred actions
 *   sas help <action>             — man-page-style docs for one action
 *   sas run <action> [--json BODY | -p K=V ...]
 *                                 — generic dispatch of POST /api/v1/execute
 */
import type { Command } from 'commander';
export interface ActionInfo {
    name: string;
    description: string;
    inputSchema?: {
        type?: string;
        properties?: Record<string, {
            type?: string;
            description?: string;
            enum?: unknown[];
        }>;
        required?: string[];
    };
    deferLoading?: boolean;
    cli?: {
        command?: string;
        examples?: string[];
    };
    /**
     * Ordered prerequisite IDs from the dependency graph. Surfaced in
     * `sas help <action>` so agents see the full state-precondition chain
     * before invoking. Same data the runtime returns as `prerequisiteChain`
     * on failure.
     */
    prerequisites?: ReadonlyArray<string>;
    /**
     * Declared output keys for `${steps.<this-step-id>.outputs.<key>}`
     * references in plans. Surfaced in `sas help <action>` so agents can see
     * what's emitted before they pipe a step's outputs into the next step.
     * Mirrors the `outputSchema` field on the server's ToolDefinition.
     */
    outputs?: {
        type?: string;
        properties?: Record<string, {
            type?: string;
            description?: string;
        }>;
        required?: string[];
    };
}
export declare function parseParamFlags(pairs: string[], schemaProps?: Record<string, {
    type?: string;
}>): Record<string, unknown>;
export declare function registerActionCommands(program: Command): void;
export declare function renderHelp(action: ActionInfo): void;
//# sourceMappingURL=actions.d.ts.map