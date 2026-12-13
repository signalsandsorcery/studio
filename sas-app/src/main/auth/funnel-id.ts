/**
 * Funnel ID — anonymous correlation key for the signup funnel.
 *
 * Generated either by the marketing site (signalsandsorcery.com) when the
 * user clicks Download, or by the app itself on first sign-in attempt if the
 * cross-surface hop didn't survive. Persisted via electron-store so the same
 * ID is reused across retries within a single install.
 *
 * The ID is intentionally non-PII: it's a v4 UUID with no link back to any
 * personal information until the gateway joins it to a `users.id` row at the
 * `/v1/me` upsert moment.
 */
import Store from 'electron-store';
import { v4 as uuidv4 } from 'uuid';

const STORAGE_KEY = 'auth.funnelId';

// Use the default electron-store location. Sharing one Store instance with
// other modules is fine — keys are namespaced by the dotted path.
/** Importing this module must not open settings; preserve one store per module on first use. */
let store: Store | undefined;
function getStore(): Store {
  if (!store) store = new Store();
  return store;
}

/**
 * Get the persisted funnel_id, or null if none has been generated yet.
 */
export function getFunnelId(): string | null {
  const value = getStore().get(STORAGE_KEY);
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Get the existing funnel_id, or generate and persist one if missing.
 *
 * Call this from `startOAuthFlow()` so retries within the same install
 * reuse the same ID and the gateway sees a single funnel per signup
 * attempt instead of one per OAuth retry.
 */
export function getOrCreateFunnelId(): string {
  const existing = getFunnelId();
  if (existing) return existing;

  const fresh = uuidv4();
  getStore().set(STORAGE_KEY, fresh);
  return fresh;
}

/**
 * Clear the persisted funnel_id. Used by tests; not currently called from
 * production code (we want the ID to outlive logout so a re-login by the
 * same person still threads through to /v1/me as `user_returning`).
 */
export function clearFunnelId(): void {
  getStore().delete(STORAGE_KEY);
}
