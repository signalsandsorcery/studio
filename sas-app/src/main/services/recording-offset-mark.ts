/**
 * On Windows and Linux an older engine was given no time by the sound device, so it placed every recording late
 * by a fixed amount. A recording offset measured there has that amount in it and is too large with an engine that
 * is given the time. The saved offset is a bare number that cannot tell which engine it was measured with; so from
 * now on the engine's version and build are kept beside every offset that is set, and one without them is named as
 * old. The offset itself is never changed.
 */
import { getEngineCapabilitiesSession } from './engine-capabilities';
import type { EngineIdentity } from './engine-identity';

export const OFFSET_MARK_KEY = 'audioDevice.recordingLatencyMeasuredWith';

interface MarkStore { get(key: string): unknown; set(key: string, value: unknown): void }

async function settings(): Promise<MarkStore | undefined> {
  return (await import('../config-store')).store as unknown as MarkStore | undefined;
}

/** The running engine as it names itself: its version, and its build (commit and time) where it says one. */
function runningEngine(): string {
  const identity = getEngineCapabilitiesSession() as EngineIdentity | null;
  return identity ? [identity.version, identity.buildId].filter(Boolean).join(' ') : 'unknown';
}

/** Keep with which engine the offset was set. */
export async function markRecordingOffset(): Promise<void> {
  try {
    (await settings())?.set(OFFSET_MARK_KEY, runningEngine());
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
