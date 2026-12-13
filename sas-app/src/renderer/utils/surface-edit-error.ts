/**
 * Toast routing for transition-edit IPC failures.
 *
 * The IPC handlers return `{ success: false, error: "..." }` rather than
 * throwing — but if the renderer just `console.error`s the failure,
 * users silently lose edits. This helper inspects the error message and
 * picks the right toast variant:
 *
 *   - "Concurrent edit detected" → warning toast ("Edit conflict —
 *     refreshed, please try again"). Common when an MCP tool or another
 *     editor pane writes while the user is dragging a slider; the
 *     refresh-and-retry path usually recovers without the user
 *     intervening, but they need to know to redo the in-flight slider
 *     change.
 *   - Anything else → error toast labeled with the operation name
 *     (e.g. "Could not set drum crossfade").
 *   - `success: true` → no-op.
 *
 * Pure function so it's testable without mounting a React tree. The
 * concrete `toast` interface matches `window.toast` (warning + error +
 * info methods) so the helper drops cleanly into renderer components.
 */

export interface ToastInterface {
  warning: (title: string, message?: string) => void;
  error: (title: string, message?: string) => void;
  info?: (title: string, message?: string) => void;
}

export interface EditIpcResult {
  success: boolean;
  error?: string;
}

export function surfaceEditError(
  operation: string,
  result: EditIpcResult,
  toast: ToastInterface | undefined,
): void {
  if (result.success) return;
  const err = result.error ?? 'Unknown error';
  console.error(`[surfaceEditError] ${operation} failed:`, err);
  if (!toast) return;
  if (/concurrent edit/i.test(err)) {
    toast.warning(
      'Edit conflict',
      'Another change landed first. Refreshed — please try again.',
    );
  } else {
    toast.error(`Could not ${operation}`, err);
  }
}
