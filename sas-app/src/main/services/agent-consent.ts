/**
 * Agent Consent — single chokepoint that prompts the user before the
 * chat-plugin agent runs any risky action (filesystem write, shell exec,
 * etc.).
 *
 * Per the v1 plan:
 *  - Always-prompt. No persistent allowlist, no "remember this" toggle.
 *  - One in-flight prompt at a time (serialized via a single-slot mutex).
 *    Mirrors the same pattern `ipc-chat-plugin.ts`'s `awaitClarification`
 *    uses for clarification round-trips.
 *  - Headless / no-window fallback denies by default (test environments
 *    must opt in via `ERRANTRY_AUTO_CONSENT=1`).
 *  - Decisions are logged to an in-memory audit array for future
 *    introspection (no persistence in v1).
 *
 * Wraps Electron's `dialog.showMessageBox`, the same primitive
 * `PluginHostImpl.confirmAction` already uses. The difference is the
 * structured detail payload (path / args / size rendered into the
 * dialog body) and the deny-by-default-headless semantic.
 *
 * S-392 (consent classes): a request that names a `consentClass` (or runs
 * inside a tool call whose definition declares one) also consults the
 * `ConsentLedger` decision the registry gate made for that call: an env
 * allow or a run / session grant approves WITHOUT the modal, an env deny
 * refuses without it, and otherwise the modal is exactly as before. Every
 * classed decision is recorded as an intent (`consent_decision`). Requests
 * without a class (the approval gate, unfreeze confirmations, the sites the
 * seven classes do not cover yet) take the unchanged v1 path.
 */
import { canBeSeen } from './approval-presence';
import type { ConsentClass } from '../../shared/types/tool-registry.types';
import { LOCAL_OWNER_ACTOR, SYSTEM_ACTOR, type Actor } from '../../shared/types/actor';
import {
  ConsentLedger,
  currentConsentScope,
  type ConsentGateDecision,
  type ConsentResolution,
} from './consent-ledger';

export interface ConsentRequest {
  /** Verb-phrase action label, e.g. "Read directory", "Write file", "Run shell command". */
  action: string;
  /** Short LLM-supplied rationale, surfaced to the user verbatim. */
  reason: string;
  /**
   * Key/value pairs rendered into the dialog body so the user sees the
   * exact path, args, byte count, etc. Values are JSON-stringified so
   * arrays (e.g. shell args) render as a list, not a concatenated string.
   */
  details: Record<string, unknown>;
  /**
   * True for writes / exec / mutations. Sets the dialog's `cancelId` as
   * the default-focused button so an accidental Enter denies. False for
   * reads, where Allow is the default button. Default: false.
   */
  destructive?: boolean;
  /**
   * Optional per-call timeout override (ms). When the user hasn't answered
   * within this window we deny the request and unblock the mutex so a
   * stuck dialog can't wedge the agent forever. Default `DEFAULT_CONSENT_TIMEOUT_MS`.
   * Set explicitly to `Infinity` to wait indefinitely (legacy v1 behavior).
   */
  timeoutMs?: number;
  /**
   * S-392: the consent class this request falls under (the tool's `consentClass`). Defaults to the class of the tool
   * call we are inside. Unset → the v1 path, unchanged.
   */
  consentClass?: ConsentClass;
  /**
   * S-392: what the request is for within its class (S-395: a URL origin for `web`). A targeted request is decided
   * for that target only: no untargeted grant (and no grant for another target) covers it.
   */
  target?: string;
  /**
   * S-395: a three-answer prompt instead of Cancel / Allow. The labels are shown in this order; `deny` is the default
   * and the cancel button (Esc, a dismissed or timed-out dialog). The result then carries `choice` and `resolution`.
   * Unset → the v1 two-button dialog, unchanged.
   */
  choices?: ConsentChoiceLabels;
  /** S-395: the dialog's message line (default: `action`). */
  message?: string;
  /**
   * S-395: who is asking when the request is NOT inside a tool call (a plugin: `plugin:<pluginId>`). Used for the
   * ledger's grants and recorded as the requester. Inside a tool call the call's actor wins.
   */
  requester?: Actor;
  /** S-395: what the consent is for when not inside a tool call (recorded as the decision's tool). */
  tool?: string;
  /**
   * S-645: aborted when whoever asked no longer waits for the answer (the approval gate aborts it when the app
   * window goes away mid-prompt). An aborted request shows no dialog (or closes the open one) and is denied.
   */
  signal?: AbortSignal;
}

