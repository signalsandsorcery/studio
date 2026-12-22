/**
 * IPC Handlers for Plugin Management
 *
 * Provides IPC channels for the renderer to:
 * - List installed plugins with status
 * - Enable/disable plugins
 * - Reorder plugins
 * - Remove external plugins
 * - Refresh plugin discovery
 * - Open plugin folder in OS file manager
 */

import { app, ipcMain, shell } from 'electron';
import { PluginRegistry } from './services/plugin-registry';
import { installFromGitHub } from './services/plugin-installer';
import { applyPluginEnabled } from './services/plugin-enable-service';
import { setPersistedSortOrder } from './services/plugin-sort-order-store';
import { DomainEventBus } from './services/domain-event-bus';
import { makeDomainEvent } from '../shared/types/domain-events';
import type {
  PluginRegistration,
  PluginStatus,
} from '../shared/types/plugin-sdk.types';
import type { SasProjPluginDependency } from '../shared/types/sasproj.types';
import type { PluginInstallResult } from './services/plugin-installer';
import { userEventOptions, userIntentHandler } from './services/user-intent';

/** Serializable plugin info sent to renderer */
export interface PluginInfo {
  id: string;
  displayName: string;
  version: string;
  description: string;
  generatorType: string;
  status: PluginStatus;
  enabled: boolean;
  sortOrder: number;
  error?: string;
  builtIn: boolean;
  capabilities: Record<string, unknown>;
  /** URL to load the renderer UMD bundle via sas-plugin:// protocol. Null for built-in plugins. */
  rendererUrl: string | null;
  sourceUrl: string | null;
  installMethod: string;
  /** Manifest meter declaration (SDK 2.50.0). Absent ⇒ 4/4-only. The renderer
   *  chrome uses it to disable panels on unsupported scene meters. */
  supportedTimeSignatures?: string[] | '*';
}

function registrationToInfo(reg: PluginRegistration): PluginInfo {
  // Build renderer URL for external plugins with a renderer field
  let rendererUrl: string | null = null;
  if (reg.manifest.renderer && !reg.manifest.builtIn) {
    // Construct sas-plugin:// URL from the plugin ID and renderer path
    // Plugin ID "@user/my-plugin" + renderer "dist/ui.bundle.js"
    // → sas-plugin://@user/my-plugin/dist/ui.bundle.js
    rendererUrl = `sas-plugin://${reg.manifest.id}/${reg.manifest.renderer}`;
  }

  // Source URL and install method: the manifest's repository, and builtin / manual. S-591C: a lookup in the retired
  // music DB's plugins table used to sit here; its require named a path outside src (always MODULE_NOT_FOUND, caught),
  // and the DB is retired at start-up anyway (D-672), so these defaults were always the answer.
  const sourceUrl: string | null = reg.manifest.repository || null;
  const installMethod = reg.manifest.builtIn ? 'builtin' : 'manual';

  return {
    id: reg.plugin.id,
    displayName: reg.plugin.displayName,
    version: reg.plugin.version,
    description: reg.plugin.description,
    generatorType: reg.manifest.generatorType,
    status: reg.status,
    enabled: reg.enabled,
    sortOrder: reg.sortOrder,
    error: reg.error,
    builtIn: reg.manifest.builtIn === true,
    capabilities: (reg.manifest.capabilities ?? {}) as Record<string, unknown>,
    rendererUrl,
    sourceUrl,
    installMethod,
    supportedTimeSignatures: reg.manifest.supportedTimeSignatures,
  };
}

/**
 * Register all plugin management IPC handlers.
 * Call once during app startup.
 */
