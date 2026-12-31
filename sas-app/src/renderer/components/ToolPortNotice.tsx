import React, { useEffect, useState } from 'react';
import { toolPortNotice, toolPortOf, type ToolPortStatus } from '../../shared/types/tool-port';

/** The tool port, and the sentence for one that this app does not have, or null. Asked each time `open` turns true. */
export function useToolPort(open: boolean): { port: number; notice: string | null } {
  const [status, setStatus] = useState<ToolPortStatus | null>(null);
  useEffect(() => {
    if (!open) return undefined;
    let shown = true;
    const ask = window.electronAPI?.setup?.toolPortStatus;
    void ask?.()
      .then((s) => shown && setStatus(s))
      .catch(() => undefined);
    return () => {
      shown = false;
    };
  }, [open]);
  return { port: toolPortOf(status), notice: toolPortNotice(status) };
}

/** Says that assistants set to the tool port do not work in this copy of the app; nothing while they do. */
export const ToolPortNotice: React.FC<{ notice: string | null }> = ({ notice }) =>
  notice ? (
    <p role="status" className="text-xs text-yellow-400">
      {notice}
    </p>
  ) : null;
