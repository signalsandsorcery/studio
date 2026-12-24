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

let jsonMode = false;
let colorMode = process.stdout.isTTY === true && !process.env.NO_COLOR;

export function setJsonMode(enabled: boolean): void {
  jsonMode = enabled;
}

export function isJsonMode(): boolean {
  return jsonMode;
}

export function setColorMode(enabled: boolean): void {
  colorMode = enabled;
}

// Minimal ANSI helpers — kept inline rather than pulling in chalk.
const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
} as const;

function paint(text: string, code: string): string {
  return colorMode ? `${code}${text}${ANSI.reset}` : text;
}
const dim = (s: string): string => paint(s, ANSI.dim);
const bold = (s: string): string => paint(s, ANSI.bold);
const red = (s: string): string => paint(s, ANSI.red);
const yellow = (s: string): string => paint(s, ANSI.yellow);
const cyan = (s: string): string => paint(s, ANSI.cyan);

/**
 * Print API response. In JSON mode, outputs raw JSON.
 * In human mode, outputs formatted text.
 */
export function printResult<T>(envelope: ApiEnvelope<T>, humanFormatter?: (data: T) => string): void {
  if (jsonMode) {
    console.log(JSON.stringify(envelope, null, 2));
    return;
  }

  if (!envelope.success) {
    console.error(`${red('Error:')} ${envelope.error || 'Unknown error'}`);
    return;
  }

  if (humanFormatter && envelope.data !== undefined) {
    console.log(humanFormatter(envelope.data));
  } else if (envelope.data !== undefined) {
    console.log(JSON.stringify(envelope.data, null, 2));
  } else {
    console.log('OK');
  }
}

/**
 * Print a simple table from array of objects
 */
export function printTable(rows: Record<string, unknown>[], columns?: string[]): void {
  if (rows.length === 0) {
    console.log('(none)');
    return;
  }

  const cols = columns || Object.keys(rows[0]);
  const widths: number[] = cols.map((col: string) => {
    const maxDataWidth = rows.reduce((max: number, row: Record<string, unknown>) => {
      return Math.max(max, String(row[col] ?? '').length);
    }, 0);
    return Math.max(col.length, maxDataWidth);
  });

  // Header
  const header = cols.map((col: string, i: number) => col.toUpperCase().padEnd(widths[i])).join('  ');
  console.log(header);

  // Rows
  for (const row of rows) {
    const line = cols.map((col: string, i: number) => String(row[col] ?? '—').padEnd(widths[i])).join('  ');
    console.log(line);
  }
}

/**
 * Get exit code from envelope
 */
export function exitCodeFromEnvelope(envelope: ApiEnvelope): number {
  if (envelope.success) return 0;
  if (envelope.error?.includes('Connection refused')) return 3;
  if (envelope.error?.includes('timed out')) return 4;
  return 2;
}

// ---------------------------------------------------------------------------
// Rich envelope types — mirror of sas-app/src/shared/types/tool-result.ts
// ---------------------------------------------------------------------------

export interface NextStep {
  description: string;
  cli: string;
  mcp?: { tool: string; args: Record<string, unknown> };
  priority?: 'primary' | 'secondary';
}

export type RemediationCategory =
  | 'no_project_bound'
  | 'no_active_scene'
  | 'scene_not_found'
  | 'track_not_found'
  | 'engine_unreachable'
  /** The engine answered, but this build does not serve the method. Permanent: never retryable. */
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
  /** an irreversible call needed approval and no app window was attached to ask (`APPROVAL_REQUIRED`). */
  | 'approval_required'
  | 'consent_denied'
  | 'ui_unavailable'
  | 'audio_device_unavailable'
  | 'unknown';

/**
 * Status of a single prerequisite step. Mirror of sas-app's
 * PrereqStatus union.
 */
export type PrereqStatus = 'satisfied' | 'missing' | 'optional';

/**
 * Canonical id for each prerequisite a tool can depend on. Mirror of
 * sas-app's PrereqId.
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
  mcp: { tool: string; args: Record<string, unknown> };
}

export interface Remediation {
  reason: string;
  fix: string;
  cli?: string;
  mcp?: { tool: string; args: Record<string, unknown> };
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
  mcp: { tool: string; args: Record<string, unknown> };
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
 * Status badge for a `PrerequisiteStep`. Mirrors `statusBadge` in
 * sas-app's prerequisite-graph.ts.
 */
