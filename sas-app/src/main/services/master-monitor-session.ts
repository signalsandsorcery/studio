/** Engine-session admission for the global monitor chain; no project binding, settings reads, or engine start. */
import { getEngineCapabilities, getEngineCapabilitiesSession } from './engine-capabilities';
import { composeCoreOperationGuards, CoreOperationCancelledError, currentCoreOperationGuard, runInCoreOperationGuard } from './core-operation-guard';

export interface MonitorSession {
  key: object;
  supportsFx: boolean;
  check(): void;
}
const sessionKeys = new WeakMap<object, WeakMap<object, object>>();
let refusedSession: object | null = null;
export class MonitorFxUnsupportedError extends Error {}

/** A positive core inventory must belong to this exact engine start, never a previous process of the same kind. */
export function monitorSession(): MonitorSession | null {
  try {
    // Lazy: importing the monitor persistence service must not start an engine or introduce another startup cycle.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { getAudioEngineManager } = require('./audio-engine-manager') as typeof import('./audio-engine-manager');
    const manager = getAudioEngineManager();
    // The engine is always the core (EngineKind = 'core', D-672): the session is its identity plus this start's inventory.
    const caps = getEngineCapabilities();
    const identity = manager.getIdentity();
    if (!identity || caps.source !== 'system.methods' || getEngineCapabilitiesSession() !== identity) return null;
    let inventories = sessionKeys.get(identity);
    if (!inventories) { inventories = new WeakMap(); sessionKeys.set(identity, inventories); }
    const key = inventories.get(caps) ?? {};
    inventories.set(caps, key);
    return {
      key, supportsFx: caps.flags.masterMonitor && refusedSession !== key,
      check: (): void => {
        if (manager.getIdentity() !== identity || getEngineCapabilities() !== caps || getEngineCapabilitiesSession() !== identity) {
          throw new CoreOperationCancelledError('The engine session changed while the monitor operation was waiting; saved monitoring settings were kept.');
        }
      },
    };
  } catch { return null; }
}

/** Admission composes any caller constraint; the transport captures this same check for queued/retried writes. */
export function inMonitorSession<T>(session: MonitorSession, work: () => Promise<T>): Promise<T> {
  const check = composeCoreOperationGuards(currentCoreOperationGuard(), session.check);
  return runInCoreOperationGuard(check, async () => {
    check(); const value = await work(); check(); return value;
  });
}
export function monitorFxRefused(session: MonitorSession): boolean { return refusedSession === session.key; }
export const MONITOR_FX_UNAVAILABLE = 'The monitor FX chain is not supported by the current engine session; saved monitoring settings were kept.';


export async function monitorCall<T>(session: MonitorSession, work: () => Promise<T>): Promise<T> {
  session.check();
  const result = await work();
  session.check();
  const r = result as { ok?: boolean; errorCode?: string; error?: string };
  if (r.ok === false && (r.errorCode === 'METHOD_NOT_FOUND' || r.errorCode === 'MASTER_MONITOR_UNAVAILABLE' || r.error?.includes('MASTER_MONITOR_UNAVAILABLE'))) {
    refusedSession = session.key;
    throw new MonitorFxUnsupportedError('This engine session does not support the monitor FX chain; saved monitoring settings were kept.');
  }
  return result;
}
