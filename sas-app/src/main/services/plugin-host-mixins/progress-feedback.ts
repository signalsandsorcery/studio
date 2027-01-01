import { showToast as mainProcessShowToast } from '../../toast-helper';
import type { PluginHostImplCore } from '../plugin-host-impl';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Notification / progress / confirmation methods (showToast, setProgress,
 * setStatusMessage, reportProgress, confirmAction) for PluginHostImpl, extracted
 * as a mixin from plugin-host-impl.ts (god-file split W8). Electron (dialog/
 * BrowserWindow) is require()d inline as before; reaches shared state via the
 * protected members on PluginHostImplCore.
 */
export function ProgressFeedbackMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {

  showToast(
    type: 'info' | 'success' | 'warning' | 'error',
    title: string,
    message?: string
  ): void {
    mainProcessShowToast({ type, title, message });
  }

  setProgress(trackId: string, progress: number): void {
    // Emit progress via IPC to renderer
    try {
      const { BrowserWindow } = require('electron') as typeof import('electron');
      const mainWindow = BrowserWindow.getAllWindows()[0];
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('plugin:progress', {
          pluginId: this.pluginId,
          trackId,
          progress,
        });
      }
    } catch {
      // Silently ignore when no window (e.g., testing)
    }
  }

  setStatusMessage(message: string | null): void {
    this.statusMessage = message;
  }

  /**
   * Drive the **outer agent job's** progress bar. Resolves the active
   * jobId via AsyncLocalStorage installed by `startAsyncJob`'s workflow
   * runner. No-ops outside a job context (e.g. direct UI invocations).
   */
  reportProgress(percent: number, message?: string): void {
    // Lazy import to avoid a hard module dependency for non-job paths.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { reportProgressForCurrentJob } = require('../async-job-helper') as {
      reportProgressForCurrentJob: (pct: number, msg?: string) => void;
    };
    reportProgressForCurrentJob(percent, message);
  }

  async confirmAction(title: string, message: string): Promise<boolean> {
    try {
      const { dialog, BrowserWindow } = require('electron') as typeof import('electron');
      const mainWindow = BrowserWindow.getAllWindows()[0];
      if (!mainWindow || mainWindow.isDestroyed()) {
        return false; // nobody was asked
      }
      const result = await dialog.showMessageBox(mainWindow, {
        type: 'question',
        buttons: ['Cancel', 'OK'],
        defaultId: 1,
        cancelId: 0,
        title,
        message,
      });
      return result.response === 1; // OK button
    } catch (error: unknown) {
      console.warn(`[PluginHost:${this.pluginId}] the question was not asked:`, error instanceof Error ? error.message : error);
      return false;
    }
  }
  };
}
