/**
 * Plugin panel-order persistence: the user's panel order (Settings → Plugins, panel_reorder), in the app's settings
 * store under `pluginPanels.order` (plugin id → 0-based position). A plugin with no entry keeps its registration
 * default; an entry exists only once the user has reordered panels.
 *
 * The order used to live in the legacy music DB's `plugin_panel_order` table. That DB is retired (D-672), so the order
 * was lost on every restart. Writes now throw (the caller reports the failure); a failed read is logged and falls back.
 */
import { appSettings, readPluginMap, type SettingsHandle } from './plugin-settings-handle';

export const PLUGIN_ORDER_KEY = 'pluginPanels.order';

/** The persisted 0-based position for `pluginId`, or null when the user never reordered. */
export function getPersistedSortOrder(pluginId: string, settings: SettingsHandle = appSettings()): number | null {
  try {
    const value = readPluginMap(settings, PLUGIN_ORDER_KEY)[pluginId];
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
  } catch (err: unknown) {
    console.error(`[PluginSortOrderStore] Could not read the saved panel position for ${pluginId}; using its default:`, err);
    return null;
  }
}

/** Persist one panel's position (throws if the settings store cannot be written). */
export function setPersistedSortOrder(pluginId: string, sortOrder: number, settings: SettingsHandle = appSettings()): void {
  settings.set(PLUGIN_ORDER_KEY, { ...readPluginMap(settings, PLUGIN_ORDER_KEY), [pluginId]: sortOrder });
}
