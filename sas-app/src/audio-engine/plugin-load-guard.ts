/**
 * Post-load plugin guard hook (S-037, 2026-09-27).
 *
 * `plugin.load` / `plugin.loadBuiltIn` insert the new instance ENABLED, and
 * the engine is freeze-unaware (PluginManager::loadBuiltInPlugin). A frozen
 * track plays its stem through a DISABLED chain, so any plugin that lands on
 * it enabled plays on top of the stem: the yapyap clap doubled that way on
 * 2026-09-26 (a drum re-arm created a second, enabled Sampler).
 *
 * Steve (D-025): "Any plugin loaded onto a frozen track by any path is
 * setPluginEnabled(false)". The bridge cannot know what is frozen (that is
 * app DB state), so it exposes this one hook: after every successful load,
 * EngineClient awaits the installed guard with the new plugin's chain
 * index. The main process installs the freeze-aware guard at startup
 * (`frozen-plugin-load-guard.ts`); tests and headless runs leave it unset.
 *
 * The guard never fails a load: its errors are logged and swallowed.
 */

import type { BridgeResult } from './bridge-interface';

/** The engine surface a guard may use. EngineClient satisfies it structurally. */
export interface PluginLoadGuardEngine {
  setPluginEnabled(trackId: string, pluginIndex: number, enabled: boolean): Promise<BridgeResult<void>>;
}

export type PluginLoadGuard = (
  engine: PluginLoadGuardEngine,
  trackId: string,
  pluginIndex: number
) => Promise<unknown>;

let installedGuard: PluginLoadGuard | null = null;

/** Install (or clear, with null) the post-load guard. */
export function setPluginLoadGuard(guard: PluginLoadGuard | null): void {
  installedGuard = guard;
}

/** True when a guard is installed (diagnostics / tests). */
export function hasPluginLoadGuard(): boolean {
  return installedGuard !== null;
}

/**
 * Run the installed guard for a plugin that just loaded at `pluginIndex`.
 * A no-op without a guard. Never throws.
 */
export async function runPluginLoadGuard(
  engine: PluginLoadGuardEngine,
  trackId: string,
  pluginIndex: number
): Promise<void> {
  const guard = installedGuard;
  if (!guard) return;
  try {
    await guard(engine, trackId, pluginIndex);
  } catch (err: unknown) {
    console.warn(
      `[PluginLoadGuard] guard failed for track ${trackId} slot ${pluginIndex} (load kept):`,
      err instanceof Error ? err.message : err
    );
  }
}
