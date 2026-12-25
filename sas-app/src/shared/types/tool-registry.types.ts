/**
 * Shared types for the in-process Tool Registry
 *
 * These types replace the MCP protocol types for tool dispatch.
 * Used by main process (ToolRegistry), IPC layer, and renderer (ToolLoader).
 */

import type { DomainEvent, DomainEventType } from './domain-events';
import type { Clarification, NextStep, PrereqId, Remediation, RemediationCategory } from './tool-result';

/** Result returned by every tool handler */
export interface OperationResult {
  success: boolean;
  action: string;
  message: string;
  targets?: Array<{
    index: number;
    name: string;
    guid?: string;
  }>;
  changes?: Record<string, unknown>;
  error?: string;
  /** Validated machine-readable failure evidence; only on success:false, never in changes. */
  errorDetails?: Record<string, unknown>;
  /**
   * @deprecated populate `remediation` instead. Kept for one release; the
   * `mkRemediation()` factory mirrors `remediation.reason + remediation.fix`
   * here automatically for back-compat. Removed next minor release.
   */
  suggestion?: string;
  /**
   * Structured remediation for failed calls. Populated only when
   * `success === false`. See {@link Remediation}.
   */
  remediation?: Remediation;
  /**
   * Multiple-choice question when the user's request is ambiguous (e.g.
   * "regenerate the transition" with 3 transitions). Populated when
   * `success === false` and `remediation.category === 'clarification_needed'`.
   * The PI-Agent renders this inline instead of as an error; the CLI prints
   * a numbered list. See {@link Clarification}.
   */
  clarification?: Clarification;
  /**
   * Suggested follow-up commands for successful calls. Populated only when
   * `success === true`. The ToolRegistry can fill this automatically from
   * a central registry keyed on action name; handlers may also set it
   * directly to override. See {@link NextStep}.
   */
  nextSteps?: NextStep[];
  /**
   * Typed domain events emitted by this tool call.
   *
   * The ToolRegistry relays these to IPC (renderer) and SSE (external agents)
   * so the UI can patch local state without reloading. See domain-events.ts
   * and Section 22 of docs-ai-planning/ai-orchestration-design.md.
   */
  events?: DomainEvent[];
  needsTrackType?: string;
  disambiguation_needed?: Record<string, unknown>;
  guid?: string;
  trackIndex?: number;
  trackName?: string;
  needsConnection?: string;
  needsInstallation?: string;
  needsConfiguration?: string;
  tracking?: Record<string, unknown>;
}

/** JSON Schema for tool input parameters */
export interface ToolInputSchema {
  type: 'object';
  properties?: Record<string, unknown>;
  required?: string[];
}

/**
 * JSON-Schema-shaped declaration of what a tool emits in `OperationResult.changes`.
 *
 * Mirrors {@link ToolInputSchema} but for outputs. When set, the plan validator
 * statically checks `${steps.X.outputs.Y}` references against the declared
 * `properties` keys — invalid references surface as `unknown_output_key`
 * errors at validate-time rather than runtime apply-time.
 *
 * Tools without an outputSchema keep today's lenient (runtime-only) behavior
 * — the validator gates the new check on schema presence.
 */
export interface ToolOutputSchema {
  type: 'object';
  properties?: Record<string, ToolOutputProperty>;
  required?: string[];
}

/**
 * One declared output key on a {@link ToolOutputSchema}.
 *
 * `source` is an optional pointer to the handler's `changes.<path>` so future
 * codegen / runtime contract checks can verify the handler actually emits the
 * declared shape without hand-maintained fixtures.
 */
export interface ToolOutputProperty {
  type?: 'string' | 'number' | 'boolean' | 'object' | 'array';
  description?: string;
  /** Optional pointer to handler's `changes.<path>` for codegen / runtime check. */
  source?: string;
}

/**
 * Scope of a tool for in-app consumers (notably the scene-chat plugin).
 *
 * - `'scene'`: the tool targets the currently active scene or is otherwise
 *   safe to expose to a scene-bound chat assistant.
 * - `'project'`: the tool operates across scenes / at the project level
 *   (e.g. `scene_delete`, `create_transition`, `list_projects`). Hidden
 *   from scene-scoped consumers to keep chat aligned with the user's
 *   current view.
 *
 * Tools without an explicit scope default to `'project'` — opt-in exposure
 * so newly-added tools don't silently leak into scene-chat.
 */
