/**
 * S-496 (S-488 app half; doc 12 §8.2): the gateway's plan-limit refusals. `POST /v1/arranger/bundles` answers 429
 * with `detail: {error: "arranger_project_limit_exceeded", message, limit}` when a push would create a cloud project
 * past the plan's limit (`sas-gateway` `bundle_service.py` `get_or_create_project`), and 429 with a quota detail when
 * stem storage is spent. A rate limit has no such detail. Pure.
 */

export interface ArrangerLimitDetail {
  error: string;
  message: string | null;
  limit: number | null;
}

/** The 429 body's `detail` when it names a plan limit (`bundle_service.py` `get_or_create_project`), else null. */
export function parseArrangerLimit(body: string): ArrangerLimitDetail | null {
  try {
    const parsed: unknown = JSON.parse(body);
    const detail = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>).detail : undefined;
    if (typeof detail !== 'object' || detail === null) return null;
    const d = detail as Record<string, unknown>;
    if (typeof d.error !== 'string' || !/limit|quota/i.test(d.error)) return null;
    return { error: d.error, message: typeof d.message === 'string' ? d.message : null, limit: typeof d.limit === 'number' ? d.limit : null };
  } catch {
    return null;
  }
}
