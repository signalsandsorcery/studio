/** Web: another tab changed this project. This page refuses every edit from then on, so it says so at once. */
import React, { useEffect, useState } from 'react';
import { changedInAnotherTab } from '../services/browserProjectSession';

export const OtherTabNotice: React.FC = () => {
  const [changed, setChanged] = useState(changedInAnotherTab);
  useEffect(() => {
    // The browser sends `storage` to the other tabs only. A write that was refused there puts the old value back.
    const again = (): void => setChanged(changedInAnotherTab());
    window.addEventListener('storage', again);
    window.addEventListener('pageshow', again);
    return () => {
      window.removeEventListener('storage', again);
      window.removeEventListener('pageshow', again);
    };
  }, []);
  if (!changed) return null;
  return (
    <div role="alert" data-testid="other-tab-notice"
      className="fixed bottom-4 left-3 right-3 sm:left-auto sm:right-4 sm:max-w-sm z-[9999] rounded border border-sas-accent bg-sas-panel text-sas-text px-3 py-2 shadow-lg text-xs">
      <div className="font-semibold">This project changed in another tab</div>
      <p className="mt-1 text-sas-muted">Nothing you change here is saved until you load the latest version.</p>
      <button type="button" onClick={() => window.location.reload()} className="mt-2 min-h-[36px] sm:min-h-0 px-2 py-1 rounded border border-sas-border">Load the latest</button>
    </div>
  );
};
