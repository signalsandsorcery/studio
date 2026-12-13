/**
 * CorePluginScanToastListener (S-555): the new engine's first plugin scan, as ONE persistent toast.
 *
 * Renders nothing. Main (core-first-scan.ts) decides when the scan is worth showing (its first probe, or a plain
 * request still unanswered after a few seconds) and sends a view on `pluginScan:progress`: the first active view
 * shows the toast, later ones update its line in place ("Checking plugin 12 of 240: Serum"), and `active: false`
 * takes it away (main then sends the finished / cancelled / failed toast through the ordinary toast channel).
 * Cancel invokes `pluginScan:cancel` (plugin.cancelScan); the toast says so until the scan ends, or shows Cancel
 * again when the core had nothing to stop (r3 S4). A toast the user closes stays closed for that run (r3 N2).
 * The legacy engine never sends this view.
 */
import { useEffect, useRef } from 'react';
import { useToast } from '../contexts/ToastContext';

export interface PluginScanView {
  active: boolean;
  title: string;
  message: string;
  cancellable: boolean;
}

interface PluginScanApi {
  onProgress?: (cb: (view: PluginScanView) => void) => () => void;
  cancel?: () => Promise<{ cancelled: boolean }>;
}

export const CANCEL_LABEL = 'Cancel scan';
export const CANCELLING_MESSAGE = 'Stopping after the plugin it is checking now...';

export function CorePluginScanToastListener(): null {
  const { showToast, hideToast, updateToast } = useToast();
  const toastIdRef = useRef<string | null>(null);
  const cancellingRef = useRef<boolean>(false);
  /** r3 N2: the user closed this run's toast: it stays closed until the run ends */
  const dismissedRef = useRef<boolean>(false);
  const lastViewRef = useRef<PluginScanView | null>(null);

  useEffect(() => {
    const api = (window.electronAPI as { pluginScan?: PluginScanApi } | undefined)?.pluginScan;
    if (!api?.onProgress) return;

    const actionFor = (view: PluginScanView): { label: string; onClick: () => void } | undefined =>
      view.cancellable && api.cancel ? { label: CANCEL_LABEL, onClick: cancel } : undefined;

    const cancel = (): void => {
      if (cancellingRef.current) return;
      cancellingRef.current = true;
      const id = toastIdRef.current;
      if (id) updateToast(id, { message: CANCELLING_MESSAGE, action: undefined });
      const restore = (): void => {
        // r3 S4: the core had nothing to stop (or the call failed): the toast shows the scan and its Cancel again
        cancellingRef.current = false;
        const now = toastIdRef.current;
        const last = lastViewRef.current;
        if (now && last?.active) updateToast(now, { message: last.message, action: actionFor(last) });
      };
      const p = api.cancel?.();
      if (!p) {
        restore();
        return;
      }
      p.then((r) => {
        if (!r?.cancelled) restore();
      }).catch(restore);
    };

    const unsubscribe = api.onProgress((view: PluginScanView) => {
      const id = toastIdRef.current;
      if (!view.active) {
        toastIdRef.current = null;
        lastViewRef.current = null;
        cancellingRef.current = false;
        dismissedRef.current = false;
        if (id) hideToast(id);
        return;
      }
      lastViewRef.current = view;
      if (dismissedRef.current) return;
      if (cancellingRef.current && id) return; // keep "Stopping..." until the core ends the walk
      const action = actionFor(view);
      if (id) {
        updateToast(id, { title: view.title, message: view.message, action });
      } else {
        const shown = showToast({
          type: 'info',
          title: view.title,
          message: view.message,
          duration: 0,
          action,
          onDismiss: () => {
            // r3 N2: closed by the user (our own hide clears the ref first): forget the dead id
            if (toastIdRef.current === shown) {
              toastIdRef.current = null;
              dismissedRef.current = true;
            }
          },
        });
        toastIdRef.current = shown;
      }
    });

    return (): void => {
      unsubscribe();
      const id = toastIdRef.current;
      toastIdRef.current = null;
      if (id) hideToast(id);
    };
  }, [showToast, hideToast, updateToast]);

  return null;
}
