import type { ToolExecutionPolicy } from './tool-execution-policy';
import { captureCoreOperationGuard, composeCoreOperationGuards, coreOperationSessionKey, currentCoreOperationGuard, runInCoreOperationGuard } from './core-operation-guard';
import { CORE_PLANNING_READ_TOOLS, TOOL_CORE_CLASSIFICATION, isPreviewRecordingTool, retiredToolReason, storeRecordingToolRouted } from '../tools/tool-core-classification';
import { PREVIEW_SAMPLE_LIBRARY_TOOLS } from '../../shared/preview/preview-limitations';
import { recordingRefusalMessage, STORE_RECORDING_READS } from './store-recording-lab';
/**
 * In-Process Tool Registry
 *
 * Replaces the MCP child process + JSON-RPC protocol with a simple
 * Map<string, ToolDefinition> that runs tool handlers directly in
 * the Electron main process.
 *
 * Usage:
 *   const registry = ToolRegistry.getInstance();
 *   registry.register(myTool);          // register a tool
 *   const result = await registry.execute('tool_name', { arg: 1 });
 *   const tools  = registry.listTools(); // for LLM agent consumption
 */

import type {
  ToolDefinition,
  ToolInfo,
  OperationResult,
  ListToolsOptions,
} from '../../shared/types/tool-registry.types';
import type { DomainEvent, Provenance } from '../../shared/types/domain-events';
import { type Actor, SYSTEM_ACTOR, actorFromProvenance, legacyProvenance } from '../../shared/types/actor';
import { IntentLog, type IntentHandle } from './intent-log';
import { beginIntentUndo, declaredFieldKeys, finishIntentUndo } from './intent-undo';
import { executeContextStorage } from './execute-context';
import { inCallerOrder } from './caller-order';
import { DomainEventBus } from './domain-event-bus';
import { IdempotencyCache } from './idempotency-cache';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { suggestNextStepsFor, mkRemediation } from './next-steps-engine';
import { APPROVAL_REQUIRED_HOW, requireToolApproval } from './approval-gate';
import { TOOL_PREREQUISITES, TOOL_ASYNC_JOBS } from './prerequisite-graph.generated';
import { validateCanonicalParams } from './taxonomy-validators';
import { normalizeInputAliases } from './input-alias-normalizer';
import { coerceInputParams } from './input-type-coercion';
import { gateProjectWrite, isProjectTransitionInProgress, shouldGateToolDuringTransition } from './project-transition-guard';
import { captureDenied, ConsentLedger, type ConsentScope, runWithConsentScope } from './consent-ledger';
// S-487 (L5 S4, doc 12 §4): the core-project gate. None of these touch the engine or the DB (core-write-context pulls in
// the S3 document runtime, which is engine- and DB-free); the legacy path pays one or two state reads per call, and the
// core handlers are imported lazily, only while a core project is open.
import { coreAppDataSendWaiting } from './core-app-data';
import { currentBindingRevision, getCurrentCoreProject, isCoreProjectOpen } from './core-project-state';
import {
  CORE_ONLY_TOOLS,
  CORE_ROUTED_DOC_FREE,
  CORE_ROUTED_READS,
  classifyToolForCore,
  coreClassReason,
  type CoreToolClass,
} from '../tools/tool-core-classification';
import { coreWriteContextFor, currentCoreWrite, runInCoreWrite, type CoreWriteContext } from './core-write-context';
import { nameCoreGroup } from './core-step-labels';
import { runCoreRouted } from './core-routed-call';
import { readOnlyCoreResult, recordingPreviewRefusal, unsupportedInCoreResult } from '../tools/lib/core-tool-result';
import { corePackageWriteRefusal } from './core-package-guard';

/** The open project's kind, and which core project: `legacy`, or `core:<path>` (red team B1). */
function coreProjectKey(): string {
  return getCurrentCoreProject()?.id ?? 'legacy';
}


/**
 * Optional execution context for `ToolRegistry.execute()`. Carries provenance
 * for the UIOrchestrator and any future cross-cutting metadata.
 */
export type { ToolExecutionPolicy } from './tool-execution-policy';
export interface ExecuteOptions {
  /** Private caller receipt, never cached or serialized with the result. */
  onPolicy?: (policy: ToolExecutionPolicy) => void;
  /**
   * Where the call came from. The renderer's UIOrchestrator uses this to
   * gate auto-navigation. Stamped onto every `DomainEvent` this call emits.
   *
   * When unset, the registry uses the AsyncLocalStorage-threaded provenance
   * from the enclosing `execute()` call (if any) so nested tool invocations
   * — e.g. `compose_scene` calling `add_instrument` internally — inherit
   * the originating provenance instead of falling back to `'system'`.
   * Defaults to `'system'` only when there is no enclosing call.
   */
  provenance?: Provenance;
  /**
   * S-387: WHO is calling, structured. When set without `provenance`, the legacy provenance is
   * `legacyProvenance(actor)`. When only `provenance` is set (callers that predate S-387), the actor is
   * `actorFromProvenance(provenance)`. Unset → inherited from the enclosing call, else the system actor.
   */
  actor?: Actor;
  /** S-387: told the intent id when this call opens an intent (top-level, non-readOnly). The HTTP door echoes it. */
  onIntent?: (intentId: string) => void;
  /**
   * S-487 (L5 S4): on a core project, a UI gesture's token (a fader drag): every call carrying the same token joins
   * one undo step (D26, within 1.5 s of its last entry). Unset: an agent run is `plan:<runId>`, else one call is one
   * step. Ignored on legacy projects.
   */
  coreGroup?: string;
  /** What the musician asked for and when, on a call that belongs to an agent's turn. */
  coreAsked?: CoreWriteContext['asked'];
}

