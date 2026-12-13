/**
 * useFreezeOperationState — S-255 (Steve, D-104).
 *
 * Main owns one busy state per freeze operation (a scene's ❄, Freeze ALL, an
 * agent's freeze): from before its first track's playback stop until its last
 * track completes or errors. Every Play surface reads it to disable itself
 * with the progress ("Freezing 2/3…"); main refuses a Play that gets through
 * anyway (FREEZE_IN_PROGRESS), so this is the visible half, not the guard.
 */

import { useEffect, useState } from 'react';
import { IDLE_FREEZE_OPERATION, type FreezeOperationSnapshot } from '../../shared/types/freeze-operation.types';

interface FreezeOperationApi {
  getFreezeOperation?: () => Promise<FreezeOperationSnapshot>;
  onFreezeOperation?: (callback: (snapshot: FreezeOperationSnapshot) => void) => () => void;
}

function freezeApi(): FreezeOperationApi | null {
  if (typeof window === 'undefined') return null;
  const api = (window as unknown as { electronAPI?: { projectBinding?: FreezeOperationApi } }).electronAPI;
  return api?.projectBinding ?? null;
}

export function useFreezeOperationState(): FreezeOperationSnapshot {
  const [state, setState] = useState<FreezeOperationSnapshot>(IDLE_FREEZE_OPERATION);

  useEffect(() => {
    const api = freezeApi();
    if (!api?.onFreezeOperation) return undefined;
    let live = true;
    let pushed = false;
    const off = api.onFreezeOperation((snapshot: FreezeOperationSnapshot): void => {
      pushed = true;
      if (live) setState(snapshot);
    });
    // Mounted mid-freeze: the begin push already went by. A push that lands first is newer.
    void api
      .getFreezeOperation?.()
      .then((snapshot: FreezeOperationSnapshot): void => {
        if (live && !pushed && snapshot) setState(snapshot);
      })
      .catch((): void => undefined);
    return (): void => {
      live = false;
      off();
    };
  }, []);

  return state;
}