export interface ConsentChoiceLabels {
  allowAlways: string;
  allowOnce: string;
  deny: string;
}

export type ConsentChoice = 'allow-always' | 'allow-once' | 'deny';

export interface ConsentResult {
  approved: boolean;
  /** S-395: set for a `choices` request only. */
  choice?: ConsentChoice;
  /** S-395: set for a `choices` request only — how the answer was reached (`prompt` = the user answered the dialog). */
  resolution?: ConsentResolution;
}

interface AuditEntry {
  timestamp: number;
  action: string;
  details: Record<string, unknown>;
  destructive: boolean;
  approved: boolean;
  /** S-392: `grant` = an env allow or a run / session grant approved it; `policy` = an env deny refused it. */
  fallbackReason?: 'headless' | 'auto_consent_env' | 'dialog_error' | 'timeout' | 'grant' | 'policy';
  /** S-392: set for classed requests only. */
  consentClass?: ConsentClass;
}

/**
 * Default wait before treating an unanswered consent dialog as denied.
 * Picked to be long enough that a user away from the keyboard for a few
 * minutes can still answer, but short enough that the agent recovers
 * gracefully if Electron's dialog hangs or the window dies mid-prompt.
 * Override per call via `ConsentRequest.timeoutMs`.
 */
export const DEFAULT_CONSENT_TIMEOUT_MS = 120_000;

const auditLog: AuditEntry[] = [];

/**
 * Single-slot mutex so concurrent consent requests serialize. The agent
 * cannot stack two OS-level modal dialogs on top of each other, and we
 * want deterministic ordering for the audit log.
 */
let inFlight: Promise<unknown> | null = null;

/**
 * Get the in-memory audit log of all consent decisions in this session.
 * Returned as a defensive copy so callers can't mutate the internal
 * array. Not persisted across app restarts (v1 design choice).
 */
export function getConsentAuditLog(): readonly AuditEntry[] {
  return auditLog.slice();
}

/** Clear the audit log. Test seam — not exposed to plugins or tools. */
export function _resetConsentAuditLogForTests(): void {
  auditLog.length = 0;
  inFlight = null;
}

/**
 * Prompt the user to approve or deny an agent action. Blocks until the
 * user clicks Allow or Cancel.
 *
 * Returns `{ approved: false }` if:
 *   - No `BrowserWindow` is available (test / headless).
 *   - The Electron `dialog` API throws.
 *
 * Returns `{ approved: true }` without prompting if `ERRANTRY_AUTO_CONSENT=1`
 * is set (Errantry test harness short-circuit).
 */
