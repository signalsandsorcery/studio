/**
 * The one refusal for a feature Web Studio does not have (D-1000: one owner). Every shim method that cannot do its
 * work on Web answers with it, so the caller gets a code it can branch on and words it can show, never a bare
 * `{ success: false }` that reaches the musician as "Unknown error".
 */
export const UNSUPPORTED_ON_WEB = 'UNSUPPORTED_ON_WEB';

export interface UnsupportedOnWeb {
  success: false;
  unsupported: true;
  errorCode: typeof UNSUPPORTED_ON_WEB;
  /** What the musician asked for, in words ("WAV export"). */
  feature: string;
  /** The sentence to show. */
  error: string;
}

/** The refusal's words for `feature`. */
export function unsupportedOnWebMessage(feature: string): string {
  return `${feature}: not available in Web Studio. Use the desktop app.`;
}

/** The refusal for `feature`, as a value. */
export function unsupportedOnWebResult(feature: string): UnsupportedOnWeb {
  return { success: false, unsupported: true, errorCode: UNSUPPORTED_ON_WEB, feature, error: unsupportedOnWebMessage(feature) };
}

/** A shim method that refuses `feature` (it takes and ignores any arguments). */
export function unsupportedOnWeb(feature: string): (...args: unknown[]) => Promise<UnsupportedOnWeb> {
  return async (): Promise<UnsupportedOnWeb> => unsupportedOnWebResult(feature);
}

/** Whether a result is this refusal. */
export function isUnsupportedOnWeb(result: unknown): result is UnsupportedOnWeb {
  return typeof result === 'object' && result !== null && (result as { errorCode?: unknown }).errorCode === UNSUPPORTED_ON_WEB;
}
