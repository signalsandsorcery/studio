/** Web: the room this browser has for songs is running out. Said before a change is refused, while there is time to save copies. */
import React, { useEffect, useState } from 'react';
import { ROOM_WARNING, usedSongRoom } from '../services/browserStorageRoom';

const LOOK_EVERY_MS = 60_000;
/** Closed, it comes back only when this much more is used. */
const SAY_AGAIN_AFTER = 0.1;

export const StorageRoomNotice: React.FC = () => {
  const [used, setUsed] = useState(0);
  const [sayFrom, setSayFrom] = useState(ROOM_WARNING);
  useEffect(() => {
    const look = (): void => { if (document.visibilityState !== 'hidden') setUsed(usedSongRoom() ?? 0); };
    const first = setTimeout(look, 3000);
    const again = setInterval(look, LOOK_EVERY_MS);
    return () => { clearTimeout(first); clearInterval(again); };
  }, []);
  if (used < sayFrom) return null;
  return (
    <div role="status" data-testid="storage-room-notice"
      className="fixed bottom-24 sm:bottom-14 left-3 right-3 sm:right-auto sm:left-4 sm:max-w-sm z-[9998] sas-modal-frame rounded-md border border-sas-brass/60 bg-sas-panel text-sas-text px-3.5 py-2.5 shadow-2xl text-xs">
      <div className="font-display tracking-wide text-sm text-sas-text">Your browser is running out of room for songs</div>
      <p className="mt-1 text-sas-muted leading-relaxed">
        About {Math.round(used * 100)}% is used. When it is full, changes can no longer be saved. Save a copy of your songs
        as files with Save As, then delete the ones you do not need here.
      </p>
      <button type="button" onClick={() => setSayFrom(used + SAY_AGAIN_AFTER)}
        className="mt-2.5 min-h-[36px] sm:min-h-0 px-2.5 py-1 rounded border border-sas-border hover:border-sas-accent transition-colors">Close</button>
    </div>
  );
};
