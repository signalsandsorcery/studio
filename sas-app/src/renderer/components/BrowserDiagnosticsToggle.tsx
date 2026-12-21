import React, { useEffect, useState } from 'react';
import { startDiagnostics, type UploadState } from '../services/browserDiagnostics';

const labels: Record<UploadState, string> = {
  starting: 'Connecting…',
  sending: 'Connected',
  retrying: 'Retrying…',
  unavailable: 'Unavailable',
};

export function BrowserDiagnosticsToggle({ account, visible }: { account: string; visible: boolean }) {
  const key = 'sas-web-diagnostics:' + account;
  const [enabled, setEnabled] = useState(() => {
    try { return sessionStorage.getItem(key) === 'on'; } catch { return false; }
  });
  const [status, setStatus] = useState<UploadState>('starting');

  useEffect(() => {
    if (!enabled) return;
    setStatus('starting');
    try {
      return startDiagnostics(setStatus);
    } catch {
      setStatus('unavailable');
    }
  }, [enabled]);

  if (!visible) return null;
  return (
    <label className="block p-3 text-xs border-b border-sas-border">
      <input type="checkbox" checked={enabled} onChange={event => {
        const checked = event.target.checked;
        setEnabled(checked);
        try {
          if (checked) sessionStorage.setItem(key, 'on');
          else sessionStorage.removeItem(key);
        } catch { /* Consent applies to this page only when storage is disabled. */ }
      }} /> Share diagnostics
      <span className="block mt-1 text-sas-muted">
        Send action, audio status and error codes from this tab for agent debugging.
      </span>
      {enabled && <span role="status">{labels[status]}</span>}
    </label>
  );
}
