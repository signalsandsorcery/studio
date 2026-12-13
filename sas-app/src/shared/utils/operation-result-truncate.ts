/**
 * Envelope-aware truncation for OperationResult-shaped strings fed back
 * to an LLM agent.
 *
 * Canonical location for the algorithm that previously lived inline in
 * `sas-chat-plugin/src/agent-loop.ts`. Surfaced here so any consumer
 * that needs to bound context-window usage on a tool result — the
 * chat-plugin's `AgentLoop`, an MCP tool that hands tool output back to
 * a model, a debug renderer — can call the same logic.
 *
 * Original trimming behavior is retained, with an oversized failure receipt fallback:
 *   - Preserves `success`, `error`, `remediation`, `clarification`,
 *     `nextSteps`, `suggestion` verbatim — those are load-bearing for
 *     agent recovery.
 *   - Trims bulky `changes.*` arrays (availableScenes, options,
 *     rows, etc.) to MAX_CANDIDATE_ITEMS / MAX_DB_ROWS with a "+N
 *     more" sentinel so the agent knows how to fetch the rest.
 *   - Compacts oversized typed input_set_latency durability failures into bounded JSON.
 *   - Falls back to head/tail slicing only when other envelopes are still
 *     over LLM_OUTPUT_CAP after structured trimming, or when the
 *     payload isn't a recognisable OperationResult.
 *
 * Resolves C-4 in `docs/chat-cli-architecture.md`.
 */

/** Cap CLI output fed back to the LLM. */
export const LLM_OUTPUT_CAP = 4_000;
/** Head/tail sizes for the fallback slicer. */
export const LLM_OUTPUT_HEAD = 2_400;
export const LLM_OUTPUT_TAIL = 1_200;

/** Max items to keep verbatim in a candidate list (availableScenes etc.). */
export const MAX_CANDIDATE_ITEMS = 12;
/** Max rows to keep verbatim from a db_query result. */
export const MAX_DB_ROWS = 20;
/** Max length for arbitrary string fields in `changes` before we summarize. */
export const MAX_CHANGES_STRING_LEN = 500;

interface OperationResultLike {
  success?: unknown;
  changes?: Record<string, unknown>;
  [key: string]: unknown;
}

function looksLikeOperationResult(parsed: unknown): parsed is OperationResultLike {
  return (
    typeof parsed === 'object' &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    'success' in (parsed as Record<string, unknown>)
  );
}

/** Trim a candidate item to its identifying fields. Drops timestamps, plugin
 *  parameter blobs, and other bulk that the agent doesn't need to disambiguate. */
function trimCandidate(item: unknown): unknown {
  if (typeof item !== 'object' || item === null) return item;
  const src = item as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of [
    'id', 'name', 'displayName', 'role', 'genre', 'key', 'lengthBars',
    'sceneId', 'engineTrackId',
  ]) {
    if (key in src) out[key] = src[key];
  }
  return Object.keys(out).length > 0 ? out : item;
}

/** Fields inside `changes` whose contents must survive intact. */
const CHANGES_PRESERVE = new Set([
  'availableScenes', 'availableTracks', 'availableTransitions', 'options',
  'rows', 'rowCount', 'columns', 'truncated',
  'sceneId', 'trackId', 'transitionId', 'projectId', 'engineTrackId', 'jobId',
  'count', 'total', 'name', 'displayName', 'role', 'status',
]);

/** Trim bulky `changes` sub-arrays in place, returning a new shallow copy. */
function trimChanges(changes: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...changes };

  for (const key of ['availableScenes', 'availableTracks', 'availableTransitions', 'options']) {
    const v = out[key];
    if (Array.isArray(v) && v.length > 0) {
      const trimmed = v.slice(0, MAX_CANDIDATE_ITEMS).map(trimCandidate);
      out[key] = v.length > MAX_CANDIDATE_ITEMS
        ? [...trimmed, `[+${v.length - MAX_CANDIDATE_ITEMS} more — call sas_inspect_project or project_document_read for the full list]`]
        : trimmed;
    }
  }

  if (Array.isArray(out.rows) && (out.rows as unknown[]).length > MAX_DB_ROWS) {
    const rows = out.rows as unknown[];
    out.rows = [...rows.slice(0, MAX_DB_ROWS), `[+${rows.length - MAX_DB_ROWS} more rows — add LIMIT or refine the WHERE clause]`];
    out.truncated = true;
  }

  for (const key of Object.keys(out)) {
    if (CHANGES_PRESERVE.has(key)) continue;
    const v = out[key];
    if (typeof v === 'string' && v.length > MAX_CHANGES_STRING_LEN) {
      out[key] = `[${v.length} chars omitted from changes.${key} — call the relevant inspect_* tool if you need it]`;
    }
  }

  return out;
}

