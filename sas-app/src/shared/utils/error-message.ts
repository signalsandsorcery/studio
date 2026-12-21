/**
 * Pure zero-Node error-to-message helper shared across Electron main services
 * and Web Lab browser shims/caches.
 */

export function toErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