// S-390: the execute context (and its AsyncLocalStorage) moved to ./execute-context so the event bus can read it
// without importing the registry; re-exported here so existing imports keep working.
export { getCurrentExecuteContext } from './execute-context';

/**
 * Thrown (only under `SAS_STRICT_EVENT_CONTRACT=1` — jest + Errantry boots)
 * when a tool that declares `emits` succeeds without returning any events.
 * In production the same condition logs a warning instead: a missing event
 * means stale UI, not a broken mutation, so we never fail the user's call.
 */
export class EventContractViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EventContractViolationError';
  }
}

export class ToolRegistry {
  private static instance: ToolRegistry | null = null;
  private tools: Map<string, ToolDefinition> = new Map();
  private eventBus: DomainEventBus;
  private idempotencyCache: IdempotencyCache;

  private constructor() {
    // singleton
    this.eventBus = DomainEventBus.getInstance();
    this.idempotencyCache = new IdempotencyCache();
  }

  static getInstance(): ToolRegistry {
    if (!ToolRegistry.instance) {
      ToolRegistry.instance = new ToolRegistry();
    }
    return ToolRegistry.instance;
  }

  /** Register a single tool */
  register(tool: ToolDefinition): void {
    if (this.tools.has(tool.name)) {
      console.warn(`[ToolRegistry] Overwriting existing tool: ${tool.name}`);
    }
    if (tool.readOnly === true && tool.emits !== undefined && tool.emits.length > 0) {
      throw new Error(
        `[ToolRegistry] Tool "${tool.name}" declares readOnly: true AND emits domain events — ` +
          `a read-only tool cannot mutate state. Remove one of the two declarations.`
      );
    }
    this.tools.set(tool.name, tool);
  }

  /**
   * Whether a registered tool is declared read-only (`readOnly: true`).
   *
   * Callers that broadcast `mutations:tool-executed` after an execute
   * consult this to skip the broadcast for pure inspections — see
   * `ToolDefinition.readOnly`. Unknown tool names return `false` so the
   * conservative default (broadcast) applies.
   */
  isReadOnly(name: string): boolean {
    return this.tools.get(name)?.readOnly === true;
  }

  /**
   * S-389 follow-up: whether a successful call of this tool should fire the renderer's legacy
   * `mutations:tool-executed` reload — not for read-only tools, nor for tools declaring `uiReload: false` (derived
   * data the UI doesn't show). Unknown tool names keep the conservative default (reload).
   */
  reloadsUi(name: string): boolean {
    const tool = this.tools.get(name);
    return tool?.readOnly !== true && tool?.uiReload !== false;
  }

  /**
   * Register an array of tools at once.
   *
   * `defaults` are shallow-merged into each tool before registration — any
   * property the tool explicitly sets wins. Lets a caller tag a whole
   * category with e.g. `{ scope: 'scene' }` without touching every file.
   */
  registerAll(tools: ToolDefinition[], defaults?: Partial<ToolDefinition>): void {
    for (const tool of tools) {
      const merged = defaults ? { ...defaults, ...tool } : tool;
      this.register(merged);
    }
  }

  /** Execute a tool by name */
  async execute(
    name: string,
    params: Record<string, unknown>,
    options?: ExecuteOptions
  ): Promise<OperationResult> {
    // A call inside another belongs to it: Undo in there would wait for itself. A read changes nothing to wait for.
    if (executeContextStorage.getStore() !== undefined || this.tools.get(name)?.readOnly === true) return this.executeNow(name, params, options);
    const caller = options?.actor ?? (options?.provenance !== undefined ? actorFromProvenance(options.provenance) : SYSTEM_ACTOR);
    return inCallerOrder(caller, name, () => this.executeNow(name, params, options), (earlier) => {
      const reason = `'${earlier}', sent before it, is still running.`;
      return {
        success: false,
        action: name,
        message: `'${name}' did nothing: ${reason}`,
        error: 'EARLIER_COMMAND_RUNNING',
        remediation: mkRemediation('concurrent_mutation_rejected', { reason, fix: `Wait for '${earlier}' to answer, then send this again.`, retryable: true }),
      };
    });
  }

