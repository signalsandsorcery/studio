/**
 * The settings store (electron-store's config.json, initialised before plugins register) as the plugin panels'
 * persistence: the user's per-panel choices, kept as one object per key (plugin id → value) so ids with `/` and `@`
 * are values, never key paths. A test passes its own handle.
 */

export interface SettingsHandle {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export function appSettings(): SettingsHandle {
  // Required here, not at the top: these stores sit on the plugin host's import chain, and loading electron-store
  // there pulls it (and its fs read of the Electron path) into every suite that imports the host.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { store } = require('../config-store') as typeof import('../config-store');
  return store as unknown as SettingsHandle;
}

/** The object stored at `key` (plugin id → value), or {} when there is none yet. */
export function readPluginMap(settings: SettingsHandle, key: string): Record<string, unknown> {
  const value = settings.get(key);
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