export type ToolScope = 'scene' | 'project';

/**
 * Optional UX metadata for CLI + MCP agent surfaces. Co-located with the
 * tool definition so each tool owns its own command shape, examples, and
 * remediation hints — a single source of truth that the runtime CLI
 * generator and the parity audit both read.
 */
export interface ToolUxMetadata {
  /**
   * CLI surface for this tool. When set, the runtime CLI generator
   * (`sas-cli/src/generated-commands.ts`) registers a Commander subcommand
   * matching `cli.command`. When unset, the tool is reachable only through
   * the generic `sas run <name>` fallback.
   */
  cli?: {
    /**
     * Verb-grouped command path, e.g. `"scene activate"`. The generator
     * splits on whitespace to nest under the right group. When unset the
     * generator may infer from the tool name's prefix (`scene_*`,
     * `dsl_track_*`, etc.) or fall back to `sas run <name>`.
     */
    command?: string;
    /** Top-level command aliases, e.g. `["sa"]` for `scene_activate`. */
    aliases?: string[];
    /**
     * S-135: former `group verb` paths of this command (a rename), kept as
     * HIDDEN generated aliases: they still run the tool, after a one-line
     * "now <command>" hint. Scripts and docs that use the old name don't break.
     */
    deprecatedCommands?: string[];
    /**
     * Two or three fully-formed `sas` invocations that exercise the
     * happy path. Surfaced by `sas describe <tool>` and `sas examples <tool>`.
     */
    examples: string[];
    /**
     * Per-property flag-name overrides. Default is kebab-case from the
     * inputSchema property (`sceneId` → `--scene-id`); overrides let a
     * tool ship `--name` instead of `--scene-name`, etc.
     */
    flagAliases?: Record<string, string>;
  };
  /**
   * Per-tool remediation overrides. The tool's handler still emits a
   * structured `remediation` from the central engine; this map is for
   * tool-specific texts that the central taxonomy can't capture (e.g.
   * "this tool also needs an instrument selected, see rack_set_instrument").
   */
  errorRemediation?: Partial<Record<RemediationCategory, string>>;
}

