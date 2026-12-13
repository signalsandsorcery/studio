/**
 * S-468 (L5 doc 12 H3/H6): "this engine does not serve that method", decided by errorCode, never by
 * the human message.
 *  - METHOD_NOT_FOUND: JSON-RPC -32601 with no typed code (engineErrorResult), i.e. the running
 *    binary predates the method.
 *  - NOT_AVAILABLE: a typed refusal for a method the engine knows but cannot serve here (the
 *    arrangement family already uses it; the Rust core answers its early-stage methods with it).
 * Both are permanent for the life of the connection: retrying cannot help.
 */
import { METHOD_NOT_FOUND, type BridgeResult } from './bridge-interface';

export const NOT_AVAILABLE = 'NOT_AVAILABLE';

export const FEATURE_ABSENT_CODES: ReadonlySet<string> = new Set<string>([METHOD_NOT_FOUND, NOT_AVAILABLE]);

/** True when a failed engine result says the method is not served by this engine. */
export function isEngineFeatureAbsent(result: BridgeResult<unknown> | null | undefined): boolean {
  return !!result && !result.ok && typeof result.errorCode === 'string' && FEATURE_ABSENT_CODES.has(result.errorCode);
}
