/** Web: too much plays at once for this computer. Said while it lasts, once a minute at most. */
import React, { useEffect, useState } from 'react';
import { cannotKeepUp, LOAD_EVENT } from '../services/browserLoadWatch';

export const LoadNotice: React.FC = () => {
  const [behind, setBehind] = useState(cannotKeepUp);
  useEffect(() => {
    const again = (): void => setBehind(cannotKeepUp());
    window.addEventListener(LOAD_EVENT, again);
    return () => window.removeEventListener(LOAD_EVENT, again);
  }, []);
  if (!behind) return null;
  return (
    <div role="status" data-testid="load-notice"
      className="fixed bottom-24 sm:bottom-14 left-3 right-3 sm:right-auto sm:left-4 sm:max-w-sm z-[9998] sas-modal-frame rounded-md border border-sas-brass/50 bg-sas-panel text-sas-text px-3.5 py-2.5 shadow-2xl text-xs">
      <span className="text-sas-brass mr-1.5" aria-hidden="true">◆</span>
      This computer cannot play all of this at once. Freeze some tracks to make room.
    </div>
  );
};
