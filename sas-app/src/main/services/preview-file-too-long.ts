/**
 * S-512 (D-384, Steve: "Accept, clear message (Recommended)"): the engine core keeps a preview / deck file resident
 * up to a decoded cap (32 MiB, the core's `LOAD_MAX_DECODED`). A longer file is refused BY NAME: `preview.loadFile`
 * and `performanceDeck.loadFile` answer `{success: false, errorMessage, errorCode: 'FILE_TOO_LONG_FOR_PREVIEW',
 * decodedBytes, limit}` (lab commit 7136825). The C++ engine never sends that code, so with the core flag off every
 * caller behaves exactly as before.
 *
 * The samples panel (PluginHost.previewSample) and the agent's `sample_preview` tool show Steve's sentence for it.
 */

/** The core's error code for a player file over its decoded cap. */
export const FILE_TOO_LONG_FOR_PREVIEW = 'FILE_TOO_LONG_FOR_PREVIEW';

/** What the user (and the agent) is told. Steve's words via D-384; the sample is untouched in the project. */
export const PREVIEW_TOO_LONG_MESSAGE =
  'This sample is too long to preview (over about 87 seconds). It still plays in your project.';

/** The size facts the core sends with the refusal, when it sends them. */
export interface PreviewTooLong {
  decodedBytes?: number;
  limit?: number;
}

interface LoadAnswer {
  ok: boolean;
  data?: unknown;
  error?: string;
  errorCode?: string;
  details?: unknown;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/**
 * The refusal, when this load answer is the core's "too long to preview"; else null. Read from the answer's result
 * (the core's shape: a success:false result carrying `errorCode`) and, defensively, from an RPC error's
 * `errorCode` / `details` (should a later core send it as an error instead).
 */
export function previewTooLong(answer: LoadAnswer | null | undefined): PreviewTooLong | null {
  if (!answer) return null;
  const data = (answer.data ?? null) as Record<string, unknown> | null;
  if (data && typeof data === 'object' && data.errorCode === FILE_TOO_LONG_FOR_PREVIEW) {
    return { decodedBytes: num(data.decodedBytes), limit: num(data.limit) };
  }
  if (answer.errorCode === FILE_TOO_LONG_FOR_PREVIEW) {
    const d = (answer.details ?? null) as Record<string, unknown> | null;
    return { decodedBytes: num(d?.decodedBytes), limit: num(d?.limit) };
  }
  return null;
}
