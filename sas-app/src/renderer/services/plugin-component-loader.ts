/**
 * Plugin Component Loader
 *
 * Dynamically loads external plugin UMD bundles via the sas-plugin:// protocol.
 * Plugin bundles register their React component on a window global
 * named `SASPlugin_<sanitized_id>`.
 *
 * Example: Plugin "@user/my-plugin" registers as window.SASPlugin_user__my_plugin
 */

import type { ComponentType } from 'react';
import type { PluginUIProps } from '../../shared/types/plugin-sdk.types';

/** Cache of loaded plugin components to avoid re-loading */
const componentCache = new Map<string, ComponentType<PluginUIProps>>();

/** Set of plugin IDs currently being loaded (prevents duplicate loads) */
const loadingPlugins = new Set<string>();

/**
 * Sanitize a plugin ID to a valid JS identifier for the UMD global name.
 * "@user/my-plugin" → "user__my_plugin"
 */
export function sanitizePluginId(pluginId: string): string {
  return pluginId
    .replace(/^@/, '')
    .replace(/\//g, '__')
    .replace(/[^a-zA-Z0-9_]/g, '_');
}

/**
 * Load a plugin's renderer UMD bundle and return its React component.
 *
 * @param pluginId - The plugin's unique ID (e.g., "@user/my-plugin")
 * @param rendererUrl - The sas-plugin:// URL to the UMD bundle
 * @returns The plugin's React component, or null if loading failed
 */
export async function loadPluginComponent(
  pluginId: string,
  rendererUrl: string
): Promise<ComponentType<PluginUIProps> | null> {
  // Return from cache if already loaded
  const cached = componentCache.get(pluginId);
  if (cached) {
    return cached;
  }

  // Prevent duplicate concurrent loads
  if (loadingPlugins.has(pluginId)) {
    // Wait for the existing load to complete
    return new Promise<ComponentType<PluginUIProps> | null>((resolve) => {
      const checkInterval = setInterval(() => {
        if (!loadingPlugins.has(pluginId)) {
          clearInterval(checkInterval);
          resolve(componentCache.get(pluginId) ?? null);
        }
      }, 100);
      // Timeout after 15 seconds
      setTimeout(() => {
        clearInterval(checkInterval);
        resolve(null);
      }, 15000);
    });
  }

  loadingPlugins.add(pluginId);

  try {
    // Load the UMD bundle via a <script> element
    await loadScript(rendererUrl);

    // The UMD bundle should have registered the component on a window global
    const globalName = `SASPlugin_${sanitizePluginId(pluginId)}`;
    const global = (globalThis as unknown as Record<string, unknown>)[globalName] as
      | { default?: ComponentType<PluginUIProps>; Panel?: ComponentType<PluginUIProps> }
      | undefined;

    if (!global) {
      console.error(
        `[PluginComponentLoader] Plugin "${pluginId}" UMD bundle did not register window.${globalName}`
      );
      return null;
    }

    // Try .default export first, then .Panel
    const component = global.default ?? global.Panel;
    if (!component) {
      console.error(
        `[PluginComponentLoader] Plugin "${pluginId}" window.${globalName} has no .default or .Panel export`
      );
      return null;
    }

    componentCache.set(pluginId, component);
    console.log(`[PluginComponentLoader] Loaded component for plugin: ${pluginId}`);
    return component;
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[PluginComponentLoader] Failed to load plugin "${pluginId}": ${msg}`);
    return null;
  } finally {
    loadingPlugins.delete(pluginId);
  }
}

/**
 * Load a script from a URL via a <script> element.
 * Returns a promise that resolves when the script is loaded.
 */
function loadScript(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = url;
    script.type = 'text/javascript';
    script.async = true;

    script.onload = (): void => {
      resolve();
    };

    script.onerror = (_event: Event | string): void => {
      reject(new Error(`Failed to load script: ${url}`));
    };

    document.head.appendChild(script);
  });
}

/**
 * Check if a plugin's component is already cached.
 */
export function isPluginComponentLoaded(pluginId: string): boolean {
  return componentCache.has(pluginId);
}

/**
 * Remove a plugin component from the cache (e.g., on plugin removal).
 */
export function unloadPluginComponent(pluginId: string): void {
  componentCache.delete(pluginId);
  // Also clean up the window global
  const globalName = `SASPlugin_${sanitizePluginId(pluginId)}`;
  delete (globalThis as unknown as Record<string, unknown>)[globalName];
}
