/**
 * Plugin Utilities
 *
 * Safe name-based plugin lookup to avoid fragile index-based identification.
 * Plugins in an FX chain can be reordered, so relying on hardcoded indices
 * is dangerous. These utilities provide name-based lookup with proper error handling.
 */

import type { PluginInfo, BridgeResult } from './bridge-interface';

/**
 * Result of a plugin search operation
 */
export interface PluginSearchResult {
  found: boolean;
  pluginIndex: number;
  pluginInfo?: PluginInfo;
  error?: string;
  /**
   * True when the plugin list itself could not be read (S-037): "not found"
   * is then UNKNOWN, never "absent". Callers must not load a plugin on it.
   */
  readFailed?: boolean;
  /** The failed read's engine error code (e.g. RPC_TIMEOUT), when `readFailed` (S-040). */
  errorCode?: string;
}

/**
 * Find a plugin by name in a plugin list.
 * Uses exact match first, then case-insensitive partial match as fallback.
 *
 * @param plugins - Plugin list from getPluginList()
 * @param targetName - Plugin name to search for (e.g., 'Surge XT')
 * @returns PluginSearchResult with index if found, or error message if not
 */
export function findPluginByName(
  plugins: PluginInfo[],
  targetName: string
): PluginSearchResult {
  if (!plugins || plugins.length === 0) {
    return {
      found: false,
      pluginIndex: -1,
      error: `No plugins loaded on track`
    };
  }

  // Exact match first (case-sensitive)
  for (let i = 0; i < plugins.length; i++) {
    if (plugins[i].name === targetName) {
      return { found: true, pluginIndex: i, pluginInfo: plugins[i] };
    }
  }

  // Partial match (case-insensitive) as fallback
  const lowerTarget = targetName.toLowerCase();
  for (let i = 0; i < plugins.length; i++) {
    if (plugins[i].name.toLowerCase().includes(lowerTarget)) {
      return { found: true, pluginIndex: i, pluginInfo: plugins[i] };
    }
  }

  // Not found - generate helpful error message
  const availablePlugins = plugins.map(p => `"${p.name}"`).join(', ');
  return {
    found: false,
    pluginIndex: -1,
    error: `Plugin '${targetName}' not found. Available plugins: [${availablePlugins}]`
  };
}

/**
 * Plugin-name fragments that identify a built-in utility plugin (volume,
 * pan, level/meter) rather than the track's instrument. Kept in ONE place
 * so "which plugin is the instrument?" is answered identically by the
 * engine-side editor-open path (PluginHost.showInstrumentEditor), the
 * preset-history apply, and the agent-tool sound apply. Diverging copies of
 * this list were how preset history silently targeted the wrong plugin.
 */
const UTILITY_PLUGIN_NAME_FRAGMENTS = ['Volume', 'Pan', 'Level'] as const;

/** True when a plugin is a built-in volume/pan/level utility, not an instrument. */
export function isUtilityPlugin(name: string): boolean {
  return UTILITY_PLUGIN_NAME_FRAGMENTS.some((fragment) => name.includes(fragment));
}

/**
 * Find a track's INSTRUMENT plugin — the first non-utility plugin in the
 * chain (Surge XT for default synth tracks, or a third-party VST3 like
 * u-he Diva when the user picked a custom instrument). This is what preset
 * history and sound-apply must target; hardcoding 'Surge XT' silently
 * no-ops (or worse, loads a second Surge XT) on third-party-instrument
 * tracks.
 */
export function findInstrumentPlugin(plugins: PluginInfo[]): PluginSearchResult {
  if (!plugins || plugins.length === 0) {
    return { found: false, pluginIndex: -1, error: 'No plugins loaded on track' };
  }
  for (let i = 0; i < plugins.length; i++) {
    if (!isUtilityPlugin(plugins[i].name)) {
      return { found: true, pluginIndex: i, pluginInfo: plugins[i] };
    }
  }
  const availablePlugins = plugins.map((p) => `"${p.name}"`).join(', ');
  return {
    found: false,
    pluginIndex: -1,
    error: `No instrument plugin found (only utilities present): [${availablePlugins}]`,
  };
}

/**
 * Interface for engine with getPluginList capability
 */
interface PluginListEngine {
  getPluginList(trackId: string, opts?: { timeoutMs?: number }): Promise<BridgeResult<PluginInfo[]>>;
}

/** Optional read budget (S-040: the single longer retry of a timed-out read). */
export interface PluginListReadOptions {
  timeoutMs?: number;
}

/**
 * Safely get a plugin index by name from the audio engine.
 * This is the main entry point for safe plugin lookups.
 *
 * @param engine - Engine with getPluginList capability
 * @param trackId - Track ID to query
 * @param pluginName - Plugin name to search for
 * @returns PluginSearchResult with index if found
 */
export async function getPluginIndexSafe(
  engine: PluginListEngine,
  trackId: string,
  pluginName: string,
  opts?: PluginListReadOptions
): Promise<PluginSearchResult> {
  const pluginListResult = opts ? await engine.getPluginList(trackId, opts) : await engine.getPluginList(trackId);

  if (!pluginListResult.ok || !pluginListResult.data) {
    return {
      found: false,
      pluginIndex: -1,
      error: `Failed to get plugin list for track ${trackId}: ${pluginListResult.error || 'Unknown error'}`,
      readFailed: true,
      ...(pluginListResult.errorCode ? { errorCode: pluginListResult.errorCode } : {}),
    };
  }

  return findPluginByName(pluginListResult.data, pluginName);
}

/**
 * Safely resolve a track's instrument plugin index from the engine. Returns
 * the first non-utility plugin (Surge XT, Diva, …) so preset-state apply
 * targets whatever instrument the track actually carries.
 */
export async function getInstrumentPluginIndexSafe(
  engine: PluginListEngine,
  trackId: string,
  opts?: PluginListReadOptions
): Promise<PluginSearchResult> {
  const pluginListResult = opts ? await engine.getPluginList(trackId, opts) : await engine.getPluginList(trackId);

  if (!pluginListResult.ok || !pluginListResult.data) {
    return {
      found: false,
      pluginIndex: -1,
      error: `Failed to get plugin list for track ${trackId}: ${pluginListResult.error || 'Unknown error'}`,
      readFailed: true,
      ...(pluginListResult.errorCode ? { errorCode: pluginListResult.errorCode } : {}),
    };
  }

  return findInstrumentPlugin(pluginListResult.data);
}

/**
 * Validate that a plugin index is within bounds of the plugin list.
 * Use this before performing any plugin operation with an index.
 *
 * @param plugins - Plugin list from getPluginList()
 * @param pluginIndex - Index to validate
 * @returns Error message if invalid, undefined if valid
 */
export function validatePluginIndex(
  plugins: PluginInfo[],
  pluginIndex: number
): string | undefined {
  if (!plugins || plugins.length === 0) {
    return 'No plugins loaded on track';
  }

  if (pluginIndex < 0 || pluginIndex >= plugins.length) {
    const availablePlugins = plugins.map((p, i) => `${i}: "${p.name}"`).join(', ');
    return `Plugin index ${pluginIndex} out of range (0-${plugins.length - 1}). Available: [${availablePlugins}]`;
  }

  return undefined;
}