  private async executeNow(name: string, params: Record<string, unknown>, options?: ExecuteOptions): Promise<OperationResult> {
    const tool = this.tools.get(name);
    const core = getCurrentCoreProject();
    const admitted = core !== null && CORE_PLANNING_READ_TOOLS.has(name);
    const guard = admitted ? composeCoreOperationGuards(currentCoreOperationGuard(), captureCoreOperationGuard('The original read-only tool project was closed or reopened.')) : undefined;
    const policy: ToolExecutionPolicy = Object.freeze({ readOnly: admitted || tool?.readOnly === true, reloadsUi: !admitted && tool?.readOnly !== true && tool?.uiReload !== false, assertCurrent: guard ?? (() => undefined) });
    options?.onPolicy?.(policy);
    const namespace = admitted ? `core-read:${coreOperationSessionKey(core)}` : undefined;
    if (!guard) return this.executeAdmitted(name, params, options, policy);
    try {
      guard();
      const result = await runInCoreOperationGuard(guard, () => this.executeAdmitted(name, params, options, policy, namespace));
      guard(); // every caller checks its own guard, including cache hits and in-flight joins
      return result;
    } catch (err) {
      return { success: false, action: name, error: 'CORE_READ_CANCELLED', message: err instanceof Error ? err.message : String(err) };
    }
  }

