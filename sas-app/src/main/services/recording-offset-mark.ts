/**
 * On Windows and Linux an older engine was given no time by the sound device, so it placed every recording late
 * by a fixed amount. A recording offset measured there has that amount in it and is too large with an engine that
 * is given the time. The saved offset is a bare number that cannot tell which engine it was measured with; so from
 * now on the engine's version and build are kept beside every offset that is set, and one without them is named as
 * old. An offset that Studio measured also keeps with which input and output: it is right for no others. The offset itself is
 * never changed.
 */
import { getEngineCapabilitiesSession } from './engine-capabilities';
import type { EngineIdentity } from './engine-identity';
import type { StaleLatency } from '../../shared/latency-calibration';
import type { MeasuredWith } from './measure-recording-delay';

export const OFFSET_MARK_KEY = 'audioDevice.recordingLatencyMeasuredWith';
/** The input and the output it was measured with; null for a number that somebody typed. */
export const OFFSET_DEVICES_KEY = 'audioDevice.recordingLatencyDevices';

interface MarkStore { get(key: string): unknown; set(key: string, value: unknown): void }

async function settings(): Promise<MarkStore | undefined> {
  return (await import('../config-store')).store as unknown as MarkStore | undefined;
}

/** The running engine as it names itself: its version, and its build (commit and time) where it says one. */
function runningEngine(): string {
  const identity = getEngineCapabilitiesSession() as EngineIdentity | null;
  return identity ? [identity.version, identity.buildId].filter(Boolean).join(' ') : 'unknown';
}

/** Keep with which engine the offset was set, and with which devices it was measured. */
export async function markRecordingOffset(devices: MeasuredWith | null = null): Promise<void> {
  try {
    const store = await settings();
    store?.set(OFFSET_MARK_KEY, runningEngine());
    store?.set(OFFSET_DEVICES_KEY, devices);
  } catch (err) {
    // The offset is saved; without the note it is only named as old once more.
    console.warn('[RecordingOffset] the engine could not be noted beside the offset:', err);
  }
}

/** True while the offset in use was measured with an older engine that placed recordings late on this system. */
export async function recordingOffsetIsOld(samples: number, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (samples === 0 || (platform !== 'win32' && platform !== 'linux')) return false;
  try {
    const store = await settings();
    return store !== undefined && typeof store.get(OFFSET_MARK_KEY) !== 'string';
  } catch {
    return false;
  }
}

/** The devices in use, as the engine names them; null where it names none. */
export interface DevicesInUse { input(): Promise<string | null>; output(): Promise<string | null> }

/** Why the offset in use should be measured again, or null. A device that the engine does not name says nothing. */
export async function staleRecordingOffset(samples: number, now: DevicesInUse, platform: NodeJS.Platform = process.platform): Promise<StaleLatency | null> {
  if (await recordingOffsetIsOld(samples, platform)) return 'oldEngine';
  try {
    const kept = (await settings())?.get(OFFSET_DEVICES_KEY) as Partial<MeasuredWith> | null | undefined;
    if (!kept) return null;
    const [input, output] = await Promise.all([now.input(), now.output()]);
    const other = (was: unknown, is: string | null): boolean => typeof was === 'string' && is !== null && was !== is;
    return other(kept.inputDeviceId, input) || other(kept.outputDeviceId, output) ? 'otherDevices' : null;
  } catch {
    return null;
  }
}
