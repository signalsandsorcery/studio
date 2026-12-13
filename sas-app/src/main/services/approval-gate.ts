/**
 * Approval gate for IRREVERSIBLE tool operations (Phase 3b — hybrid
 * autonomy).
 *
 * Reversible mutations stay un-gated: default-to-action with
 * checkpoint/undo is the contract. Tools tagged `irreversible: true`
 * (project delete, disk overwrite, external export, history prune, …) go
 * through `requireToolApproval` before the handler runs — enforced at the
 * `ToolRegistry.execute` chokepoint, top-level calls only (composites
 * don't re-prompt per sub-tool).
 *
 * Resolution order:
 *   1. `ERRANTRY_AUTO_CONSENT=1` → auto-approve (test harness short-circuit,
 *      same env the consent gate honors).
 *   2. S-645 (D-499 headless): no approval consumer attached (no live app
 *      window — never shown, closed to the dock, destroyed, or its renderer
 *      gone) → answer AT ONCE, never wait: `required: true` for EVERY
 *      provenance, `cli` included (D-501, Steve: "Refuse until approved").
 *      The registry answers the typed `APPROVAL_REQUIRED {tool, how}`
 *      refusal; nothing self-declared (a header) can skip it.
 *   3. Attached, agent provenance + a registered interactive provider → the
 *      in-chat approval card (wired by `ipc-chat-plugin.ts`; the provider
 *      answers null unless a chat turn is live, i.e. the renderer's event
 *      listener is registered).
 *   4. Attached → `requireConsent()` Electron modal (bounded by its timeout).
 *   Steps 3-4 race the window's detach: if the window goes away while the
 *   card or modal is pending, the request answers `required` at once and the
 *   card / modal is cancelled (aborted signal).
 *
 * Deny is structural: callers translate to
 * `remediation.category: 'approval_denied', retryable: false` so the agent
 * reports instead of retrying; `required` → `approval_required`.
 *
 * NOTE: `fs_*` / `shell_exec` deliberately do NOT use this gate — they keep
 * their per-call `requireConsent()` flow (no double-gating).
 */

import type { Provenance } from '../../shared/types/domain-events';
import { requireConsent } from './agent-consent';

export interface ToolApprovalRequest {
  toolName: string;
  params: Record<string, unknown>;
}

export interface ToolApprovalResult {
  approved: boolean;
  /** Human-readable denial reason (surfaced in the failure envelope). */
  reason?: string;
  /**
   * S-645: set (with `approved: false`) when nobody could be asked — no
   * approval consumer was attached, or it went away mid-prompt. Not a
   * user's "no": the registry answers `APPROVAL_REQUIRED`, not
   * `approval_denied`.
   */
  required?: true;
}

/** S-645 / D-501: the `how` of an `APPROVAL_REQUIRED` refusal (what a headless caller can do instead). */
export const APPROVAL_REQUIRED_HOW = 'open the app and approve, or re-run with the app window visible';

/**
 * Interactive transport (the chat panel's approval card). Returns null
 * when it cannot currently serve a request (no live chat turn, no window,
 * another question pending) — the gate then falls back to the consent
 * modal. `signal` aborts when the window goes away: the provider must then
 * withdraw its card (the gate has already answered).
 */
export type InteractiveApprovalProvider = (
  req: ToolApprovalRequest,
  signal?: AbortSignal,
) => Promise<ToolApprovalResult | null>;

/**
 * S-645: whether an approval consumer (the app's window) is attached, and
 * when it goes away. Wired by `index.ts` over the main window
 * (`approval-presence.ts`); unset = nothing attached (headless).
 */
export interface ApprovalPresence {
  /** A live app window that can show the card / modal now (visible, minimised, or the app hidden with Cmd-H). */
  isAttached(): boolean;
  /**
   * Call `onDetach` (at most once) when the attached window goes away
   * (closed to the dock, destroyed, renderer gone). Returns the unsubscribe.
   */
  watchDetach(onDetach: () => void): () => void;
}

