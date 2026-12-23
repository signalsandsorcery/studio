/** What the user reads when saved work cannot be read or written. */

export const STORAGE_FULL = "Your browser's storage is full. Your last change was not saved.";
export const STORAGE_BLOCKED = "Your browser doesn't let this page save. Your last change was not saved. Allow site data for this page, then reload it.";
export const PROJECT_UNREADABLE = "This project can't be read, so your change was not saved. Its data was left as it is.";

/** A storage fault in the user's words; anything else keeps its own message, or its name when it has none. */
export function storageErrorWords(error: unknown): string {
  const { name, message } = (error && typeof error === 'object' ? error : {}) as { name?: unknown; message?: unknown };
  if (/QuotaExceeded|QUOTA_REACHED/.test(`${name} ${message ?? error}`)) return STORAGE_FULL;
  if (name === 'SecurityError') return STORAGE_BLOCKED;
  const own = [message, name].find((text) => typeof text === 'string' && text.trim().length > 0);
  return typeof own === 'string' ? own : String(error);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Shows a refused write whose reason is one of those above: the control that asked may show nothing itself. */
export function tellRefusedWrite(reason: unknown): void {
  if (reason !== STORAGE_FULL && reason !== STORAGE_BLOCKED && reason !== PROJECT_UNREADABLE) return;
  window.dispatchEvent(new CustomEvent('sas:plugin-toast', {
    detail: { pluginId: 'studio', type: 'error', title: 'Not saved', message: reason },
  }));
}
