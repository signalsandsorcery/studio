/**
 * Toast notification helper for main process
 * Allows triggering toasts from anywhere in the main process code
 */
import { BrowserWindow } from 'electron';

export type ToastType = 'success' | 'error' | 'warning' | 'info';

export interface ToastOptions {
  type?: ToastType;
  title: string;
  message?: string;
  duration?: number;
  /** #613: a button on the toast, named (main cannot send a function): the renderer maps the id to its call. */
  action?: { label: string; id: 'surge-rescan' | 'engine-restart' | 'use-system-output' } | { label: string; id: 'show-folder'; path: string } | { label: string; id: 'save-as' };
  /** #613: a toast slot: a later toast with the same key replaces the one shown (e.g. "ready" replaces "aren't ready"). */
  key?: string;
}

/**
 * Show a toast notification in the renderer process
 *
 * @example
 * // From main process or MCP server
 * showToast({
 *   type: 'success',
 *   title: 'Operation Complete',
 *   message: 'Your request was processed successfully',
 *   duration: 5000
 * });
 */
export function showToast(options: ToastOptions): void {
  const mainWindow = BrowserWindow.getAllWindows()[0];
  if (!mainWindow) {
    console.error('[ToastHelper] No main window found');
    return;
  }

  try {
    mainWindow.webContents.send('toast:show', options);
  } catch (error) {
    console.error('[ToastHelper] Failed to send toast:', error);
  }
}

/**
 * Helper functions for specific toast types
 */
export const toast = {
  success: (title: string, message?: string, duration?: number): void =>
    showToast({ type: 'success', title, message, duration }),

  error: (title: string, message?: string, duration?: number): void =>
    showToast({ type: 'error', title, message, duration }),

  warning: (title: string, message?: string, duration?: number): void =>
    showToast({ type: 'warning', title, message, duration }),

  info: (title: string, message?: string, duration?: number): void =>
    showToast({ type: 'info', title, message, duration })
};

/**
 * S-555: the new engine's first plugin scan, one persistent toast updated in place (the renderer's
 * CorePluginScanToastListener); `active: false` takes it away. Its Cancel invokes `pluginScan:cancel`.
 */
export interface PluginScanViewMessage {
  active: boolean;
  title: string;
  message: string;
  cancellable: boolean;
}

export const PLUGIN_SCAN_PROGRESS_CHANNEL = 'pluginScan:progress';

export function sendPluginScanView(view: PluginScanViewMessage): void {
  const mainWindow = BrowserWindow.getAllWindows()[0];
  if (!mainWindow) return;
  try {
    mainWindow.webContents.send(PLUGIN_SCAN_PROGRESS_CHANNEL, view);
  } catch (error) {
    console.error('[ToastHelper] Failed to send the plugin scan view:', error);
  }
}