/** A tool definition registered with the ToolRegistry */
export interface ToolDefinition extends ToolUxMetadata {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  /**
   * Optional declaration of the keys this tool emits in
   * `OperationResult.changes`. When set, the plan validator can statically
   * check downstream `${steps.X.outputs.Y}` references against this schema.
   * Tools without an outputSchema fall back to runtime-only behavior.
   */
  outputSchema?: ToolOutputSchema;
  handler: (params: Record<string, unknown>) => Promise<OperationResult>;
  /**
   * Progressive disclosure (Section 23.4 of ai-orchestration-design.md).
   *
   * When `true`, the tool is NOT returned by default in `listTools()` or
   * `/api/v1/actions`. Callers that want every tool pass the explicit
   * option. The agent discovers deferred tools via the `tool_search`
   * tool, which searches the full registry by name + description.
   *
   * Use for low-traffic tools that don't belong in the "core" surface
   * shown to every agent by default.
   */
  deferLoading?: boolean;
  /**
   * The tool changes nothing that is heard. No list and no search offers it to an agent; it stays registered so that a
   * direct call still gets a clear answer (see `nothingHeard`).
   */
  notOffered?: true;
  /**
   * Scope tag used to gate tools exposed through the PluginHost
   * `listAppTools` bridge. See `ToolScope` docs.
   */
  scope?: ToolScope;
  /**
   * When `true` AND the scope is `'scene'`, `PluginHost.executeAppTool`
   * overrides the `sceneId` param with the currently-active scene on each
   * call. Lets the LLM call e.g. `play_scene` without choosing a scene.
   *
   * Not applied to scene-navigation tools (`scene_create`, `scene_activate`,
   * `scene_queue`) — those must accept a caller-supplied `sceneId`.
   */
  autoBindSceneId?: boolean;
  /**
   * Event contract: the domain event types this tool emits in
   * `OperationResult.events` on success. When declared, the ToolRegistry
   * warns (or throws under `SAS_STRICT_EVENT_CONTRACT=1`) if a successful
   * call returns no events — the renderer relies on these events for
   * reactivity, so a silent miss means stale UI.
   *
   * The static guard (`tool-event-contract.test.ts`) ratchets mutating
   * tools toward declaring this; new mutating tools MUST declare it.
   */
  emits?: readonly DomainEventType[];
  /**
   * The explicit "emits nothing" declaration (S-871): a mutating tool that changes no observable state (it answers
   * an acknowledgment) declares `emits: []` with this non-empty reason, as an inline string literal. The static
   * guard rejects `emits: []` without it, and `emitsNone` beside a non-empty `emits`.
   */
  emitsNone?: string;
  /**
   * When `true`, the operation cannot be undone via the history/checkpoint
   * system (deletes a project, overwrites a file on disk, exports to an
   * external target, records over something, …). The ToolRegistry gates
   * such calls behind the approval flow for agent-provenance executions
   * (Phase 3b approval gate). Reversible tools stay un-gated — default-to-
   * action with checkpoint/undo is the contract for those.
   */
  irreversible?: boolean;
  /**
   * S-133: with `irreversible`, narrows the approval gate to the calls that
   * are — a tool mixing a read (`get`) with irreversible actions gates only
   * the latter. Absent: every call of an irreversible tool is gated.
   */
  irreversibleWhen?: (params: Record<string, unknown>) => boolean;
  /**
   * The call opens an audio input (a function: only calls with such params do). `SAS_HEADLESS_CONSENT=deny:capture`
   * refuses it before anybody is asked. It can only forbid: nothing lets such a call through that is asked about.
   */
  opensInput?: true | ((params: Record<string, unknown>) => boolean);
  /**
   * When `true`, the tool performs NO local state mutation — pure
   * inspection (DB reads, engine `get*`/`list*` RPCs, outbound status
   * posts). Executing it MUST NOT fire the `mutations:tool-executed`
   * broadcast: that channel means "state changed, reload your view", and
   * a read-only execute on a poll timer otherwise triggers a full
   * renderer reload + plugin re-adoption + no-op engine writes + project
   * saves every tick (the 2026-08-14 `arranger_status` minute-cascade).
   *
   * Unset/false keeps today's broadcast behavior — mark tools read-only
   * only after verifying the handler writes nothing. Mutually exclusive
   * with `emits` (a read-only tool has no domain events to declare);
   * registration throws on the contradiction.
   */
  readOnly?: boolean;
  /**
   * S-389 follow-up (mgmt): `false` = the tool changes no project state the renderer shows (it records derived data,
   * e.g. measurements), so it does NOT fire the legacy `mutations:tool-executed` full reload + panel re-adopt. It is
   * still a mutation (not readOnly): logged as an intent and announced on SSE (`mutation`). Unset = reload as before.
   */
  uiReload?: false;
  /**
   * S-387 (manifest): the consent class a call of this tool falls under (chat-to-DAW M0 default: seven classes).
   * Declared here so the manifest carries it; S-392 moves the `requireConsent` sites onto it and the registry gate.
   */
  consentClass?: ConsentClass;
  /**
   * S-387 (manifest): the tool MAY answer with `{ changes: { jobId } }` (the `startAsyncJob` contract) — callers wait
   * with `wait_for_job`. Usually derived by the AST walker (`TOOL_ASYNC_JOBS` in `prerequisite-graph.generated.ts`);
   * set it by hand only for a tool that starts its job through a helper the walker cannot see.
   */
  asyncJob?: boolean;
  /**
   * S-591C (D-879, manifest): prerequisites the tool requires beyond the helper calls its own body makes. Usually
   * derived by the AST walker from the helper calls (`TOOL_PREREQUISITES`); declare them only for a tool whose legacy
   * body is gone while its core handler requires the same state. The walker unions them; it reads the literal only.
   */
  prerequisites?: readonly PrereqId[];
  /**
   * S-591C (D-879, manifest): list the tool in `TOOL_ASYNC_JOBS` although this definition's own body starts no job (its
   * core handler does, or the body that did is gone). Read by the AST walker only; unlike `asyncJob` it leaves the
   * definition's own flag (and the feature census's reading of it) as it was.
   */
  manifestAsyncJob?: true;
  /**
   * S-387 (manifest): the tool family it was registered with (`register-all-tools.ts`), e.g. `arrangementEdit`,
   * `scene`, `fx`. Discovery metadata only; never a gate.
   */
  category?: string;
}

