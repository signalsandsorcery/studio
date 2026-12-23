import React, { useEffect, useState } from 'react';
import { toolPortNotice } from '../../shared/types/tool-port';

/** The sentence for a tool port that this app does not have, or null. Asked each time `open` turns true. */
export function useToolPortNotice(open: boolean): string | null {
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return undefined;
    let shown = true;
    const ask = window.electronAPI?.setup?.toolPortStatus;
    void ask?.()
      .then((s) => shown && setNotice(toolPortNotice(s)))
      .catch(() => undefined);
    return () => {
      shown = false;
    };
  }, [open]);
  return notice;
}

/** Says that assistants set to the tool port do not work in this copy of the app; nothing while they do. */
export const ToolPortNotice: React.FC<{ notice: string | null }> = ({ notice }) =>
  notice ? (
    <p role="status" className="text-xs text-yellow-400">
      {notice}
    </p>
  ) : null;
