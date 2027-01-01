/**
 * Plugin Manager Panel
 *
 * Settings panel for managing installed plugins:
 * - List installed plugins with enable/disable toggles
 * - Display plugin info (name, version, description, status)
 * - Remove external plugins
 * - Install plugins from GitHub URLs
 * - Refresh plugin discovery
 * - Open plugins folder in OS file manager
 *
 * Accessible from the settings tab.
 */

import React, { useState, useEffect, useCallback } from 'react';
import type { PluginInfo } from '../../main/ipc-plugin-management';
import { isBrowserShimActive } from '../services/browserModeAuth';
import { isComposingKey } from '../services/edit-command-router';
import { plainError } from '../../shared/plain-error';

const STATUS_COLORS: Record<string, string> = {
  active: 'text-sas-jade',
  pending: 'text-sas-brass',
  disabled: 'text-sas-muted',
  failed: 'text-sas-danger',
  incompatible: 'text-sas-brass',
};

export function PluginManagerPanel(): React.ReactElement {
  // Web runs the panels it is built with: it installs none and has no plugins folder.
  const builtInOnly = isBrowserShimActive(window.electronAPI);
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  // Add Plugin form state
  const [showInstallForm, setShowInstallForm] = useState(false);
  const [installUrl, setInstallUrl] = useState('');
  const [installing, setInstalling] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [installResult, setInstallResult] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  // Restart-required UX state.
  // Toggling a plugin's enabled state updates the registry + DB, but the
  // editor's accordion sections don't observe registry changes live —
  // LoopWorkstation reads the plugin list once at mount. So a restart is
  // required for any toggle to fully propagate. `pendingRestart` stays
  // true for the rest of the session once the user has toggled anything;
  // the modal appears once (first toggle) and the banner persists.
  //
  // `restartError` surfaces the dev-mode refusal ("auto-restart only works
  // in packaged builds") that the main process returns when it can't
  // safely relaunch — shown inline in the modal + banner so the user
  // knows to quit manually rather than wondering why nothing happened.
  const [pendingRestart, setPendingRestart] = useState(false);
  const [showRestartModal, setShowRestartModal] = useState(false);
  const [restartError, setRestartError] = useState<string | null>(null);

  const loadPlugins = useCallback(async (): Promise<void> => {
    try {
      const result = await window.electronAPI.pluginManager.list();
      setPlugins(result);
    } catch (error: unknown) {
      console.error('[PluginManager] Failed to load plugins:', error);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPlugins();
  }, [loadPlugins]);

  const handleToggleEnabled = useCallback(async (pluginId: string, enabled: boolean): Promise<void> => {
    try {
      const saved = await window.electronAPI.pluginManager.setEnabled(pluginId, enabled) as { success?: boolean; error?: string } | undefined;
      if (saved?.success === false) {
        console.error('[PluginManager] The change was not saved:', saved.error);
        return;
      }
      await loadPlugins();
      // Web shows the change at once.
      if (builtInOnly) return;
      // First toggle this session → surface the modal. Subsequent toggles
      // quietly keep `pendingRestart` true without re-opening the modal
      // (the banner stays visible as a reminder).
      if (!pendingRestart) {
        setShowRestartModal(true);
      }
      setPendingRestart(true);
    } catch (error: unknown) {
      console.error('[PluginManager] Failed to toggle plugin:', error);
    }
  }, [loadPlugins, pendingRestart, builtInOnly]);

  // Reorder (▲/▼) — moves a plugin one slot within its section (built-in or
  // external). The full ordered id list (built-ins first, then externals —
  // matching both this panel's layout and the workstation's render order) is
  // sent to plugin:reorder, which updates the registry AND persists rows to
  // plugin_panel_order (Migration 076). The workstation reads the order once
  // at mount, so the same restart-required flow as enable/disable applies.
  const handleMove = useCallback(async (pluginId: string, direction: -1 | 1): Promise<void> => {
    const moved = plugins.find((p: PluginInfo) => p.id === pluginId);
    if (!moved) return;
    const section = plugins.filter((p: PluginInfo) => p.builtIn === moved.builtIn);
    const rest = plugins.filter((p: PluginInfo) => p.builtIn !== moved.builtIn);
    const idx = section.findIndex((p: PluginInfo) => p.id === pluginId);
    const target = idx + direction;
    if (target < 0 || target >= section.length) return;
    const next = [...section];
    [next[idx], next[target]] = [next[target], next[idx]];
    const orderedIds = (moved.builtIn ? [...next, ...rest] : [...rest, ...next]).map(
      (p: PluginInfo) => p.id
    );
    try {
      const result = await window.electronAPI.pluginManager.reorder(orderedIds);
      if (!result.success) {
        console.error('[PluginManager] Reorder failed:', result.error);
        return;
      }
      await loadPlugins();
      if (builtInOnly) return;
      if (!pendingRestart) {
        setShowRestartModal(true);
      }
      setPendingRestart(true);
    } catch (error: unknown) {
      console.error('[PluginManager] Failed to reorder plugins:', error);
    }
  }, [plugins, loadPlugins, pendingRestart, builtInOnly]);

  const handleRestartNow = useCallback(async (): Promise<void> => {
    setRestartError(null);
    try {
      const result = await window.electronAPI.pluginManager.relaunchApp();
      // On success the main process calls app.quit() which closes the
      // window — nothing after this runs. If we're still here,
      // relaunch was refused (typically dev mode) and `result.message`
      // explains why.
      if (!result.success && result.message) {
        setRestartError(result.message);
      }
    } catch (error: unknown) {
      const msg = plainError(error, 'Lab did not restart. Quit it and open it again.');
      console.error('[PluginManager] Failed to relaunch:', error);
      setRestartError(msg);
    }
  }, []);

  const handleDismissRestartModal = useCallback((): void => {
    setShowRestartModal(false);
    // pendingRestart stays true — banner remains visible.
  }, []);

  const handleRemove = useCallback(async (pluginId: string, displayName: string): Promise<void> => {
    const confirmed = window.confirm(`Remove plugin "${displayName}"? This deletes the plugin folder.`);
    if (!confirmed) return;

    setRemoveError(null);
    try {
      const result = await window.electronAPI.pluginManager.remove(pluginId);
      if (result.success) {
        await loadPlugins();
      } else {
        console.error('[PluginManager] Remove failed:', result.error);
        setRemoveError(plainError(result.error, `"${displayName}" was not removed. Try again.`));
      }
    } catch (error: unknown) {
      console.error('[PluginManager] Failed to remove plugin:', error);
      setRemoveError(plainError(error, `"${displayName}" was not removed. Try again.`));
    }
  }, [loadPlugins]);

  const handleRefresh = useCallback(async (): Promise<void> => {
    setRefreshing(true);
    try {
      await window.electronAPI.pluginManager.refresh();
      await loadPlugins();
    } catch (error: unknown) {
      console.error('[PluginManager] Failed to refresh:', error);
    } finally {
      setRefreshing(false);
    }
  }, [loadPlugins]);

  const handleOpenFolder = useCallback(async (): Promise<void> => {
    try {
      await window.electronAPI.pluginManager.openFolder();
    } catch (error: unknown) {
      console.error('[PluginManager] Failed to open folder:', error);
    }
  }, []);

  const handleInstall = useCallback(async (): Promise<void> => {
    if (!installUrl.trim()) return;

    setInstalling(true);
    setInstallResult(null);

    try {
      const result = await window.electronAPI.pluginManager.install(installUrl.trim());
      if (result.success) {
        setInstallResult({
          type: 'success',
          message: `Plugin "${result.displayName}" installed! Restart the app to activate.`,
        });
        setInstallUrl('');
        await loadPlugins();
      } else {
        setInstallResult({
          type: 'error',
          message: plainError(result.error, 'The plug-in was not installed. Try again.'),
        });
      }
    } catch (error: unknown) {
      const msg = plainError(error, 'The plug-in was not installed. Try again.');
      setInstallResult({ type: 'error', message: msg });
    } finally {
      setInstalling(false);
    }
  }, [installUrl, loadPlugins]);

  const handleCancelInstall = useCallback((): void => {
    setShowInstallForm(false);
    setInstallUrl('');
    setInstallResult(null);
  }, []);

  if (loading) {
    return (
      <div className="p-4 text-sas-muted text-sm">
        Loading plugins...
      </div>
    );
  }

  const builtInPlugins = plugins.filter((p: PluginInfo) => p.builtIn);
  const externalPlugins = plugins.filter((p: PluginInfo) => !p.builtIn);

  return (
    <div className="p-4 space-y-4" data-testid="plugin-manager-panel">
      {/* Pending-restart banner — persists until restart */}
      {pendingRestart && (
        <div
          className="p-3 rounded-md bg-sas-accent/10 border border-sas-accent/40 space-y-2"
          data-testid="plugin-restart-banner"
        >
          <div className="flex items-center justify-between gap-3">
            <div className="text-xs text-sas-text">
              Plugin changes take effect after a restart.
            </div>
            <button
              onClick={handleRestartNow}
              className="text-[11px] font-mono font-semibold px-3 py-1 rounded bg-sas-accent text-sas-bg hover:bg-sas-accent-hover transition-colors"
              data-testid="plugin-restart-banner-button"
            >
              Restart Now
            </button>
          </div>
          {restartError && (
            <div
              className="text-[10px] text-sas-danger leading-relaxed"
              data-testid="plugin-restart-banner-error"
            >
              {restartError}
            </div>
          )}
        </div>
      )}

      {/* Restart modal — shows once on the first toggle of the session. */}
      {showRestartModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center sas-modal-backdrop p-3 overflow-y-auto"
          data-testid="plugin-restart-modal"
          role="dialog"
          aria-modal="true"
          aria-label="Restart required"
        >
          <div className="max-w-sm w-full max-h-[calc(100dvh-1.5rem)] overflow-y-auto mx-4 p-5 rounded-xl sm:rounded-lg sas-modal-frame space-y-3">
            <div>
              <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-sas-brass mb-0.5">
                ✦ Lab Notice
              </div>
              <div className="text-base font-display tracking-wide text-sas-text">Restart Required</div>
            </div>
            <div className="text-xs text-sas-muted leading-relaxed">
              Plugin settings changed (enabled state or panel order). Restart the app for the change to fully take effect in the editor.
            </div>
            {restartError && (
              <div
                className="text-[11px] text-sas-danger leading-relaxed p-2 rounded bg-sas-danger/10 border border-sas-danger/30"
                data-testid="plugin-restart-modal-error"
              >
                {restartError}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-sas-border/70">
              <button
                onClick={handleDismissRestartModal}
                className="min-h-[36px] sm:min-h-0 text-xs font-mono px-3 py-1 rounded border border-sas-border bg-sas-panel-alt text-sas-muted hover:text-sas-text transition-colors"
                data-testid="plugin-restart-modal-later-button"
              >
                Later
              </button>
              <button
                onClick={handleRestartNow}
                className="min-h-[36px] sm:min-h-0 text-xs font-mono font-semibold px-3.5 py-1 rounded bg-sas-accent text-sas-bg hover:bg-sas-accent-hover transition-colors"
                data-testid="plugin-restart-modal-restart-button"
              >
                Restart Now
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Header with actions */}
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-medium text-sas-text">Plugins</h3>
        {!builtInOnly && <div className="flex items-center gap-2">
          <button
            onClick={() => {
              setShowInstallForm(!showInstallForm);
              setInstallResult(null);
            }}
            className="text-[10px] px-2 py-1 rounded border border-sas-border text-sas-muted hover:text-sas-text hover:border-sas-accent transition-colors"
            data-testid="plugin-add-button"
          >
            {showInstallForm ? 'Cancel' : 'Add Plugin'}
          </button>
          <button
            onClick={handleRefresh}
            disabled={refreshing}
            className="text-[10px] px-2 py-1 rounded border border-sas-border text-sas-muted hover:text-sas-text hover:border-sas-accent transition-colors disabled:opacity-50"
            data-testid="plugin-refresh-button"
          >
            {refreshing ? 'Scanning...' : 'Refresh'}
          </button>
          <button
            onClick={handleOpenFolder}
            className="text-[10px] px-2 py-1 rounded border border-sas-border text-sas-muted hover:text-sas-text hover:border-sas-accent transition-colors"
            data-testid="plugin-open-folder-button"
            title="Open plugins folder"
          >
            Open Folder
          </button>
        </div>}
      </div>

      {removeError && (
        <div className="text-[10px] text-sas-danger" role="alert" data-testid="plugin-remove-error">
          {removeError}
        </div>
      )}

      {/* Add Plugin form */}
      {showInstallForm && (
        <div className="p-3 rounded bg-sas-panel-alt border border-sas-border space-y-2" data-testid="plugin-install-form">
          <div className="flex items-center gap-2 min-w-0">
            <input
              type="text"
              enterKeyHint="go"
              value={installUrl}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setInstallUrl(e.target.value)}
              placeholder="https://github.com/user/plugin-name"
              className="flex-1 min-w-0 text-base sm:text-xs px-2 py-1 rounded bg-sas-bg border border-sas-border text-sas-text placeholder-sas-muted focus:outline-none focus:border-sas-accent"
              data-testid="plugin-install-url-input"
              aria-label="Plugin address"
              disabled={installing}
              onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
                if (isComposingKey(e.nativeEvent)) return;
                if (e.key === 'Enter') void handleInstall();
              }}
            />
            <button
              onClick={handleInstall}
              disabled={installing || !installUrl.trim()}
              className="shrink-0 text-[10px] px-3 py-1 rounded bg-sas-accent text-sas-bg hover:bg-sas-accent/80 transition-colors disabled:opacity-50 whitespace-nowrap"
              data-testid="plugin-install-button"
            >
              {installing ? 'Cloning...' : 'Install'}
            </button>
            <button
              onClick={handleCancelInstall}
              disabled={installing}
              className="shrink-0 text-[10px] px-2 py-1 rounded border border-sas-border text-sas-muted hover:text-sas-text transition-colors disabled:opacity-50 whitespace-nowrap"
              data-testid="plugin-install-cancel-button"
            >
              Cancel
            </button>
          </div>
          {installResult && (
            <div
              className={`text-[10px] ${installResult.type === 'success' ? 'text-sas-jade' : 'text-sas-danger'}`}
              data-testid="plugin-install-result"
            >
              {installResult.message}
            </div>
          )}
        </div>
      )}

      {/* Built-in plugins */}
      {builtInPlugins.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-[10px] uppercase tracking-wider text-sas-muted">Built-in</h4>
          {builtInPlugins.map((plugin: PluginInfo, index: number) => (
            <PluginRow
              key={plugin.id}
              plugin={plugin}
              onToggle={handleToggleEnabled}
              onMove={handleMove}
              isFirst={index === 0}
              isLast={index === builtInPlugins.length - 1}
            />
          ))}
        </div>
      )}

      {/* External plugins */}
      <div className="space-y-2" hidden={builtInOnly}>
        <h4 className="text-[10px] uppercase tracking-wider text-sas-muted">External</h4>
        {externalPlugins.length === 0 ? (
          <div className="text-sas-muted text-xs py-2">
            No external plugins installed. Use &ldquo;Add Plugin&rdquo; to install from GitHub, or clone plugins to the plugins folder and click Refresh.
          </div>
        ) : (
          externalPlugins.map((plugin: PluginInfo, index: number) => (
            <PluginRow
              key={plugin.id}
              plugin={plugin}
              onToggle={handleToggleEnabled}
              onMove={handleMove}
              isFirst={index === 0}
              isLast={index === externalPlugins.length - 1}
              onRemove={handleRemove}
            />
          ))
        )}
      </div>
    </div>
  );
}

