/**
 * Post-save durable-blob refresh registry (S-023 / D-013, 2026-09-26).
 *
 * A patch dialed in a plugin's OWN editor never passes through the app. The
 * engine persists it in the edit file at the next save, but the app's durable
 * FX blobs (per-track external FX, panel-bus FX) only learn about it when
 * something re-reads the plugin. So opening a native FX editor registers a
 * refresh here, and every successful project save runs the registered
 * refreshes. The blob then tracks the engine's actual state at the same
 * points where the edit file is written.
 *
 * Entries stay registered for the rest of the project session (the editor may
 * stay open across several saves). They are dropped on project switch.
 *
 * LEAF module: no engine or electron imports, so debounced-project-save can
 * check `hasPostSaveBlobRefreshes()` without loading the FX services.
 */

type RefreshFn = () => Promise<void>;

interface Entry {
  projectId: string;
  refresh: RefreshFn;
}

const entries = new Map<string, Entry>();
let running = false;

/** Register (or replace) a refresh under a stable key, e.g. `track-fx:<engineTrackId>`. */
export function registerPostSaveBlobRefresh(key: string, projectId: string, refresh: RefreshFn): void {
  entries.set(key, { projectId, refresh });
}

export function hasPostSaveBlobRefreshes(): boolean {
  return entries.size > 0;
}

/** Drop every entry that belongs to another project (called on switch). */
export function clearPostSaveBlobRefreshes(keepProjectId?: string | null): void {
  for (const [key, entry] of entries) {
    if (!keepProjectId || entry.projectId !== keepProjectId) entries.delete(key);
  }
}

/**
 * Run the registered refreshes for `currentProjectId`. Entries of other
 * projects are dropped. Never throws. Per-entry failures are logged and
 * isolated. Re-entrancy guarded: a save landing mid-run is skipped.
 */
export async function runPostSaveBlobRefreshes(currentProjectId: string | null): Promise<number> {
  if (running || entries.size === 0) return 0;
  running = true;
  let ran = 0;
  try {
    for (const [key, entry] of [...entries]) {
      if (!currentProjectId || entry.projectId !== currentProjectId) {
        entries.delete(key);
        continue;
      }
      try {
        await entry.refresh();
        ran += 1;
      } catch (err: unknown) {
        console.warn(`[PostSaveBlobRefresh] ${key} failed:`, err instanceof Error ? err.message : err);
      }
    }
  } finally {
    running = false;
  }
  return ran;
}

/** Test hook. */
export function __resetPostSaveBlobRefreshesForTesting(): void {
  entries.clear();
  running = false;
}
