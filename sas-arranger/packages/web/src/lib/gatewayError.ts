/**
 * A refused gateway request, and how its body reads (pure, so it is tested).
 * The gateway's refusals are FastAPI envelopes — `{"detail": "…"}` or
 * `{"detail": {"error": …, "message": …}}` (the public share's 404 is
 * `{"detail": {"error": "share_not_found"}}`) — and the rate limiter's 429 is
 * slowapi's own `{"error": "Rate limit exceeded: 30 per 1 minute"}`.
 */
export class GatewayError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** The structured `detail` of a gateway refusal (e.g. the sync API's stale_head fields), when there is one. */
    public readonly detail: unknown = null
  ) {
    super(message);
  }
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** The structured `detail` of a refusal body, or null. */
export function parsedDetail(text: string): unknown {
  return (parse(text) as { detail?: unknown } | null)?.detail ?? null;
}

/**
 * The human sentence in a refusal body — so the UI shows "'Club' still holds
 * 2 projects." rather than a wall of JSON: `detail` when it is text, else
 * its `message`, else its `error` code; slowapi's top-level `error`; and the
 * raw text for anything unstructured.
 */
export function readableDetail(text: string): string {
  const body = parse(text) as { detail?: unknown; error?: unknown } | null;
  const detail = body?.detail;
  if (typeof detail === 'string') return detail;
  const fields = detail as { message?: unknown; error?: unknown } | null | undefined;
  if (typeof fields?.message === 'string') return fields.message;
  if (typeof fields?.error === 'string') return fields.error;
  if (typeof body?.error === 'string') return body.error;
  return text.slice(0, 400);
}

/** A refusal from a Response's status and body text. */
export function gatewayErrorOf(status: number, text: string): GatewayError {
  return new GatewayError(status, readableDetail(text), parsedDetail(text));
}