export function registerPluginManagementHandlers(
  requestRestart?: () => Promise<{ success: boolean; message?: string }>,
): void {
  const registry = PluginRegistry.getInstance();

  // ─── List all plugins ────────────────────────────────────────────
  ipcMain.handle('plugin:list', (): PluginInfo[] => {
    return registry.getAllPlugins().map(registrationToInfo);
  });

  // ─── Get single plugin info ──────────────────────────────────────
  ipcMain.handle('plugin:get', (_event, pluginId: string): PluginInfo | null => {
    const reg = registry.get(pluginId);
    return reg ? registrationToInfo(reg) : null;
  });

  // ─── Enable/disable a plugin ────────────────────────────────────
  ipcMain.handle(
    'plugin:setEnabled',
    userIntentHandler('plugin:setEnabled', async (_event, pluginId: string, enabled: boolean): Promise<{ success: boolean; error?: string }> => {
      try {
        // S-600: the one body the plugin_enable / plugin_disable tools run too (plugin-enable-service.ts).
        await applyPluginEnabled(pluginId, enabled);

        // Notify the orchestrator. provenance='user' since the plugin
        // settings UI is what triggers this — the orchestrator gates out
        // its toast for user-driven actions.
        DomainEventBus.getInstance().emit(
          makeDomainEvent(
            enabled ? 'plugin:enabled' : 'plugin:disabled',
            { pluginId },
            userEventOptions()
          )
        );
        return { success: true };
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        return { success: false, error: msg };
      }
    })
  );

  // ─── Reorder plugins ────────────────────────────────────────────
  ipcMain.handle(
    'plugin:reorder',
    userIntentHandler('plugin:reorder', (_event, orderedIds: string[]): { success: boolean; error?: string } => {
      try {
        for (let i = 0; i < orderedIds.length; i++) {
          registry.setSortOrder(orderedIds[i], i);
        }
        // Persist only after every id validated against the registry above —
        // an unknown id throws before any row is written, keeping DB and
        // registry consistent. Rows land in plugin_panel_order (Migration
        // 076); registerBuiltinPlugins reads them back at startup.
        for (let i = 0; i < orderedIds.length; i++) {
          setPersistedSortOrder(orderedIds[i], i);
        }
        return { success: true };
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        return { success: false, error: msg };
      }
    })
  );

  // ─── Remove an external plugin ──────────────────────────────────
  ipcMain.handle(
    'plugin:remove',
    userIntentHandler('plugin:remove', async (_event, pluginId: string): Promise<{ success: boolean; error?: string }> => {
      try {
        const reg = registry.get(pluginId);
        if (reg?.manifest.builtIn) {
          return { success: false, error: 'Cannot remove built-in plugins' };
        }

        const { removePlugin } = await import('./services/plugin-loader');
        await removePlugin(pluginId);
        return { success: true };
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        return { success: false, error: msg };
      }
    })
  );

  // ─── Refresh plugin discovery ───────────────────────────────────
  ipcMain.handle(
    'plugin:refresh',
    async (): Promise<{ success: boolean; count: number; error?: string }> => {
      try {
        const { loadAllPlugins, discoverPlugins } = await import('./services/plugin-loader');
        await loadAllPlugins();
        const discovered = discoverPlugins();
        return { success: true, count: discovered.length };
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        return { success: false, count: 0, error: msg };
      }
    }
  );

  // ─── Open plugins folder in OS file manager ─────────────────────
  ipcMain.handle(
    'plugin:openFolder',
    async (): Promise<void> => {
      const { getPluginsDirectory, ensurePluginsDirectory } = await import('./services/plugin-loader');
      ensurePluginsDirectory();
      await shell.openPath(getPluginsDirectory());
    }
  );

  // ─── Relaunch the app (after plugin enable/disable) ─────────────
  // Exposed here rather than as a generic `app:relaunch` because its
  // only caller today is the plugin manager — toggling a plugin needs a
  // restart for the change to fully propagate to LoopWorkstation's
  // accordion sections, which are hardcoded at mount.
  //
  // Implementation notes:
  // - app.relaunch() schedules a relaunch; app.quit() actually triggers
  //   it. Previously used app.exit(0), which bypasses the `will-quit`
  //   event and skips the scheduled relaunch — Electron closed without
  //   respawning, so the user saw a black screen on the next attempt.
  // - In dev mode (`npm run electron:dev`), `concurrently -k` kills the
  //   Vite dev server as soon as Electron exits. The relaunched Electron
  //   tries to load localhost:5173, fails, and shows a black screen. We
  //   detect this via app.isPackaged and refuse — the renderer shows a
  //   message telling the dev to quit and re-run the dev script.
  ipcMain.handle('plugin:relaunchApp', () => {
    if (!app.isPackaged) {
      return {
        success: false,
        message:
          'Auto-restart is only available in packaged builds. Quit the app and re-run `npm run electron:dev` manually.',
      };
    }
    // Only the owner of the accepted quit may schedule a relaunch.
    return requestRestart?.() ?? { success: false, message: 'Restart is unavailable.' };
  });

  // ─── Install plugin from GitHub URL ────────────────────────────
  ipcMain.handle(
    'plugin:install',
    userIntentHandler('plugin:install', async (_event, repoUrl: string): Promise<PluginInstallResult> => {
      return installFromGitHub(repoUrl);
    })
  );

  // ─── Batch install missing plugins ─────────────────────────────
  ipcMain.handle(
    'plugin:installMissing',
    userIntentHandler('plugin:installMissing', async (_event, deps: SasProjPluginDependency[]): Promise<{
      installed: Array<{ pluginId: string; displayName: string }>;
      failed: Array<{ pluginId: string; error: string }>;
    }> => {
      const installed: Array<{ pluginId: string; displayName: string }> = [];
      const failed: Array<{ pluginId: string; error: string }> = [];

      for (const dep of deps.filter((d: SasProjPluginDependency) => d.sourceUrl)) {
        const result = await installFromGitHub(dep.sourceUrl!);
        if (result.success && result.pluginId) {
          installed.push({ pluginId: result.pluginId, displayName: result.displayName || dep.displayName });
        } else {
          failed.push({ pluginId: dep.pluginId, error: result.error || 'Unknown error' });
        }
      }

      return { installed, failed };
    })
  );

  console.log('[PluginManagement] IPC handlers registered');
}
