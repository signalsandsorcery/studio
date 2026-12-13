import type { ArrangementClipboard } from '@signalsandsorcery/arranger-contract';
import type { ArrangerTool } from '@signalsandsorcery/arranger-ui';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { ArrangementClipboardChangedEvent } from '../../../shared/types/arrangement-editor.types';

/**
 * The editor's session state (S-097, D-048):
 *  - the CLIPBOARD lives in the main process (one per app session, across
 *    the project's arrangements, shared with the agents' arrangement_copy /
 *    arrangement_paste); this hook mirrors it and writes the editor's ⌘C / ⌘X;
 *  - the pointer TOOL (Select / Draw) is kept for the session, across
 *    arrangement and project switches (a pane remount keeps it).
 */
export function useArrangementClipboard(
  projectId: string | null,
  /** An agent's arrangement_copy filled it (the editor says so quietly). */
  onAgentCopy?: (label: string) => void
): [ArrangementClipboard | null, (next: ArrangementClipboard | null) => void] {
  const api = typeof window !== 'undefined' ? window.electronAPI?.arrangement : undefined;
  const [clipboard, setClipboard] = useState<ArrangementClipboard | null>(null);
  const agentCopy = useRef(onAgentCopy);
  agentCopy.current = onAgentCopy;

  useEffect(() => {
    setClipboard(null);
    if (!api?.clipboardGet || !projectId) return undefined; // (a bridge without the clipboard: nothing to mirror)
    let alive = true;
    void api
      .clipboardGet()
      .then((reply) => {
        if (alive && reply?.ok) setClipboard(reply.data ?? null);
      })
      .catch(() => undefined);
    const off = api.on('arrangement:clipboard-changed', (e: ArrangementClipboardChangedEvent): void => {
      if (e.projectId !== projectId) return;
      setClipboard(e.clipboard);
      if (e.source === 'agent' && e.clipboard) agentCopy.current?.(e.clipboard.label);
    });
    return (): void => {
      alive = false;
      off();
    };
  }, [api, projectId]);

  const set = useCallback(
    (next: ArrangementClipboard | null): void => {
      setClipboard(next);
      if (api?.clipboardSet) void api.clipboardSet(next).catch(() => undefined);
    },
    [api]
  );
  return [clipboard, set];
}

let sessionTool: ArrangerTool = 'select';

/** The pointer tool, kept for the app session. */
export function useSessionTool(): [ArrangerTool, (tool: ArrangerTool) => void] {
  const [tool, setTool] = useState<ArrangerTool>(sessionTool);
  const set = useCallback((next: ArrangerTool): void => {
    sessionTool = next;
    setTool(next);
  }, []);
  return [tool, set];
}

/** Tests: back to the default tool. */
export function resetSessionToolForTests(): void {
  sessionTool = 'select';
}