/**
 * S-387: consent classes (D-185 provisional default, seven). `download` · `install` · `paid` (re-asks per purchase) ·
 * `destructive` (includes file writes outside the project) · `shell` · `screen` (drive / screenshot other windows) ·
 * `web` (read-only search / fetch).
 * S-392 (mgmt provisional ruling, nine): + `read_local` (reading the user's files outside the project, incl. library
 * imports) · `capture` (mic / input recording).
 */
export type ConsentClass =
  | 'download'
  | 'install'
  | 'paid'
  | 'destructive'
  | 'shell'
  | 'screen'
  | 'web'
  | 'read_local'
  | 'capture';
export const CONSENT_CLASSES: readonly ConsentClass[] = [
  'download',
  'install',
  'paid',
  'destructive',
  'shell',
  'screen',
  'web',
  'read_local',
  'capture',
];

/** Lightweight tool info returned by listTools() (no handler) */
export interface ToolInfo {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  /** Mirrors ToolDefinition.deferLoading for admin/debug visibility */
  deferLoading?: boolean;
  /** Mirrors ToolDefinition.scope so consumers can see what scope a tool has */
  scope?: ToolScope;
  /**
   * UX metadata (CLI command shape + examples). Surfaced so the runtime CLI
   * generator and `sas describe`/`sas examples` consumers can introspect
   * without a separate endpoint.
   */
  cli?: ToolUxMetadata['cli'];
  /**
   * Ordered prerequisite IDs that must be satisfied before this tool can
   * succeed (e.g. `['project_bound', 'scene_active', 'track_exists']`).
   * Drawn from the AST-extracted dependency graph
   * (`prerequisite-graph.generated.ts`). Surfaced so CLI consumers
   * (`sas help <action>`, `sas describe <action>`) can teach the agent the
   * full call chain *before* the agent invokes and fails — same data the
   * runtime engine attaches to error responses as `prerequisiteChain`.
   */
  prerequisites?: ReadonlyArray<string>;
  /**
   * Mirrors {@link ToolDefinition.outputSchema}. Surfaced so CLI consumers
   * (`sas help <action>`) can render an OUTPUTS section that names the keys
   * available downstream as `${steps.<this-step-id>.outputs.<key>}`. The
   * plan validator reads the schema from the live ToolDefinition, not from
   * this manifest copy — this field is purely for agent-facing help text.
   */
  outputs?: ToolOutputSchema;
  /** Mirrors {@link ToolDefinition.emits} for consumers and audits. */
  emits?: readonly DomainEventType[];
  /** Mirrors {@link ToolDefinition.irreversible} so surfaces can flag gated ops. */
  irreversible?: boolean;
  /** S-387: mirrors {@link ToolDefinition.readOnly} (a brain may run read-only calls in parallel). */
  readOnly?: boolean;
  /** S-387: mirrors {@link ToolDefinition.consentClass}. */
  consentClass?: ConsentClass;
  /** S-387: the tool may answer with a jobId (see {@link ToolDefinition.asyncJob}). */
  asyncJob?: boolean;
  /** S-387: mirrors {@link ToolDefinition.category}. */
  category?: string;
  /** S-487: why the tool does not run on the open core project (listed only with `includeUnavailable`). */
  unavailable?: string;
}

/** Options for ToolRegistry.listTools() */
export interface ListToolsOptions {
  /** If true, include tools flagged with deferLoading. Default false. */
  includeDeferred?: boolean;
  /**
   * When set, only tools whose `scope` matches are returned. Tools without
   * an explicit scope are treated as `'project'`. Omit to return every tool
   * regardless of scope (existing behavior).
   */
  scope?: ToolScope;
  /**
   * S-487 (L5 S4): on a core project, also list the tools that do not run there, each with `unavailable` set to
   * why (tool_search only; every other listing leaves them out).
   */
  includeUnavailable?: boolean;
}