  private async executeAdmitted(name: string, params: Record<string, unknown>, options: ExecuteOptions | undefined, policy: ToolExecutionPolicy, cacheNamespace?: string): Promise<OperationResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      const retired = retiredToolReason(name);
      if (retired) return { success: false, action: name, message: `${name} is retired: ${retired}.`, error: 'TOOL_RETIRED' };
      return {
        success: false,
        action: name,
        message: `Unknown tool: ${name}`,
        error: `Tool "${name}" is not registered`,
      };
    }

    // Extract the optional idempotency key without mutating the caller's
    // params object. Everything else is passed through to the handler
    // unchanged — the handler never sees the key. S-135: the CLI's
    // `--idempotency-key K` arrives kebab-cased (auto-routing / -p), and the
    // alias pass below only knows schema properties, so the key was ignored
    // and reached the handler as an unknown param; every spelling counts.
    const rawKey = [params.idempotencyKey, params['idempotency-key'], params.idempotency_key].find(
      (v: unknown): v is string => typeof v === 'string' && v !== ''
    );
    const idempotencyKey = rawKey ?? '';
    let handlerParams: Record<string, unknown> = { ...params };
    delete handlerParams.idempotencyKey;
    delete handlerParams['idempotency-key'];
    delete handlerParams.idempotency_key;

    // Input-alias normalization. Tools declare `aliases: ['<other-name>',...]`
    // on canonical input properties; we rename matched alias keys to their
    // canonical form here so handlers always see one shape — fixes the
    // `trackId` vs `trackGuid` vs `track` agent confusion at the boundary
    // instead of in every handler.
    handlerParams = normalizeInputAliases(tool.inputSchema, handlerParams);

    // Type coercion. The CLI (argv) and form-encoded HTTP callers pass
    // string-shaped values for everything; coerce them to the type their
    // schema declares so handlers always receive typed values. The CLI
    // does its own pre-coercion for back-compat, but the registry-side
    // pass is the contract — anyone who skips the CLI (chat-plugin
    // subprocess, scripted HTTP, MCP) still sees correctly-typed params.
    handlerParams = coerceInputParams(tool.inputSchema, handlerParams);

    // Canonical-taxonomy gate. Reject non-canonical tokens (e.g. role='synth',
    // role='pad') with a closest-match suggestion before the handler runs.
    // Centralised so handlers no longer need their own ad-hoc allow-list
    // and the API boundary stays consistent across HTTP / IPC / MCP.
    const taxonomyError = validateCanonicalParams(tool.inputSchema, handlerParams, name);
    if (taxonomyError) {
      this.logRefusal(name, tool, handlerParams, options, policy, taxonomyError.error ?? taxonomyError.message); // S-391
      return taxonomyError;
    }

    // S-487 (red team B1): the project kind (and the core project) this call STARTED on; re-read after the S-242 wait.
    // Retirement and deletion can wait on a project transition, a confirmation
    // or engine acquisition. An approval belongs to the original opening only.
    const takeMutation = name === 'recording_audio_delete' || name === 'recording_session_retire';
    const revision = takeMutation && isCoreProjectOpen() ? currentBindingRevision() : undefined;
    const takeGuard = revision === undefined ? undefined : composeCoreOperationGuards(
      currentCoreOperationGuard(),
      captureCoreOperationGuard('The recording project was closed or reopened.'),
      () => {
        if (currentBindingRevision() !== revision) throw new Error('The recording project changed.');
      },
    );
    const kindAtStart = coreProjectKey();

    // S-242 (10-04): a top-level WRITE waits out an in-flight project open / create / bind (bounded), so it runs
    // against the project the transition leaves bound — read BELOW, after the wait. Nested calls ride their parent's
    // pass (a composite never splits across projects); read-only tools never wait.
    if (
      isProjectTransitionInProgress() && // idle (the normal case): no extra tick — concurrent callers keep their order
      executeContextStorage.getStore() === undefined &&
      shouldGateToolDuringTransition(name, policy.readOnly)
    ) {
      const stillLoading = await gateProjectWrite(`tool ${name}`);
      if (stillLoading) {
        this.logRefusal(name, tool, handlerParams, options, policy, `${stillLoading.code}: ${stillLoading.error}`); // S-391
        return {
          success: false,
          action: name,
          message: `'${name}' refused: ${stillLoading.error}`,
          error: stillLoading.code,
          remediation: mkRemediation('concurrent_mutation_rejected', {
            reason: stillLoading.error,
            fix: 'Wait for the project to finish loading, then retry.',
            retryable: true,
          }),
        };
      }
    }

    // S-487 (L5 S4, doc 12 §4 Execution): on a core project an `unsupported` tool is refused HERE, before any handler
    // (so a tool that would touch the music DB cannot run), and a write on a read-only document is refused up front.
    // With no core project open only the core-only tools are affected (refused: they read core documents only).
    // Red team B1: decided AFTER the S-242 wait. A call that waited out a switch to or from a core project (or between
    // two of them) is refused: its handler was chosen for the project it started on.
    if (coreProjectKey() !== kindAtStart) {
      const reason = 'The project changed while this call waited for it to open; nothing was run.';
      this.logRefusal(name, tool, handlerParams, options, policy, `PROJECT_CHANGED_WHILE_WAITING`);
      return {
        success: false,
        action: name,
        message: `'${name}' refused: ${reason}`,
        error: 'PROJECT_CHANGED_WHILE_WAITING',
        // Re-read N5: a category that does not read "retry".
        remediation: mkRemediation('no_project_bound', {
          reason,
          fix: 'Re-read the project that is open now (sas_inspect_project); re-run against it only if still intended.',
          retryable: false,
        }),
      };
    }
    const coreOpen = isCoreProjectOpen();
    let coreClass: CoreToolClass | null = null;
    // S-871 P12 (D-714, D-499): the preview records nothing. Its recording tools refuse with one typed answer whether
    // or not a project is open (with none open, input_set_gain's probe would otherwise capture the microphone).
    // S-866 A1+A2: the store-recording lab switch serves the recording-store tools on a core project.
    if (isPreviewRecordingTool(name) && !(coreOpen && storeRecordingToolRouted(name))) {
      const refused = recordingPreviewRefusal(name);
      this.logRefusal(name, tool, handlerParams, options, policy, 'unsupported_in_core_project: recording (preview)');
      return refused;
    }
    // S-903 AMEND 2: the sample-library writers refuse with no project open too (the welcome screen), with the same
    // answer as on a core project; their legacy bodies would write the retired database.
    if (!coreOpen && PREVIEW_SAMPLE_LIBRARY_TOOLS.has(name)) {
      const { CORE_SAMPLE_TOOL_HANDLERS } = await import('../tools/core/core-sample-handlers');
      const refused = await CORE_SAMPLE_TOOL_HANDLERS[name]({});
      this.logRefusal(name, tool, handlerParams, options, policy, 'library_import_not_on_new_engine: sample library (preview)');
      return refused;
    }
    if (!coreOpen && CORE_ONLY_TOOLS.has(name)) {
      const refused = unsupportedInCoreResult(name, 'it reads projects made with the new engine only');
      refused.message = `'${name}' is available on projects made with the new engine only`;
      this.logRefusal(name, tool, handlerParams, options, policy, refused.message);
      return refused;
    }
    if (coreOpen) {
      coreClass = classifyToolForCore(name);
      if (coreClass.core === 'unsupported') {
        const refused = unsupportedInCoreResult(name, coreClassReason(coreClass));
        this.logRefusal(name, tool, handlerParams, options, policy, `unsupported_in_core_project: ${coreClass.family}`);
        return refused;
      }
      const outside = corePackageWriteRefusal(name, handlerParams);
      if (outside) {
        this.logRefusal(name, tool, handlerParams, options, policy, 'write_inside_core_package');
        return outside;
      }
      const state = getCurrentCoreProject();
      const writes = coreClass.route === 'core' && !CORE_ROUTED_READS.has(name) && !STORE_RECORDING_READS.has(name) && !CORE_ROUTED_DOC_FREE.has(name);
      if (state?.readOnly === true && writes) {
        const refused = readOnlyCoreResult(name, state.readOnlyWhy ?? state.mode);
        this.logRefusal(name, tool, handlerParams, options, policy, `read_only_project: ${state.readOnlyWhy ?? state.mode}`);
        return refused;
      }
    }

    const projectId = this.currentProjectId();
    // Resolve provenance with this precedence:
    //   1. Explicit `options.provenance` from the caller.
    //   2. AsyncLocalStorage context from an enclosing `execute()` call.
    //   3. Default to 'system'.
    // (2) is what lets nested handlers (e.g. compose_scene → add_instrument)
    // inherit the user/agent/cli provenance of the top-level call instead
    // of degrading to 'system' downstream.
    const inheritedContext = executeContextStorage.getStore();
    // S-387: the Actor follows the same precedence; whichever of actor/provenance the caller gave, the other is
    // derived from it, so `legacyProvenance(actor) === provenance` unless a caller sets both on purpose.
    const actor: Actor =
      options?.actor ??
      (options?.provenance !== undefined ? actorFromProvenance(options.provenance) : undefined) ??
      inheritedContext?.actor ??
      SYSTEM_ACTOR;
    const provenance: Provenance =
      options?.provenance ??
      (options?.actor !== undefined ? legacyProvenance(options.actor) : undefined) ??
      inheritedContext?.provenance ??
      'system';
    // S-387 intent log: one intent per TOP-LEVEL non-readOnly call; nested calls share their parent's intent id.
    const logsIntent = inheritedContext === undefined && !policy.readOnly;
    const intentId = inheritedContext?.intentId ?? IntentLog.newIntentId();

    const noInput = tool.opensInput === true || tool.opensInput?.(handlerParams) ? captureDenied() : null;
    if (noInput !== null) {
      ConsentLedger.getInstance().recordDecision({
        consentClass: 'capture', granted: false, resolution: 'headless-env-deny', tool: name, requester: actor,
        decider: SYSTEM_ACTOR, projectId: projectId ?? null, forIntentId: intentId,
      });
      if (logsIntent) {
        IntentLog.getInstance().begin({ intentId, projectId: projectId ?? null, actor, tool: name, params: handlerParams, status: 'refused', error: 'consent_denied' });
      }
      return {
        success: false, action: name, message: noInput, error: 'consent_denied',
        remediation: mkRemediation('consent_denied', { reason: noInput, fix: 'Do not retry; start Studio without this setting to record.', retryable: false }),
      };
    }

    // Approval gate (Phase 3b): tools tagged `irreversible: true` require
    // explicit user approval before the handler runs. TOP-LEVEL calls only
    // — `inheritedContext` set means we're nested inside a composite that
    // was already approved as a unit; re-prompting per sub-tool would turn
    // one user decision into N dialogs.
    // S-133: `irreversibleWhen` narrows the gate to the calls that are (a mixed read/write tool's reads run free).
    const gated = tool.irreversible === true && (tool.irreversibleWhen ? tool.irreversibleWhen(handlerParams) : true);
    if (gated && inheritedContext === undefined) {
      const approval = await requireToolApproval(
        { toolName: name, params: handlerParams },
        provenance,
      );
      if (!approval.approved && approval.required === true) {
        // S-645 (D-499): nobody could be asked (headless, or the window went away mid-prompt). Answered at once,
        // typed, never a wait; the handler never runs.
        const reason = approval.reason ?? 'No app window is attached to ask the user';
        this.logRefusal(name, tool, handlerParams, options, policy, `APPROVAL_REQUIRED: ${reason}`);
        return {
          success: false,
          action: name,
          message: `'${name}' cannot be undone and needs approval, but no one could be asked (${reason}). Nothing was run.`,
          error: 'APPROVAL_REQUIRED',
          changes: { tool: name, how: APPROVAL_REQUIRED_HOW },
          remediation: mkRemediation('approval_required', { reason, retryable: false }),
        };
      }
      if (!approval.approved) {
        if (logsIntent) {
          IntentLog.getInstance().begin({
            intentId,
            projectId: projectId ?? null,
            actor,
            tool: name,
            params: handlerParams,
            status: 'refused',
            error: approval.reason ?? 'User declined approval',
            fieldKeys: declaredFieldKeys(name), // S-391
          });
        }
        return {
          success: false,
          action: name,
          message: `Operation '${name}' requires approval and was declined`,
          error: approval.reason ?? 'User declined approval',
          remediation: mkRemediation('approval_denied', { retryable: false }),
        };
      }
    }

    // S-392: consent classes at the gate (every call, nested included — each consent-classed call asked before).
    // deny (only SAS_HEADLESS_CONSENT says it in M0) → refused here, the handler never runs; allow / ask travel to the
    // handler's requireConsent() on the consent scope below (ask = today's modal, unchanged).
    const consentScope: ConsentScope = { tool: name, actor, intentId, projectId: projectId ?? null };
    if (tool.consentClass !== undefined) {
      const consentClass = tool.consentClass;
      const gate = ConsentLedger.getInstance().decide({ consentClass, actor });
      if (gate.decision === 'deny') {
        ConsentLedger.getInstance().recordDecision({
          consentClass, granted: false, resolution: 'headless-env-deny', tool: name, requester: actor,
          decider: SYSTEM_ACTOR, projectId: projectId ?? null, forIntentId: intentId,
        });
        if (logsIntent) {
          IntentLog.getInstance().begin({
            intentId, projectId: projectId ?? null, actor, tool: name, params: handlerParams, status: 'refused', error: 'consent_denied',
          });
        }
        return {
          success: false,
          action: name,
          message: `'${name}' refused: consent class '${consentClass}' is denied for this session (SAS_HEADLESS_CONSENT)`,
          error: 'consent_denied',
          remediation: mkRemediation('consent_denied', {
            reason: `The '${consentClass}' consent class is denied by this app's launch policy (SAS_HEADLESS_CONSENT).`,
            fix: 'Do not retry; report that this capability is turned off for this session.',
            retryable: false,
          }),
        };
      }
      consentScope.consentClass = consentClass;
      consentScope.gate = gate;
    }

    // S-487: on a core project a `route: 'core'` tool runs its core handler (reads: the document; writes: intents).
    const runHandler = async (): Promise<OperationResult> => {
      if (coreClass?.core === 'native' && coreClass.route === 'core') {
        policy.assertCurrent();
        const { CORE_TOOL_HANDLERS } = await import('../tools/core/core-tool-handlers');
        policy.assertCurrent();
        let coreHandler = CORE_TOOL_HANDLERS[name];
        if (!coreHandler && storeRecordingToolRouted(name)) {
          const [{ CORE_STORE_RECORDING_TOOL_HANDLERS, setRecordingProjectSource }, { activeCoreDocument }] = await Promise.all([
            import('../tools/core/core-recording-store-handlers'),
            import('./core-document-runtime'),
          ]);
          setRecordingProjectSource(() => activeCoreDocument()?.doc.project ?? null);
          coreHandler = CORE_STORE_RECORDING_TOOL_HANDLERS[name];
        }
        if (!coreHandler) return unsupportedInCoreResult(name, 'its core handler is missing');
        const invoke = () => runCoreRouted(name, () => coreHandler(handlerParams, {
          has: toolName => this.has(toolName),
          getOutputProperties: toolName => this.get(toolName)?.outputSchema?.properties,
          handlerNames: new Set(Object.keys(CORE_TOOL_HANDLERS)),
        }));
        if (!takeGuard) return invoke();
        try {
          takeGuard();
        } catch {
          return { success: false, action: name, error: 'RECORDING_PROJECT_CHANGED', message: 'The recording project changed. Nothing was sent.' };
        }
        // Keep the check alive through the final engine send. Once dispatched,
        // never reinterpret a real acknowledgement as a safe-to-retry failure.
        return runInCoreOperationGuard(takeGuard, invoke);
      }
      return tool.handler(handlerParams);
    };

    const executeHandler = async (): Promise<OperationResult> => {
      try {
        const result = await runHandler();
        if (coreOpen && inheritedContext === undefined && !policy.readOnly) await coreAppDataSendWaiting();
        policy.assertCurrent();
        // Relay typed domain events to the in-process bus. Api-server and the
        // main process IPC bridge subscribe here to fan out to SSE / renderer.
        // Kept outside the try/catch in the handler so a listener throw never
        // corrupts the tool's return value — DomainEventBus already swallows
        // listener errors internally.
        //
        // Note: when the idempotency cache returns a cached hit, this code
        // path does NOT run, so events from the cached call are NOT
        // re-emitted on retry. That's the correct behavior — the UI and
        // external agents have already seen them.
        if (result.events && result.events.length > 0) {
          // Stamp provenance onto every event before relay. Handlers don't
          // know who called them; the registry stamps it from execute() context.
          const stamped = result.events.map((e: DomainEvent): DomainEvent => ({
            ...e,
            provenance: e.provenance ?? provenance,
            // A handler that set its own provenance (the explicit one wins, above) gets the matching actor.
            actor: e.actor ?? (e.provenance !== undefined && e.provenance !== provenance ? actorFromProvenance(e.provenance) : actor),
            intentId: e.intentId ?? intentId,
          }));
          this.eventBus.emitAll(stamped);
          // Mutate the result in-place so callers see the stamped events too.
          result.events = stamped;
        }
        // Auto-fill nextSteps from the central engine when the handler
        // didn't set them. Handlers that need bespoke suggestions (with
        // tool-specific facts not in `result.changes`) populate `nextSteps`
        // themselves and this is a no-op.
        if (result.success && !result.nextSteps) {
          const facts =
            result.changes && typeof result.changes === 'object'
              ? (result.changes as Record<string, unknown>)
              : {};
          const ns = suggestNextStepsFor(name, facts, handlerParams);
          if (ns) result.nextSteps = ns;
        }
        return result;
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[ToolRegistry] Tool "${name}" threw:`, message);
        // A handler that trips over a value it was not given: the caller learns which one, not where the code stopped.
        const missing = (tool.inputSchema?.required ?? []).filter((key: string) => handlerParams?.[key] === undefined || handlerParams[key] === null);
        if (missing.length > 0) {
          return { success: false, action: name, message: `${name} needs ${missing.map((key: string) => `\`${key}\``).join(' and ')}.`, error: 'missing_required_input' };
        }
        return {
          success: false,
          action: name,
          message: `Tool execution failed: ${name}`,
          error: message,
        };
      }
    };

    // Event-contract enforcement. A tool that declares `emits` promises the
    // renderer granular events on success; returning none means the UI goes
    // stale. Runs AFTER executeHandler's own try/catch so a strict-mode
    // throw escapes to the caller (tests) instead of being converted into a
    // failed OperationResult.
    const checkedExecuteHandler = async (): Promise<OperationResult> => {
      const answer = await executeHandler();
      // The handler only knows that it was not allowed. Nobody said no: there was no window to ask in.
      const result = !answer.success && answer.error === 'consent_denied' && consentScope.nobodyAsked
        ? { ...answer, message: `'${name}' needs approval, but no one could be asked (Studio has no window open). Nothing was run.`,
          remediation: mkRemediation('approval_required', { reason: 'Studio has no window open to ask in.', retryable: false }) }
        : answer;
      // Async-job tools (startAsyncJob contract) return `{ changes: { jobId } }`
      // immediately; their declared events are emitted onto the bus at job
      // completion, not on this response — exempt them from the check.
      const isAsyncJobResponse =
        result.changes !== undefined &&
        typeof (result.changes as Record<string, unknown>).jobId === 'string';
      if (
        result.success &&
        !isAsyncJobResponse &&
        tool.emits &&
        tool.emits.length > 0 &&
        (!result.events || result.events.length === 0)
      ) {
        const msg =
          `[ToolRegistry] Event-contract violation: tool "${name}" declares ` +
          `emits [${tool.emits.join(', ')}] but returned no events on success.`;
        if (process.env.SAS_STRICT_EVENT_CONTRACT === '1') {
          throw new EventContractViolationError(msg);
        }
        console.warn(msg);
      }
      return result;
    };

    // Thread provenance through AsyncLocalStorage so nested execute() calls
    // — e.g. compose_scene calling add_instrument inside its handler —
    // inherit the originating context instead of degrading to 'system'.
    // S-487: a top-level call on a core project opens the core write context (C-9 actor, D26 group, the seqs its
    // intents get); nested calls inherit it with the execute context.
    const outer = coreOpen && inheritedContext !== undefined ? currentCoreWrite() : undefined;
    if (outer) outer.partOfMore = true;
    const coreWrite: CoreWriteContext | undefined = coreOpen ? outer ?? coreWriteContextFor(actor, intentId, options?.coreGroup, options?.coreAsked) : undefined;
    const runWithContext = <R>(fn: () => Promise<R>): Promise<R> =>
      executeContextStorage.run({ provenance, actor, intentId }, () =>
        coreWrite !== undefined
          ? runInCoreWrite(coreWrite, () => runWithConsentScope(consentScope, fn)).finally(() => {
              // Last, because the writes of the call have names of their own and the newest name counts.
              if (coreWrite.group !== undefined && coreWrite.asked?.request !== undefined) nameCoreGroup(coreWrite.group, coreWrite.asked.request);
            })
          : runWithConsentScope(consentScope, fn)
      );

    // S-387: the intent is appended once every gate has passed, right before the handler; its outcome is recorded
    // when the call returns (or throws, in strict event-contract mode). An idempotent replay is not a new intent.
    const loggedHandler = async (): Promise<OperationResult> => {
      if (!logsIntent) return checkedExecuteHandler();
      options?.onIntent?.(intentId);
      const handle: IntentHandle = IntentLog.getInstance().begin({
        intentId,
        projectId: projectId ?? null,
        actor,
        tool: name,
        params: handlerParams,
        status: 'pending',
        fieldKeys: declaredFieldKeys(name), // S-391
      });
      // S-391: a declared command's before-state is read here, after every gate and before the handler.
      // S-487 (doc 12 §2.4): off on core projects (the core's inverse is exact); the core seqs are recorded instead.
      const begun = coreOpen ? undefined : beginIntentUndo({ tool: name, params: handlerParams, projectId: projectId ?? null, intentId });
      const undo = begun instanceof Promise ? await begun : begun;
      const recordCoreSeqs = (): void => {
        if (coreWrite !== undefined && coreWrite.seqs.length > 0) {
          // The ref stays beside the seqs (re-read NB1: the row's project_id is NULL on a core project).
          const ref = typeof projectId === 'string' && projectId.startsWith('core:') ? { ref: projectId } : {};
          IntentLog.getInstance().recordUndo(handle, { inverse: { core: { ...ref, seqs: [...coreWrite.seqs] } } });
        }
      };
      try {
        const result = await checkedExecuteHandler();
        const jobIdRaw: unknown =
          result.changes !== undefined && typeof result.changes === 'object' && result.changes !== null
            ? (result.changes as Record<string, unknown>).jobId
            : undefined;
        const jobId = typeof jobIdRaw === 'string' ? jobIdRaw : undefined;
        IntentLog.getInstance().end(handle, {
          status: result.success ? 'applied' : 'failed',
          error: result.success ? undefined : result.error ?? result.message,
          eventTypes: (result.events ?? []).map((e: DomainEvent) => e.type),
          jobId,
        });
        finishIntentUndo(undo, handle, result); // S-391: field keys + inverse / scoped checkpoint
        recordCoreSeqs();
        return result;
      } catch (err: unknown) {
        IntentLog.getInstance().end(handle, {
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
          eventTypes: [],
        });
        finishIntentUndo(undo, handle, null); // S-391
        recordCoreSeqs();
        throw err;
      }
    };

    // No key → passthrough. Every call executes. Matches Section 8 spec.
    if (idempotencyKey === '') {
      return await runWithContext(loggedHandler);
    }

    return await runWithContext(() =>
      this.idempotencyCache.getOrExecute({
        key: idempotencyKey,
        action: name,
        params: handlerParams,
        projectId,
        // Reopening the same package must not replay a deletion receipt.
        namespace: revision === undefined ? cacheNamespace : 'take:' + revision,
        executor: loggedHandler,
      })
    );
  }

  /**
   * S-391 (mgmt ruling on S-387 item 3): a gate's refusal of a top-level write is logged as a 'refused' intent with
   * its reason, so the log answers "what was attempted". Same scope as the S-387 log: top-level, non-readOnly. The
   * actor follows execute()'s precedence for a top-level call. Never throws (IntentLog.begin never does).
   */
  private logRefusal(
    name: string,
    tool: ToolDefinition,
    params: Record<string, unknown>,
    options: ExecuteOptions | undefined,
    policy: ToolExecutionPolicy,
    reason: string
  ): void {
    if (executeContextStorage.getStore() !== undefined || policy.readOnly) return;
    const actor: Actor =
      options?.actor ?? (options?.provenance !== undefined ? actorFromProvenance(options.provenance) : undefined) ?? SYSTEM_ACTOR;
    IntentLog.getInstance().begin({
      projectId: this.currentProjectId() ?? null,
      actor,
      tool: name,
      params,
      status: 'refused',
      error: reason,
      fieldKeys: declaredFieldKeys(name),
    });
  }

  /**
   * Test seam — returns undefined if the binding service isn't available
   * in the test environment. Production code always has a bound (or
   * unbound) project service available.
   */
  private currentProjectId(): string | undefined {
    // S-487 (red team S9): a core project's intents are logged under its `core:<path>` id (the legacy binding is null).
    const core = getCurrentCoreProject();
    if (core) return core.id;
    try {
      return projectBindingService.getCurrentProject()?.id;
    } catch {
      return undefined;
    }
  }

  /**
   * List tools for LLM consumption.
   *
   * By default, deferred tools (Section 23.4 progressive disclosure) are
   * excluded so the agent sees only the curated core surface. Pass
   * `includeDeferred: true` to get every registered tool — used by admin
   * endpoints, the description lint, and the `tool_search` tool.
   */
  listTools(opts: ListToolsOptions = {}): ToolInfo[] {
    const includeDeferred = opts.includeDeferred === true;
    const scopeFilter = opts.scope;
    const infos: ToolInfo[] = [];
    // S-487 (doc 12 §4 Listing): HTTP /actions, MCP and host.listAppTools all list through here, so they agree: on a
    // core project the unsupported tools are left out; elsewhere the core-only tools are.
    const coreOpen = isCoreProjectOpen();
    for (const tool of this.tools.values()) {
      if (tool.notOffered) continue;
      if (!includeDeferred && tool.deferLoading === true) continue;
      let unavailable: string | undefined;
      // S-903 (review NIT): the preview's recording tools are refused with or without a project, so they are listed
      // the same way in both states (left out, or marked unavailable with the refusal's words)
      if (coreOpen || isPreviewRecordingTool(tool.name)) {
        // S-866: off a core project a preview recording tool is listed as refused whatever the lab switch says.
        const cls = !coreOpen && isPreviewRecordingTool(tool.name) ? TOOL_CORE_CLASSIFICATION.get(tool.name) ?? classifyToolForCore(tool.name) : classifyToolForCore(tool.name);
        if (cls.core === 'unsupported') {
          if (opts.includeUnavailable !== true) continue;
          unavailable = isPreviewRecordingTool(tool.name) ? recordingRefusalMessage(tool.name) : coreClassReason(cls);
        }
      } else if (CORE_ONLY_TOOLS.has(tool.name)) continue;
      if (scopeFilter !== undefined) {
        const effectiveScope = tool.scope ?? 'project';
        if (effectiveScope !== scopeFilter) continue;
      }
      const prereqs = TOOL_PREREQUISITES[tool.name];
      infos.push({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        deferLoading: tool.deferLoading,
        scope: tool.scope,
        cli: tool.cli,
        prerequisites: prereqs && prereqs.length > 0 ? prereqs : undefined,
        outputs: tool.outputSchema,
        emits: tool.emits,
        irreversible: tool.irreversible,
        readOnly: tool.readOnly === true ? true : undefined,
        consentClass: tool.consentClass,
        asyncJob: tool.asyncJob === true || TOOL_ASYNC_JOBS.has(tool.name) ? true : undefined,
        category: tool.category,
        ...(unavailable !== undefined ? { unavailable } : {}),
      });
    }
    return infos;
  }

  /** Check if a tool is registered */
  has(name: string): boolean {
    return this.tools.has(name);
  }

  /**
   * Get a registered tool's full definition (including metadata like `scope`
   * and `autoBindSceneId`). Returns `undefined` if unknown.
   */
  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  /**
   * Remove a tool by name. Returns true if a tool was removed, false if no
   * tool with that name was registered. Used by the plugin lifecycle to
   * de-register plugin skills when a plugin is disabled.
   */
  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  /** Get the count of registered tools */
  get size(): number {
    return this.tools.size;
  }

  /** Remove all registered tools (useful for testing) */
  clear(): void {
    this.tools.clear();
  }
}