export async function requireConsent(req: ConsentRequest): Promise<ConsentResult> {
  // Serialize: if a previous prompt is still in flight, wait for it.
  while (inFlight) {
    await inFlight;
  }

  const slot = (async (): Promise<ConsentResult> => {
    // S-392: the class this request falls under, and the gate's decision for it.
    const classed = resolveClassedRequest(req);
    const classTag = classed ? { consentClass: classed.consentClass } : {};

    if (classed && classed.gate.decision === 'deny') {
      auditLog.push({
        timestamp: Date.now(),
        action: req.action,
        details: req.details,
        destructive: req.destructive === true,
        approved: false,
        fallbackReason: 'policy',
        ...classTag,
      });
      const resolution: ConsentResolution = classed.gate.source === 'none' ? 'prompt' : classed.gate.source;
      recordClassed(classed, false, resolution);
      return answer(req, false, 'deny', resolution);
    }

    // Errantry auto-approve. Read at call time, not module load, so
    // tests can toggle it.
    if (process.env.ERRANTRY_AUTO_CONSENT === '1') {
      const entry: AuditEntry = {
        timestamp: Date.now(),
        action: req.action,
        details: req.details,
        destructive: req.destructive === true,
        approved: true,
        fallbackReason: 'auto_consent_env',
        ...classTag,
      };
      auditLog.push(entry);
      if (classed) recordClassed(classed, true, 'auto_consent_env');
      return answer(req, true, 'allow-once', 'auto_consent_env');
    }

    // S-392: an env allow or a run / session grant for this participant approves without the modal.
    if (classed && classed.gate.decision === 'allow' && classed.gate.source !== 'none') {
      auditLog.push({
        timestamp: Date.now(),
        action: req.action,
        details: req.details,
        destructive: req.destructive === true,
        approved: true,
        fallbackReason: 'grant',
        ...classTag,
      });
      recordClassed(classed, true, classed.gate.source);
      return answer(req, true, 'allow-once', classed.gate.source);
    }

    let approved = false;
    let choice: ConsentChoice = 'deny';
    let fallbackReason: 'headless' | 'dialog_error' | 'timeout' | undefined;

    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const electron = require('electron') as typeof import('electron');
      const mainWindow = electron.BrowserWindow.getAllWindows()
        .find((w) => !w.isDestroyed() && canBeSeen(w, () => process.platform === 'darwin' && electron.app.isHidden()));
      // S-645: the asker stopped waiting (e.g. while this request queued behind another prompt) → no dialog.
      // A window nobody can see (closed to the Dock, or Studio runs without one) can't be answered in: refused at once.
      if (req.signal?.aborted === true || !mainWindow) {
        fallbackReason = 'headless';
        const scope = currentConsentScope();
        if (scope) scope.nobodyAsked = true;
      } else {
        const detailLines = Object.entries(req.details).map(
          ([k, v]) => `  ${k}: ${formatDetailValue(v)}`,
        );
        const messageBody = [
          req.reason,
          '',
          ...detailLines,
        ].join('\n');

        const isDestructive = req.destructive === true;
        // S-395: three answers (allow always · allow once · deny, deny the default and cancel), else the v1 two.
        const choices = req.choices;
        const buttons = choices ? [choices.allowAlways, choices.allowOnce, choices.deny] : ['Cancel', 'Allow'];
        const cancelId = choices ? 2 : 0;
        const defaultId = choices ? 2 : isDestructive ? 0 : 1;
        const choiceOf = (response: number): ConsentChoice =>
          choices ? (response === 0 ? 'allow-always' : response === 1 ? 'allow-once' : 'deny') : response === 1 ? 'allow-once' : 'deny';

        // Race the dialog against a timeout so a hung Electron modal can't
        // wedge subsequent agent actions (the in-flight Promise never
        // resolves otherwise). On timeout we treat it as a Cancel.
        const dialogPromise = electron.dialog.showMessageBox(mainWindow, {
          type: isDestructive ? 'warning' : 'question',
          buttons,
          defaultId,
          cancelId,
          title: req.action,
          message: req.message ?? req.action,
          detail: messageBody,
          noLink: true,
          // S-645: Electron closes the box as if cancelled when the asker aborts.
          ...(req.signal ? { signal: req.signal } : {}),
        });

        const timeoutMs = req.timeoutMs ?? DEFAULT_CONSENT_TIMEOUT_MS;
        const useTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;

        if (useTimeout) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeoutPromise = new Promise<{ response: -1 }>((resolve) => {
            timer = setTimeout(() => resolve({ response: -1 }), timeoutMs);
          });
          const raced = await Promise.race([dialogPromise, timeoutPromise]);
          if (timer) clearTimeout(timer);
          if ((raced as { response: number }).response === -1) {
            fallbackReason = 'timeout';
            approved = false;
          } else {
            choice = choiceOf((raced as { response: number }).response);
            approved = choice !== 'deny';
          }
        } else {
          const result = await dialogPromise;
          choice = choiceOf(result.response);
          approved = choice !== 'deny';
        }
      }
    } catch {
      fallbackReason = 'dialog_error';
      approved = false;
    }

    auditLog.push({
      timestamp: Date.now(),
      action: req.action,
      details: req.details,
      destructive: req.destructive === true,
      approved,
      fallbackReason,
      ...classTag,
    });
    if (classed) recordClassed(classed, approved, fallbackReason ?? 'prompt');

    return answer(req, approved, approved ? choice : 'deny', fallbackReason ?? 'prompt');
  })();

  inFlight = slot;
  try {
    return await slot;
  } finally {
    if (inFlight === slot) inFlight = null;
  }
}

