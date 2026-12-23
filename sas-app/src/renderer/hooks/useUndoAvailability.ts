/**
 * Whether the top bar's Undo and Redo buttons have a step to take (#683 row 83).
 *
 * The buttons follow the history whichever door made the edit: the page's own controls, the page API, an agent's
 * tool, another client. So the state is read again on every change of the document (`core:document-changed`, both
 * hosts), on the older `mutations:tool-executed` signal of an agent's tool, on a project switch (another project,
 * another history) and on `edit:undo-changed` (sent after an undo or a redo, and by Web's own history). Signals the
 * page already receives: nothing is polled. A button that stays grey after an edit hides a step that exists.
 */
import { useEffect, useState } from 'react';
import { CORE_DOCUMENT_CHANGED, windowDomainEvents } from '../utils/core-document-reload';

export interface UndoAvailability { canUndo: boolean; canRedo: boolean; /** Why a grey Undo has nothing left, when there was more. */ olderGone: string | null }

export function useUndoAvailability(): UndoAvailability {
  const [state, setState] = useState<UndoAvailability>({ canUndo: false, canRedo: false, olderGone: null });
  useEffect(() => {
    let cancelled = false;
    let latest = 0;
    const refresh = async (): Promise<void> => {
      const api = window.electronAPI?.undo;
      if (!api) return;
      // Two reads can be away at once (an edit and its re-read): only the answer to the newest question is shown.
      const asked = ++latest;
      try {
        const [canUndo, canRedo] = await Promise.all([api.canUndo(), api.canRedo()]);
        const olderGone = canUndo ? null : await api.olderStepsGone?.().catch(() => null) ?? null;
        if (cancelled || asked !== latest) return;
        setState(prev => (prev.canUndo === !!canUndo && prev.canRedo === !!canRedo && prev.olderGone === olderGone
          ? prev : { canUndo: !!canUndo, canRedo: !!canRedo, olderGone }));
      } catch {
        /* non-fatal: the buttons keep what they showed */
      }
    };
    const onChanged = (): void => { void refresh(); };
    const offDocument = windowDomainEvents()?.onDomainEvent?.(CORE_DOCUMENT_CHANGED, onChanged);
    const offTool = (window.electronAPI as { mutations?: { onToolExecuted?: (cb: () => void) => () => void } } | undefined)
      ?.mutations?.onToolExecuted?.(onChanged);
    window.addEventListener('edit:undo-changed', onChanged);
    window.addEventListener('projectSwitched', onChanged);
    void refresh();
    return () => {
      cancelled = true;
      offDocument?.();
      offTool?.();
      window.removeEventListener('edit:undo-changed', onChanged);
      window.removeEventListener('projectSwitched', onChanged);
    };
  }, []);
  return state;
}