let interactiveProvider: InteractiveApprovalProvider | null = null;
let presence: ApprovalPresence | null = null;

/** Register/replace the interactive provider (null to clear). Wired by
 *  `registerChatPluginIpc`; tests use it directly. */
export function setInteractiveApprovalProvider(
  provider: InteractiveApprovalProvider | null,
): void {
  interactiveProvider = provider;
}

/** S-645: register/replace the approval presence (null = headless). */
export function setApprovalPresence(next: ApprovalPresence | null): void {
  presence = next;
}

/** A probe that throws counts as detached: fail toward answering, never toward waiting. */
function isConsumerAttached(p: ApprovalPresence): boolean {
  try {
    return p.isAttached();
  } catch {
    return false;
  }
}

function required(reason: string): ToolApprovalResult {
  return { approved: false, required: true, reason };
}

/** Render params compactly for dialog/card bodies. */
function summarizeParams(params: Record<string, unknown>): string {
  try {
    const s = JSON.stringify(params);
    return s.length > 240 ? `${s.slice(0, 240)}…` : s;
  } catch {
    return '<unserializable params>';
  }
}

export async function requireToolApproval(
  req: ToolApprovalRequest,
  provenance: Provenance,
): Promise<ToolApprovalResult> {
  // 1. Test-harness short-circuit (read at call time so tests can toggle).
  if (process.env.ERRANTRY_AUTO_CONSENT === '1') {
    return { approved: true };
  }

  // 2. S-645 / D-501: nobody to ask → refuse now, whoever is asking.
  const p = presence;
  if (p === null || !isConsumerAttached(p)) {
    return required('No app window is attached to ask the user');
  }

  // 3-4. Ask, racing the window's detach.
  const abort = new AbortController();
  let unwatch: () => void = () => undefined;
  const detached = new Promise<ToolApprovalResult>((resolve) => {
    try {
      unwatch = p.watchDetach(() => {
        abort.abort();
        resolve(required('The app window closed before the approval was answered'));
      });
    } catch {
      abort.abort();
      resolve(required('The app window could not be watched for the approval'));
    }
  });
  try {
    return await Promise.race([askAttached(req, provenance, abort.signal, p), detached]);
  } finally {
    unwatch();
  }
}

async function askAttached(
  req: ToolApprovalRequest,
  provenance: Provenance,
  signal: AbortSignal,
  p: ApprovalPresence,
): Promise<ToolApprovalResult> {
  // 3. In-chat approval card for agent-driven calls.
  if (provenance === 'agent' && interactiveProvider) {
    try {
      const result = await interactiveProvider(req, signal);
      if (result !== null) return result;
      // Provider unavailable right now — fall through to the modal.
    } catch {
      // A broken transport must fail CLOSED for irreversible operations.
      return { approved: false, reason: 'Approval transport failed' };
    }
  }
  if (signal.aborted) return required('The app window closed before the approval was answered');

  // 4. Consent-modal fallback (bounded by its timeout; closed on detach).
  const consent = await requireConsent({
    action: `Approve irreversible operation: ${req.toolName}`,
    reason: 'An agent (or automated caller) requested an operation that cannot be undone.',
    details: { tool: req.toolName, params: summarizeParams(req.params) },
    destructive: true,
    signal,
  });
  // AppKit dismisses a window's sheet when the window closes, and that dismissal can land before the window's
  // 'hide': a "no" from a window that is gone is nobody's answer.
  if (!consent.approved && (signal.aborted || !isConsumerAttached(p))) {
    return required('The app window closed before the approval was answered');
  }
  return {
    approved: consent.approved,
    reason: consent.approved ? undefined : 'User declined approval',
  };
}

/** Test seam. */
export function _resetApprovalGateForTests(): void {
  interactiveProvider = null;
  presence = null;
}
