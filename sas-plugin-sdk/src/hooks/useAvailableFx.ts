/**
 * The list of effects an open picker offers. Read from the host's cache and kept; an empty one is asked for again when
 * the picker opens next, and one that is still being scanned stays "loading" until it is there.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { whenScanned } from './when-scanned';
import type { InstrumentDescriptor, PluginHost } from '../types/plugin-sdk.types';

export function useAvailableFx(host: PluginHost, open: boolean): {
  availableFx: InstrumentDescriptor[];
  fxLoading: boolean;
  /**
   * Re-walks the plugin directories and clears the engine's failed-probe blacklist, so a plugin installed mid-session or
   * blacklisted by an earlier crash appears without a restart. A host before 2.40 reads its cache.
   */
  refreshFx: () => void;
} {
  const [availableFx, setAvailableFx] = useState<InstrumentDescriptor[]>([]);
  const [fxLoading, setFxLoading] = useState(false);
  const loaded = useRef(false);

  useEffect(() => {
    if (!open || loaded.current || !host.getAvailableFx) return undefined;
    let over = false;
    setFxLoading(true);
    whenScanned(() => host.getAvailableFx!(), () => over)
      .then((list) => {
        if (over) return;
        setAvailableFx(list);
        loaded.current = list.length > 0;
      })
      // Scan unavailable — the picker shows its empty state.
      .catch(() => undefined)
      .finally(() => {
        if (!over) setFxLoading(false);
      });
    return () => {
      over = true;
      setFxLoading(false);
    };
  }, [host, open]);

  const refreshFx = useCallback((): void => {
    if (!host.getAvailableFx) return;
    void (async () => {
      setFxLoading(true);
      try {
        const list = await (host.rescanAvailableFx ? host.rescanAvailableFx() : host.getAvailableFx!());
        setAvailableFx(list);
        loaded.current = list.length > 0;
      } catch {
        // The list stays as it was.
      } finally {
        setFxLoading(false);
      }
    })();
  }, [host]);

  return { availableFx, fxLoading, refreshFx };
}