interface ClassedRequest {
  consentClass: ConsentClass;
  gate: ConsentGateDecision;
  target?: string;
  /** S-395: the request's own requester / tool (used outside a tool call). */
  requester?: Actor;
  tool?: string;
}

/** The result: `{ approved }` exactly as before, plus `choice` / `resolution` for a `choices` (S-395) request. */
function answer(req: ConsentRequest, approved: boolean, choice: ConsentChoice, resolution: ConsentResolution): ConsentResult {
  return req.choices ? { approved, choice, resolution } : { approved };
}

/**
 * S-392: the class of a request (explicit, else the enclosing tool call's) and the gate decision for it — the one the
 * registry made for this call when the classes match, else the ledger's answer for the caller (outside the registry
 * only the env policy can apply).
 */
function resolveClassedRequest(req: ConsentRequest): ClassedRequest | undefined {
  const scope = currentConsentScope();
  const consentClass = req.consentClass ?? scope?.consentClass;
  if (consentClass === undefined) return undefined;
  // The registry's gate decided the untargeted class; a targeted request is decided again for its target.
  const own = {
    ...(req.requester !== undefined ? { requester: req.requester } : {}),
    ...(req.tool !== undefined ? { tool: req.tool } : {}),
  };
  if (scope?.gate && scope.consentClass === consentClass && req.target === undefined) {
    return { consentClass, gate: scope.gate, ...own };
  }
  try {
    const gate = ConsentLedger.getInstance().decide({ consentClass, actor: scope?.actor ?? req.requester, target: req.target });
    return { consentClass, gate, ...(req.target !== undefined ? { target: req.target } : {}), ...own };
  } catch {
    return { consentClass, gate: { decision: 'ask', source: 'none' }, ...own };
  }
}

/** S-392: record a classed decision as an intent. A modal answer is the local owner's; everything else the system's. */
function recordClassed(classed: ClassedRequest, granted: boolean, resolution: ConsentResolution): void {
  try {
    const scope = currentConsentScope();
    ConsentLedger.getInstance().recordDecision({
      consentClass: classed.consentClass,
      granted,
      resolution,
      tool: scope?.tool ?? classed.tool ?? '(direct)',
      requester: scope?.actor ?? classed.requester ?? SYSTEM_ACTOR,
      decider: resolution === 'prompt' ? LOCAL_OWNER_ACTOR : SYSTEM_ACTOR,
      projectId: scope?.projectId ?? null,
      forIntentId: scope?.intentId,
      grantId: classed.gate.grantId,
      target: classed.target,
    });
  } catch (err: unknown) {
    console.warn('[AgentConsent] could not record the decision:', err instanceof Error ? err.message : String(err));
  }
}

/**
 * Render a detail value into the dialog. Arrays become bracketed
 * comma-separated lists; objects become JSON. The shape of arg arrays
 * matters here: for `shell_exec` we want the user to see
 * `["install", "ffmpeg"]` as a list, not the imperative shell string
 * that would imply shell interpretation.
 */
function formatDetailValue(v: unknown): string {
  if (v === null || v === undefined) return String(v);
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
