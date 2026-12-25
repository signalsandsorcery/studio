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
      className="fixed bottom-24 sm:bottom-4 left-3 right-3 sm:right-auto sm:left-4 sm:max-w-sm z-[9998] rounded border border-sas-border bg-sas-panel text-sas-text px-3 py-2 shadow-lg text-xs">
      This computer cannot play all of this at once. Freeze some tracks to make room.
    </div>
  );
};
