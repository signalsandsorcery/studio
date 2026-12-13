/**
 * useActivePlugins Hook
 *
 * Fetches active external plugins from the PluginRegistry via IPC.
 * Creates RendererPluginHost instances for each external plugin.
 * Used by LoopWorkstation to render dynamic accordion sections.
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import type { PluginInfo } from '../../main/ipc-plugin-management';
import { RendererPluginHost } from '../services/renderer-plugin-host';

export interface ActiveExternalPlugin {
  /** Plugin metadata from the registry */
  info: PluginInfo;
  /** Renderer-side PluginHost proxy for IPC calls */
  host: RendererPluginHost;
}

/**
 * Fetches active external (non-built-in) plugins and creates renderer-side hosts.
 * Refreshes on mount and when `refreshTrigger` changes.
 */
export function useActivePlugins(refreshTrigger?: number): {
  plugins: ActiveExternalPlugin[];
  isLoading: boolean;
  refresh: () => void;
} {
  const [plugins, setPlugins] = useState<ActiveExternalPlugin[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [internalTrigger, setInternalTrigger] = useState(0);
  const hostCacheRef = useRef<Map<string, RendererPluginHost>>(new Map());

  const refresh = useCallback((): void => {
    setInternalTrigger((prev) => prev + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function fetchPlugins(): Promise<void> {
      setIsLoading(true);
      try {
        const allPlugins: PluginInfo[] = await window.electronAPI.pluginManager.list();

        // Filter to active, non-built-in plugins with a renderer URL
        const externalActive = allPlugins.filter(
          (p: PluginInfo) => !p.builtIn && p.status === 'active' && p.rendererUrl
        );

        if (cancelled) return;

        // Create or reuse RendererPluginHost instances
        const result: ActiveExternalPlugin[] = [];
        for (const info of externalActive) {
          let host = hostCacheRef.current.get(info.id);
          if (!host) {
            host = new RendererPluginHost(info.id);
            await host.init();
            hostCacheRef.current.set(info.id, host);
          }
          result.push({ info, host });
        }

        // Clean up hosts for plugins that are no longer active
        const activeIds = new Set(externalActive.map((p: PluginInfo) => p.id));
        for (const [id] of hostCacheRef.current) {
          if (!activeIds.has(id)) {
            hostCacheRef.current.delete(id);
          }
        }

        if (!cancelled) {
          setPlugins(result);
        }
      } catch (error: unknown) {
        console.error('[useActivePlugins] Failed to fetch plugins:', error);
        if (!cancelled) {
          setPlugins([]);
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }

    fetchPlugins();
    return () => { cancelled = true; };
  }, [refreshTrigger, internalTrigger]);

  return { plugins, isLoading, refresh };
}
