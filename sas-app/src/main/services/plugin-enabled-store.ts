/**
 * Plugin enabled-state persistence: the user's on/off choice for each panel plugin, in the app's settings store under
 * `pluginPanels.enabled` (plugin id → boolean). A plugin with no entry uses its registration default (built-ins:
 * `defaultEnabled` in src/plugins/index.ts; loaded plugins: on).
 *
 * The choice used to live in the legacy music DB's `plugins` table. That DB is retired (D-672): every read threw and
 * every write was swallowed, so a panel the user turned on was off again at the next launch. Writes now throw (the
 * caller reports the failure); a read that fails is logged and falls back to the default, so startup never stops.
 */
import { appSettings, readPluginMap, type SettingsHandle } from './plugin-settings-handle';

export const PLUGIN_ENABLED_KEY = 'pluginPanels.enabled';

/** The persisted choice for `pluginId`, or null when the user never chose (use the default). */
export function getPersistedEnabled(pluginId: string, settings: SettingsHandle = appSettings()): boolean | null {
  try {
    const value = readPluginMap(settings, PLUGIN_ENABLED_KEY)[pluginId];
    return typeof value === 'boolean' ? value : null;
  } catch (err: unknown) {
    console.error(`[PluginEnabledStore] Could not read the saved on/off choice for ${pluginId}; using its default:`, err);
    return null;
  }
}

/** Persist the user's choice (throws if the settings store cannot be written). */
export function setPersistedEnabled(pluginId: string, enabled: boolean, settings: SettingsHandle = appSettings()): void {
  settings.set(PLUGIN_ENABLED_KEY, { ...readPluginMap(settings, PLUGIN_ENABLED_KEY), [pluginId]: enabled });
}
