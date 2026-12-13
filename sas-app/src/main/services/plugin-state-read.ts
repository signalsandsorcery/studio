/**
 * Trusted plugin-state reads (S-023, 2026-09-26).
 *
 * A raw state read (`plugin.getRawState`) is not always the plugin's real,
 * current state:
 *
 *   - A bridged (sandboxed) plugin applies a queued state ASYNCHRONOUSLY in
 *     its child process. A live read is ordered after the apply on the
 *     child's message thread. But when that thread is busy past the quick
 *     timeout, the engine falls back to the child's last snapshot, then to
 *     the proxy cache. Either can be a pre-apply blob.
 *   - Some loaders (Kontakt 8) answer with a transitional stub while a patch
 *     is still loading.
 *
 * Writing such a read into a durable copy (a freeze snapshot, an FX blob) is
 * how a good patch gets replaced by a default one. So durable captures read
 * the state until two consecutive reads agree, and treat a doubtful read as
 * "no read". Engines that tag a read's provenance (`source`) are honoured: any
 * source other than 'live' counts as doubt.
 */

import type { BridgeResult } from '../../audio-engine/bridge-interface';
import { md5OfString } from './bundle-integrity';
import { hostAutomationOf, hostMixOf, type HostAutomation, type PluginHostMix } from './plugin-host-mix';

/** `plugin.getRawState` payload. `source` is optional (engine provenance tag); `host` = its Dry/Wet (S-109). */
export interface RawStateReadPayload {
  state: string;
  source?: string;
  host?: PluginHostMix | null;
}

/** Minimal engine surface for raw state reads. */
export interface RawStateReadEngine {
  getRawPluginState(trackId: string, pluginIndex: number): Promise<BridgeResult<RawStateReadPayload>>;
}

/** Minimal engine surface for ValueTree (built-in plugin) state reads. */
export interface ValueTreeStateReadEngine {
  getPluginState(trackId: string, pluginIndex: number): Promise<BridgeResult<string>>;
}

export interface StableStateRead {
  state: string;
  md5: string;
  /** True when two consecutive reads agreed byte for byte. */
  stable: boolean;
  /** How many reads it took. */
  reads: number;
  /** S-110: the plugin's Dry/Wet from the last read (null: a built-in, or an engine without S-109). */
  host?: PluginHostMix | null;
}

/**
 * One raw read. Returns null for a failed, empty or doubtful read: an engine
 * error, an empty blob, or a `source` other than 'live'.
 */
export async function readRawStateOnce(
  engine: RawStateReadEngine,
  trackId: string,
  pluginIndex: number
): Promise<string | null> {
  return (await readRawRecipeOnce(engine, trackId, pluginIndex))?.state ?? null;
}

/**
 * One raw read with the plugin's Dry/Wet (S-110) and which of them are
 * automated (S-122/S-123; null when the engine doesn't say); null as readRawStateOnce.
 */
export async function readRawRecipeOnce(
  engine: RawStateReadEngine,
  trackId: string,
  pluginIndex: number
): Promise<{ state: string; host: PluginHostMix | null; automated: HostAutomation | null } | null> {
  try {
    const result = await engine.getRawPluginState(trackId, pluginIndex);
    if (!result.ok || !result.data) return null;
    const { state, source } = result.data;
    if (typeof state !== 'string' || state.length === 0) return null;
    if (source !== undefined && source !== 'live') return null;
    return { state, host: hostMixOf(result.data.host), automated: hostAutomationOf(result.data.host) };
  } catch {
    return null;
  }
}

/** One ValueTree read (built-in plugins). Null on failure/empty. */
export async function readValueTreeStateOnce(
  engine: ValueTreeStateReadEngine,
  trackId: string,
  pluginIndex: number
): Promise<string | null> {
  try {
    const result = await engine.getPluginState(trackId, pluginIndex);
    if (!result.ok || typeof result.data !== 'string' || result.data.length === 0) return null;
    return result.data;
  } catch {
    return null;
  }
}

/**
 * Read until two consecutive reads agree, for at most `maxReads` reads.
 *
 * - Returns null when any read fails, since a durable copy must never be
 *   built from a failed read.
 * - When the reads never agree, returns the LAST read with `stable: false`.
 *   Some plugins serialize non-deterministically, and the caller decides
 *   whether that is acceptable.
 */
export async function readStableState(
  readOnce: () => Promise<string | null>,
  maxReads: number = 3
): Promise<StableStateRead | null> {
  let previous = await readOnce();
  if (previous === null) return null;
  for (let reads = 2; reads <= maxReads; reads += 1) {
    const next = await readOnce();
    if (next === null) return null;
    if (next === previous) {
      return { state: next, md5: md5OfString(next), stable: true, reads };
    }
    previous = next;
  }
  return { state: previous, md5: md5OfString(previous), stable: false, reads: maxReads };
}

/** Stable raw read of one plugin (see readStableState), with its Dry/Wet from the last read (S-110). */
export async function readStableRawState(
  engine: RawStateReadEngine,
  trackId: string,
  pluginIndex: number,
  maxReads: number = 3
): Promise<StableStateRead | null> {
  let host: PluginHostMix | null = null;
  const read = await readStableState(async (): Promise<string | null> => {
    const once = await readRawRecipeOnce(engine, trackId, pluginIndex);
    if (once) host = once.host;
    return once?.state ?? null;
  }, maxReads);
  return read ? { ...read, host } : null;
}
