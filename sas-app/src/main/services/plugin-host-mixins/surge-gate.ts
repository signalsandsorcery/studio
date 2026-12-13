/**
 * Surge XT availability methods (SDK 2.45.0) — the panel-prerequisite gate.
 *
 * Thin wrappers over the app's SurgeManager (the same machinery behind the
 * setup wizard and the connection panel's Install button). The livecode
 * "Code" panel blocks on `getSurgeXtStatus` and drives `installSurgeXt`;
 * status/progress changes stream through `onSurgeXtStatus`.
 *
 * surge-manager is imported LAZILY — it pulls `electron` (app/dialog) into
 * the module graph at import time, which breaks plugin-host test suites that
 * don't mock it. Same rationale as the lazy require in host-services.
 */

import type { SurgeXtStatus, UnsubscribeFn } from '../../../shared/types/plugin-sdk.types';
import type { SurgeStatus } from '../../surge-manager';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/** Map the manager's rich status onto the SDK's panel-facing shape. */
export function mapSurgeStatus(status: SurgeStatus): SurgeXtStatus {
  return {
    installed: status.installed,
    installing: status.installing,
    ...(status.error ? { progressMessage: status.error } : {}),
  };
}

type SurgeManagerModule = typeof import('../../surge-manager');

async function loadSurgeManager(): Promise<SurgeManagerModule> {
  return import('../../surge-manager');
}

export function SurgeGateMethods<TBase extends GConstructor>(Base: TBase) {
  return class SurgeGate extends Base {
    async getSurgeXtStatus(): Promise<SurgeXtStatus> {
      const { getSurgeManager } = await loadSurgeManager();
      const manager = getSurgeManager();
      let status = manager.getStatus();
      // A cold "not installed" reading may just mean nothing checked yet this
      // session — refresh once before gating a panel on it.
      if (!status.installed && !status.checking && !status.installing) {
        status = await manager.checkInstallation().catch(() => manager.getStatus());
      }
      return mapSurgeStatus(status);
    }

    async installSurgeXt(): Promise<{ success: boolean; error?: string }> {
      const { getSurgeManager } = await loadSurgeManager();
      const manager = getSurgeManager();
      try {
        const ok = await manager.installSurge();
        if (ok) return { success: true };
        const { error } = manager.getStatus();
        return { success: false, ...(error ? { error } : {}) };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    onSurgeXtStatus(listener: (status: SurgeXtStatus) => void): UnsubscribeFn {
      let unsubscribe: (() => void) | null = null;
      let cancelled = false;
      void loadSurgeManager()
        .then(({ getSurgeManager }) => {
          if (cancelled) return;
          const manager = getSurgeManager();
          unsubscribe = manager.onStatusChange((s) => listener(mapSurgeStatus(s)));
          // Seed subscribers with the current state immediately.
          listener(mapSurgeStatus(manager.getStatus()));
        })
        .catch(() => {});
      return () => {
        cancelled = true;
        unsubscribe?.();
        unsubscribe = null;
      };
    }
  };
}
