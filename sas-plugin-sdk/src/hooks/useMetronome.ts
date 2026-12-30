/**
 * useMetronome — read, toggle, and subscribe to the audio engine's metronome / click track.
 *
 * Capability-gated: when the host omits `getMetronome` or `setMetronome`, the hook stays
 * inert (`available: false`, no calls) so recording plugins can hide the control cleanly.
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import type { PluginHost, PluginMetronomeState } from '../types/plugin-sdk.types';

export const METRONOME_UNSUPPORTED_REASON = 'This audio engine has no metronome.';

export interface MetronomeSnapshot {
  /** Host exposes both `getMetronome` and `setMetronome` (feature detection). */
  available: boolean;
  /** Whether the click track is currently enabled. Always false when `supported` is false. */
  enabled: boolean;
  /** Whether the active audio engine supports a metronome click. */
  supported: boolean;
  /** Whether a `setMetronome` request is currently in flight. */
  busy: boolean;
  /** Human-readable status or error message (e.g. while reading, unsupported reason, or failure). */
  note: string | null;
}

export interface MetronomeController {
  readonly snapshot: MetronomeSnapshot;
  start: () => () => void;
  refresh: () => Promise<void>;
  setEnabled: (enabled: boolean) => Promise<void>;
  toggle: () => Promise<void>;
}

export interface UseMetronomeResult extends MetronomeSnapshot {
  refresh: () => Promise<void>;
  setEnabled: (enabled: boolean) => Promise<void>;
  toggle: () => Promise<void>;
}

export function normalizeMetronomeState(state: PluginMetronomeState): {
  enabled: boolean;
  supported: boolean;
  note: string | null;
} {
  const supported = Boolean(state.supported);
  return {
    enabled: Boolean(supported && state.enabled),
    supported,
    note: supported ? null : (state.reason ?? METRONOME_UNSUPPORTED_REASON),
  };
}

function initialSnapshot(available: boolean): MetronomeSnapshot {
  return {
    available,
    enabled: false,
    supported: false,
    busy: false,
    note: available ? 'Reading the metronome…' : null,
  };
}

export function createMetronomeController(
  host: PluginHost | undefined,
  onChange: (snapshot: MetronomeSnapshot) => void,
): MetronomeController {
  const available = Boolean(
    host && typeof host.getMetronome === 'function' && typeof host.setMetronome === 'function',
  );
  let snapshot: MetronomeSnapshot = initialSnapshot(available);
  let disposed = false;

  const publish = (patch: Partial<MetronomeSnapshot>): void => {
    if (disposed) return;
    snapshot = { ...snapshot, ...patch };
    onChange(snapshot);
  };

  const refresh = async (): Promise<void> => {
    if (disposed || !available || !host || typeof host.getMetronome !== 'function') return;
    try {
      const state = await host.getMetronome();
      publish(normalizeMetronomeState(state));
    } catch (err: unknown) {
      publish({
        enabled: false,
        supported: false,
        note: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const setEnabled = async (next: boolean): Promise<void> => {
    if (
      disposed ||
      !available ||
      !host ||
      typeof host.setMetronome !== 'function' ||
      snapshot.busy ||
      !snapshot.supported
    ) {
      return;
    }
    publish({ busy: true });
    try {
      const state = await host.setMetronome(Boolean(next));
      publish(normalizeMetronomeState(state));
    } catch (err: unknown) {
      publish({
        note: err instanceof Error ? err.message : String(err),
      });
    } finally {
      publish({ busy: false });
    }
  };

  const toggle = async (): Promise<void> => {
    await setEnabled(!snapshot.enabled);
  };

  const start = (): (() => void) => {
    disposed = false;
    if (!available || !host) {
      return () => {
        disposed = true;
      };
    }
    void refresh();
    const unsub = host.onMetronomeChange?.(() => {
      if (!disposed) void refresh();
    });
    return () => {
      disposed = true;
      unsub?.();
    };
  };

  return {
    get snapshot(): MetronomeSnapshot {
      return snapshot;
    },
    start,
    refresh,
    setEnabled,
    toggle,
  };
}

export function useMetronome(host: PluginHost | undefined): UseMetronomeResult {
  const available = Boolean(
    host && typeof host.getMetronome === 'function' && typeof host.setMetronome === 'function',
  );
  const [state, setState] = useState<MetronomeSnapshot>(() => initialSnapshot(available));
  const controllerRef = useRef<MetronomeController | null>(null);

  useEffect(() => {
    const controller = createMetronomeController(host, setState);
    controllerRef.current = controller;
    setState(controller.snapshot);
    const dispose = controller.start();
    return () => {
      dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [host]);

  const refresh = useCallback(async (): Promise<void> => {
    await controllerRef.current?.refresh();
  }, []);

  const setEnabled = useCallback(async (enabled: boolean): Promise<void> => {
    await controllerRef.current?.setEnabled(enabled);
  }, []);

  const toggle = useCallback(async (): Promise<void> => {
    await controllerRef.current?.toggle();
  }, []);

  return {
    ...state,
    available,
    refresh,
    setEnabled,
    toggle,
  };
}