// ============================================================================
// PluginRow Component
// ============================================================================

interface PluginRowProps {
  plugin: PluginInfo;
  onToggle: (id: string, enabled: boolean) => void;
  /** Move one slot up (-1) or down (+1) within this plugin's section. */
  onMove: (id: string, direction: -1 | 1) => void;
  isFirst: boolean;
  isLast: boolean;
  onRemove?: (id: string, displayName: string) => void;
}

function PluginRow({ plugin, onToggle, onMove, isFirst, isLast, onRemove }: PluginRowProps): React.ReactElement {
  return (
    <div
      className="flex items-center justify-between p-2 rounded bg-sas-panel-alt border border-sas-border"
      data-testid={`plugin-item-${plugin.id}`}
    >
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-sas-text truncate">
            {plugin.displayName}
          </span>
          <span className="text-[10px] text-sas-muted">
            v{plugin.version}
          </span>
          {plugin.builtIn && (
            <span className="text-[10px] px-1 py-0.5 rounded bg-sas-accent/20 text-sas-accent">
              built-in
            </span>
          )}
        </div>
        <div className="text-[10px] text-sas-muted">
          {plugin.description}
        </div>
        <div className="flex items-center gap-2 mt-0.5">
          <span className={`text-[10px] ${STATUS_COLORS[plugin.status] ?? 'text-sas-muted'}`}>
            {plugin.status}
          </span>
          {plugin.error && (
            <span className="text-[10px] text-sas-danger break-words min-w-0" data-testid={`plugin-error-${plugin.id}`}>
              {plugin.error}
            </span>
          )}
        </div>
      </div>

      <div className="flex items-center gap-2 ml-3">
        {/* Reorder arrows — workstation panel order follows this list
            (top-to-bottom), after a restart. Moves stay within the
            built-in / external section the plugin belongs to. */}
        <div className="flex flex-col">
          <button
            onClick={() => void onMove(plugin.id, -1)}
            disabled={isFirst}
            className="text-[9px] leading-none px-1 py-0.5 text-sas-muted hover:text-sas-text transition-colors disabled:opacity-30 disabled:hover:text-sas-muted disabled:cursor-default"
            title="Move up"
            aria-label="Move up"
            data-testid={`plugin-move-up-${plugin.id}`}
          >
            ▲
          </button>
          <button
            onClick={() => void onMove(plugin.id, 1)}
            disabled={isLast}
            className="text-[9px] leading-none px-1 py-0.5 text-sas-muted hover:text-sas-text transition-colors disabled:opacity-30 disabled:hover:text-sas-muted disabled:cursor-default"
            title="Move down"
            aria-label="Move down"
            data-testid={`plugin-move-down-${plugin.id}`}
          >
            ▼
          </button>
        </div>

        {/* Remove button (external plugins only) */}
        {onRemove && !plugin.builtIn && (
          <button
            onClick={() => onRemove(plugin.id, plugin.displayName)}
            className="text-[10px] text-sas-danger hover:text-sas-text transition-colors"
            title="Remove plugin"
            data-testid={`plugin-remove-${plugin.id}`}
          >
            Remove
          </button>
        )}

        {/* Enable/disable toggle — iOS-style pill with thumb knob.
            Off: dim bg + visible border so it reads as a clickable control.
            On:  filled with sas-accent + thumb slides right. The thumb gives
            both states an unambiguous on/off visual cue. */}
        <label className="relative inline-flex items-center cursor-pointer">
          <input
            type="checkbox"
            checked={plugin.enabled}
            disabled={plugin.status === 'failed' && !plugin.enabled}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
              void onToggle(plugin.id, e.target.checked)
            }
            className="sr-only peer"
            data-testid={`plugin-toggle-${plugin.id}`}
            aria-label={plugin.displayName}
          />
          <div
            className="w-9 h-5 rounded-full bg-sas-bg/60 border border-sas-border peer
                       peer-checked:bg-sas-accent peer-checked:border-sas-accent
                       after:content-[''] after:absolute after:top-0.5 after:left-0.5
                       after:bg-sas-text after:rounded-full after:h-4 after:w-4
                       after:transition-transform peer-checked:after:translate-x-4
                       transition-colors"
          />
        </label>
      </div>
    </div>
  );
}
