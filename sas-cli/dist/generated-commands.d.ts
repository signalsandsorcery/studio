/**
 * Runtime CLI command generator.
 *
 * Reads a cached actions manifest at `~/.sas/actions-manifest.json` and
 * synthesizes Commander subcommands for every ToolRegistry tool that lacks
 * a hand-written CLI command. Hand-written commands always win — the
 * generator skips any (group, verb) pair that is already registered.
 *
 * The manifest is populated by `sas refresh` (one HTTP fetch); the CLI
 * itself stays synchronous on every other invocation, so startup is fast.
 *
 * Group inference rules:
 *   scene_*               → `sas scene <verb>`
 *   dsl_track_*           → `sas track <verb>`
 *   dsl_play / dsl_stop   → `sas transport <verb>`
 *   dsl_set_tempo / dsl_get_tempo_info → `sas transport <verb>`
 *   rack_*                → `sas rack <verb>`
 *   *fx*                  → `sas fx <verb>`
 *   *transition*          → `sas transition <verb>`
 *   *sample*              → `sas sample <verb>`
 *   project_* / list_projects → `sas project <verb>`
 *   anything else         → not generated; reachable via `sas run <name>`
 *
 * Flag names are kebab-cased from `inputSchema` properties; `sceneId` →
 * `--scene-id`, `barLength` → `--bar-length`, etc.
 */
import type { Command } from 'commander';
import { SASClient } from './client';
interface ActionInfo {
    name: string;
    description: string;
    inputSchema?: {
        type?: string;
        properties?: Record<string, {
            type?: string;
            description?: string;
            enum?: unknown[];
            items?: {
                type?: string;
            };
        }>;
        required?: string[];
    };
    deferLoading?: boolean;
    scope?: string;
    cli?: {
        command?: string;
        aliases?: string[];
        examples?: string[];
        flagAliases?: Record<string, string>;
        /** S-135: former `group verb` paths (a rename) — registered hidden, with a "now …" hint. */
        deprecatedCommands?: string[];
    };
    /** S-387 manifest fields (S-392 renders them in generated `--help`). */
    readOnly?: boolean;
    consentClass?: string;
    asyncJob?: boolean;
    category?: string;
}
/**
 * S-392: the manifest's behavioural facts as help lines — read-only, the consent class the user is asked under, and
 * whether the call answers with a jobId. Empty when the manifest says none of these (older apps).
 */
export declare function manifestHelpLines(action: Pick<ActionInfo, 'readOnly' | 'consentClass' | 'asyncJob'>): string[];
/** Read the cached manifest. Returns `null` if missing or corrupt. */
export declare function loadCachedManifest(): ActionInfo[] | null;
/**
 * Read the cached manifest hash, when one is recorded. Returns `null` when
 * the cache predates the hash-tracking change (older format, no `manifestHash`
 * field) or when the cache file is missing/corrupt. The startup staleness
 * check uses this to compare against fresh response headers.
 */
export declare function loadCachedManifestHash(): string | null;
/** Persist a manifest fetched from the API server. */
export declare function saveManifest(actions: ActionInfo[], manifestHash?: string): void;
/**
 * One-shot stale-cache check. Compares the cached manifest hash to the
 * server's response header captured during the just-completed HTTP call.
 * Prints a single warning + suggests `sas refresh`. When
 * `SAS_AUTO_REFRESH=1`, performs the refresh inline before returning.
 *
 * Pure best-effort: any error path silently no-ops (we don't want a stale-
 * check failure to interfere with the user's actual command).
 *
 * Resolves C-3 in `sas-app/docs/chat-cli-architecture.md`.
 */
export declare function checkManifestStaleness(client: SASClient): Promise<void>;
interface Grouping {
    group: string;
    verb: string;
    /**
     * S-390: the words between the group and the verb of a three-or-more-word `cli.command` (`ui scene select` →
     * group `ui`, path `['scene']`, verb `select`), registered as nested subcommands.
     */
    path?: string[];
}
/**
 * Infer the (group, verb) pair for a tool name. Returns null when the tool
 * doesn't fit one of the known groupings — those tools stay reachable only
 * via `sas run <name>`. Explicit `cli.command` overrides take precedence.
 */
export declare function inferGrouping(action: ActionInfo): Grouping | null;
/**
 * Coerce a string CLI argument into the shape expected by the schema —
 * boolean, integer, number, or string. S-291: a union type (`['number', 'null']` …) tries each
 * member in its declared order (`null` → null, a numeric string → number, …); nothing matching
 * leaves the raw string (the app's registry coerces the same way and the handler refuses it).
 */
export declare function coerceValue(raw: string, schema?: {
    type?: string | string[];
    enum?: unknown[];
}): unknown;
/**
 * S-135: an array / object flag's value — JSON (`--points '[{"beat":0,"db":0}]'`),
 * or, for an array of scalars, a comma list (`--tracks kick,bass`). Returns an
 * error message instead of guessing when it can't parse.
 */
export declare function parseStructuredFlag(raw: string, schema: {
    type?: string;
    items?: {
        type?: string;
    };
}, flag: string): {
    ok: true;
    value: unknown;
} | {
    ok: false;
    message: string;
};
/**
 * Register generated commands from the cached manifest. Synchronous —
 * Commander needs all commands registered before `parseAsync`.
 *
 * Skips:
 *   - Groups that don't fit the inference rules (callable via `sas run`)
 *   - (group, verb) pairs already claimed by a hand-written command
 */
export declare function registerGeneratedCommands(program: Command, programOptsAccessor: () => Record<string, unknown>): void;
/**
 * Fetch + write the manifest from the running API server. Used by the
 * `sas refresh` command — see registerRefreshCommand below.
 */
export declare function refreshManifest(client: SASClient): Promise<{
    ok: boolean;
    count: number;
    error?: string;
}>;
/**
 * `sas refresh` command — populates the actions manifest cache so generated
 * subcommands work on the next invocation.
 */
export declare function registerRefreshCommand(program: Command): void;
export {};
//# sourceMappingURL=generated-commands.d.ts.map