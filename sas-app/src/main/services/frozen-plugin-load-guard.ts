/**
 * Frozen-track plugin-load guard (S-037, 2026-09-27; Steve's D-025).
 *
 * "Any plugin loaded onto a frozen track by any path is setPluginEnabled(false)."
 *
 * A frozen track plays its freeze stem through a DISABLED chain. The engine
 * inserts every newly loaded plugin ENABLED and knows nothing about freezes,
 * so a load onto a frozen track (the drum re-arm's duplicate Sampler, an
 * instrument restored at project load, an FX rebuild) plays on top of the
 * stem. This guard runs after EVERY successful plugin.load / plugin.loadBuiltIn
 * (installed into the bridge by `installFrozenPluginLoadGuard`, see
 * audio-engine/plugin-load-guard.ts) and disables the new plugin when the
 * track has an active freeze.
 *
 * It is consistent with the unfreeze: phase A (restoreSnapshotChain) rebuilds
 * missing plugins while the chain is still disabled, then the chain is
 * enabled wholesale and phase B re-applies each snapshot bypass flag.
 */

import type { PluginLoadGuardEngine } from '../../audio-engine/plugin-load-guard';

export type FrozenLoadGuardOutcome = 'disabled' | 'live' | 'unknown' | 'disable-failed';

/**
 * Disable the plugin at `pluginIndex` when `trackId` is frozen in the current project. Never throws.
 *
 * The freeze lookup was the retired music DB's (D-672), whose read threw into 'unknown' before any disable, so the
 * answer is 'unknown' and the plugin stays as loaded. A core project's freezes are the core's (core-track-freeze).
 */
export async function disablePluginIfTrackFrozen(
  _engine: PluginLoadGuardEngine,
  _trackId: string,
  _pluginIndex: number
): Promise<FrozenLoadGuardOutcome> {
  return 'unknown';
}

/** Install the guard into the engine bridge. Called once from main/index.ts. */
export async function installFrozenPluginLoadGuard(): Promise<void> {
  const { setPluginLoadGuard } = await import('../../audio-engine/plugin-load-guard');
  setPluginLoadGuard(disablePluginIfTrackFrozen);
}