/**
 * Truncate a string for LLM consumption, preserving OperationResult
 * envelope structure when present.
 */
export function truncateForLLM(s: string): string {
  if (typeof s !== 'string') return s;
  if (s.length <= LLM_OUTPUT_CAP) return s;

  try {
    const parsed: unknown = JSON.parse(s);
    if (looksLikeOperationResult(parsed)) {
      const trimmed: OperationResultLike = { ...parsed };
      if (trimmed.changes && typeof trimmed.changes === 'object' && !Array.isArray(trimmed.changes)) {
        trimmed.changes = trimChanges(trimmed.changes as Record<string, unknown>);
      }
      const re = JSON.stringify(trimmed);
      if (re.length <= LLM_OUTPUT_CAP) return re;
      return compactFailure(parsed) ?? headTail(re);
    }
  } catch {
    // not JSON, fall through
  }

  return headTail(s);
}

/** Last-resort latency durability receipt; other tools retain their existing fallback. Budgets count JSON escaping, not source characters. */
function compactFailure(parsed: OperationResultLike): string | undefined {
  const wrapped = parsed.success === true && looksLikeOperationResult(parsed.data) && parsed.data.success === false;
  const failed = wrapped ? parsed.data as OperationResultLike : parsed;
  if (failed.success !== false || failed.action !== 'input_set_latency') return undefined;
  const text = (value: unknown, budget: number): string | undefined => {
    if (typeof value !== 'string') return undefined;
    if (JSON.stringify(value).length <= budget) return value;
    const marker = ' [diagnostic omitted]';
    let lo = 0; let hi = value.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (JSON.stringify(value.slice(0, mid) + marker).length <= budget) lo = mid;
      else hi = mid - 1;
    }
    return value.slice(0, lo) + marker;
  };
  const record = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const details = record(failed.errorDetails);
  const typedFact = (value: unknown): boolean | 'unknown' | undefined =>
    typeof value === 'boolean' || value === 'unknown' ? value : undefined;
  if (typedFact(details.applied) === undefined || typedFact(details.persisted) === undefined) return undefined;
  const remediation = record(failed.remediation);
  const durability = details.persisted === 'unknown' ? 'The durable outcome is unknown. '
    : details.persisted === true ? 'The original write was durably acknowledged. ' : '';
  const result = {
    success: false, action: text(failed.action, 200), error: text(failed.error, 300),
    message: text(failed.message, 300), diagnosticsOmitted: true,
    errorDetails: {
      applied: typedFact(details.applied), persisted: typedFact(details.persisted),
      reason: text(details.reason, 300), phase: text(details.phase, 160),
    },
    remediation: {
      category: text(remediation.category, 160), retryable: false,
      reason: text(remediation.reason, 300),
      fix: durability + 'Do not replay or roll back automatically. ' + (text(remediation.fix, 600) ?? ''),
    },
  };
  // Each variable string is budgeted above; allowlisting also drops bulky or executable next steps.
  return JSON.stringify(wrapped ? { success: parsed.success, data: result, diagnosticsOmitted: true } : result);
}

function headTail(s: string): string {
  const head = s.slice(0, LLM_OUTPUT_HEAD);
  const tail = s.slice(-LLM_OUTPUT_TAIL);
  const omitted = s.length - head.length - tail.length;
  return `${head}\n\n[... ${omitted} chars truncated ...]\n\n${tail}`;
}
