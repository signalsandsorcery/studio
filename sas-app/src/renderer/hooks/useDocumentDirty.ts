import { useEffect, useState } from 'react';

/**
 * Subscribe to the main-process document dirty flag — true when the current
 * project has changes not yet written to its portable `.sas`. Drives the
 * ● / "Edited" indicator. The Save-changes prompt at quit / project-switch reads
 * the same flag on the main side.
 *
 * Defensive by design: `window.electronAPI.document` may be absent in some
 * render contexts (early mount before the preload bridge is ready, or test
 * harnesses that stub only part of the API). In that case the hook simply
 * reports "not dirty" and skips the subscription rather than throwing.
 */
export function useDocumentDirty(): boolean {
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    const api = window.electronAPI?.document;
    if (!api) return; // bridge not ready / not stubbed — report clean, no-op

    let mounted = true;

    // Subscribe before requesting the snapshot. Even a notification that repeats
    // the displayed value supersedes a potentially older response still in flight.
    let notified = false;
    const unsubscribe = api.onDirtyChanged?.((state) => {
      if (!mounted) return;
      notified = true;
      setDirty(state.dirty);
    });

    api
      .getDirtyState?.()
      .then((state) => {
        if (mounted && !notified) setDirty(state.dirty);
      })
      .catch(() => {
        /* The subscription remains active if the initial read fails. */
      });

    return () => {
      mounted = false;
      unsubscribe?.();
    };
  }, []);

  return dirty;
}