function badgeFor(status: PrereqStatus): string {
  switch (status) {
    case 'satisfied':
      return paint('✓', ANSI.green);
    case 'missing':
      return paint('✗', ANSI.red);
    case 'optional':
      return paint('○', ANSI.yellow);
  }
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
function printPrerequisiteChain(
  steps: PrerequisiteStep[],
  goal?: string,
  opts: { stream?: 'stdout' | 'stderr' } = {}
): void {
  if (steps.length === 0) return;
  const out = opts.stream === 'stdout' ? console.log : console.error;
  const header = goal ? `To "${goal}" you need (in order):` : 'Prerequisite chain (in order):';
  out('');
  out(`  ${dim(header)}`);

  // Compute padding so the trailing CLI commands line up.
  const labelWidth = Math.max(...steps.map((s) => s.description.length));
  steps.forEach((s, i) => {
    const num = `${i + 1}.`;
    const desc = s.description.padEnd(labelWidth + 1, ' ');
    const cmd =
      s.status === 'satisfied' ? dim(s.cli) : cyan(s.cli);
    out(`    ${badgeFor(s.status)} ${dim(num)} ${desc}— ${cmd}`);
    if (s.observed) {
      out(`        ${dim(`(${s.observed})`)}`);
    }
  });

  // Highlight the next step (first non-satisfied entry).
  const next = steps.find((s) => s.status !== 'satisfied');
  if (next) {
    out('');
    out(`  ${bold('Next step:')} ${cyan(next.cli)}`);
  }
  // Self-bootstrapping discovery hint — agents learn `sas plan` exists.
  if (goal) {
    out('');
    out(
      `  ${dim('(To preview a plan without trying the action: ')}${cyan(`sas plan "${goal}"`)}${dim(')')}`
    );
  }
}

/**
 * Render a `remediation` block to stderr (success=false case).
 *
 *   Reason: ...
 *   Fix:    ...
 *   Try:    sas ...
 *   <prerequisite chain block, when present>
 */
function printRemediation(r: Remediation): void {
  console.error(`  ${dim('Reason:')} ${r.reason}`);
  console.error(`  ${dim('Fix:')}    ${r.fix}`);
  if (r.cli) console.error(`  ${dim('Try:')}    ${cyan(r.cli)}`);
  if (r.prerequisiteChain && r.prerequisiteChain.length > 0) {
    printPrerequisiteChain(r.prerequisiteChain, r.goal);
  }
}

/**
 * Render a `clarification` block's choices to stderr (success=false case).
 * The question is the failure's message; without the numbered choices an
 * agent reading the human output could not act on it.
 *
 *   Options:
 *     1. <label>  (<detail>)
 *          <cli>
 */
function printClarification(c: Clarification): void {
  if (c.options.length === 0) return;
  console.error('');
  console.error(`  ${bold('Options:')}`);
  c.options.forEach((o, i) => {
    const detail = o.detail ? `  ${dim(`(${o.detail})`)}` : '';
    console.error(`    ${i + 1}. ${o.label}${detail}`);
    console.error(`         ${cyan(o.cli)}`);
  });
}

/**
 * Render the `nextSteps` block to stdout (success=true case).
 *
 *   Next steps:
 *     • <primary description>
 *         <cli>
 *     • <secondary description>          (dim)
 *         <cli>                          (dim)
 */
function printNextSteps(steps: NextStep[]): void {
  if (steps.length === 0) return;
  console.log('');
  console.log(bold('Next steps:'));
  for (const step of steps) {
    const isPrimary = (step.priority ?? 'primary') === 'primary';
    const desc = isPrimary ? step.description : dim(step.description);
    const cmd = isPrimary ? cyan(step.cli) : dim(step.cli);
    console.log(`  • ${desc}`);
    console.log(`      ${cmd}`);
  }
}

function resultRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Only explicitly reported failure evidence; never infer an applied or durable outcome. */
function printErrorDetails(op: OperationResultLike): void {
  if (op.success !== false) return;
  const details = resultRecord(op.errorDetails);
  if (!details) return;
  for (const key of ['applied', 'persisted'] as const) {
    const value = details[key];
    if (typeof value === 'boolean' || value === 'unknown') console.error(`  ${key}: ${String(value)}`);
  }
  for (const key of ['reason', 'phase'] as const) {
    if (typeof details[key] === 'string') console.error(`  ${key}: ${details[key]}`);
  }
}

/** Human-only view of server receipts. Never opens files or treats recovery evidence as completion. */
function printOutputEvidence(op: OperationResultLike): void {
  const changes = resultRecord(op.changes);
  if (!changes) return;
  const nested = ['completed', 'failed', 'cancelled'].includes(String(changes.status))
    ? resultRecord(changes.result) : undefined;
  const result = nested ?? op;
  const evidence = nested ? resultRecord(nested.changes) : changes;
  if (nested && nested.success === false) {
    console.log(`Operation failed: ${typeof nested.error === 'string' ? nested.error : String(changes.status)}`);
  }
  if (!evidence) return;
  const uncertain = evidence.receiptsVerified === false || evidence.folderOwnershipVerified === false ||
    typeof evidence.recoveryFolder === 'string';
  if (uncertain) {
    if (typeof evidence.recoveryFolder === 'string') console.log(`Recovery folder: ${evidence.recoveryFolder}`);
    console.log('Completion receipts unverified; no outputs reported as completed.');
    if (evidence.folderOwnershipVerified === false) console.log('Recovery folder ownership is unverified.');
    return;
  }
  if ((result.success === true || evidence.partial === true) && Array.isArray(evidence.files)) {
    for (const value of evidence.files) {
      const file = resultRecord(value);
      if (typeof file?.path === 'string') console.log(`Reported completed output: ${file.path}`);
    }
  }
  const warnings = Array.isArray(evidence.warnings)
    ? evidence.warnings.filter((value): value is string => typeof value === 'string') : [];
  for (const warning of warnings) console.log(`Warning: ${warning}`);
  // General warnings need not represent plugin notices. Preserve both, even if wording overlaps.
  if (Array.isArray(evidence.pluginNotices)) {
    for (const value of evidence.pluginNotices) {
      const notice = resultRecord(value);
      if (!notice) continue;
      const code = typeof notice.code === 'string' ? notice.code : 'unknown';
      const reason = typeof notice.reason === 'string' ? `: ${notice.reason}` : '';
      const wording = code === 'inputsRefused' ? 'plays without accepting routed input'
        : code === 'prepareNoticesUnknown' ? 'prepared-pass notices unavailable; input acceptance unverified'
          : 'plugin advisory';
      console.log(`Notice (${code}${typeof notice.slotId === 'string' ? `, slot ${notice.slotId}` : ''}): ${wording}${reason}`);
    }
  }
}

export function printToolResult<T extends OperationResultLike>(
  envelope: ApiEnvelope<T>,
  humanFormatter?: (op: T) => void,
): void {
  if (jsonMode) {
    console.log(JSON.stringify(envelope, null, 2));
    return;
  }
  if (!envelope.success) {
    console.error(`${red('Error:')} ${envelope.error || 'Unknown error'}`);
    return;
  }
  const op = envelope.data;
  if (!op) {
    console.log('OK');
    return;
  }
  if (!op.success) {
    // op.error is a short failure code (e.g., "apply_failed"); op.message is the
    // human-readable explanation (e.g., "Step '...' outputs has no key 'trackId'").
    // Print BOTH — agents (and humans) can't act on a code alone, and silently
    // dropping the message is the highest-friction failure mode this CLI has.
    const code = op.error;
    const detail = op.message;
    if (code && detail && code !== detail) {
      console.error(`${red('Error:')} ${code}`);
      console.error(`       ${detail}`);
    } else {
      console.error(`${red('Error:')} ${detail || code || 'Unknown error'}`);
    }
    printErrorDetails(op);
    printOutputEvidence(op);
    if (op.remediation) {
      printRemediation(op.remediation);
    } else if (op.suggestion) {
      // Legacy back-compat path — no `remediation` set.
      console.error(`${dim('Hint:')} ${op.suggestion}`);
    }
    if (op.clarification) {
      printClarification(op.clarification);
    }
    return;
  }
  if (humanFormatter) {
    humanFormatter(op);
  } else if (op.message) {
    console.log(op.message);
  } else {
    console.log('OK');
  }
  printOutputEvidence(op);
  // Hint on success — covers async-job suggestions ("call wait_for_job before
  // any tool that reads the generated tracks") and other follow-up advice.
  // Previously swallowed: agents couldn't see the wait-for-job instruction
  // returned by make_beat / compose_scene, then raced into render failures.
  if (op.suggestion) {
    console.log(`${dim('Hint:')} ${op.suggestion}`);
  }
  if (op.nextSteps && op.nextSteps.length > 0) {
    printNextSteps(op.nextSteps);
  }
}

export function exitCodeFromToolResult<T extends OperationResultLike>(
  envelope: ApiEnvelope<T>,
): number {
  if (!envelope.success) return exitCodeFromEnvelope(envelope);
  if (!envelope.data?.success) return 2;
  // The question was answered, and the answer is no: a script must not go on with this plan.
  const said = envelope.data as { action?: string; changes?: { validation?: { valid?: unknown } } };
  if (said.action === 'sas_validate_plan' && said.changes?.validation?.valid === false) return 1;
  return 0;
}

// Test seam — exposed for snapshot tests in __tests__/output.test.ts.
export const __testing = {
  printRemediation,
  printClarification,
  printNextSteps,
  printPrerequisiteChain,
  setColorMode,
  ANSI,
};

// Public re-export — used by `sas plan` to render the chain on stdout.
export { printPrerequisiteChain };
