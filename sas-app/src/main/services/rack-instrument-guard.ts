/**
 * Structural detection of instrument plugins already present in a track's
 * rack.
 *
 * Why this exists: engine.loadPlugin() always INSERTS a new instance — it
 * never dedupes — and with no explicit index it inserts just before the
 * Volume & Pan plugin, i.e. at the tail of the FX section. Any caller that
 * "restores" an instrument onto a REUSED engine track without checking the
 * rack first therefore appends one more instrument per call. Default-Surge
 * tracks (tracks.instrument_plugin_id = NULL) hit this on every project
 * reopen, and long-frozen tracks accumulated six zombie Surge XT instances
 * this way (2026-08-31, sci-trance) — inaudible while the frozen chain was
 * disabled, then the stack replaced the real instrument's audio with silence
 * after an instrument swap.
 *
 * Classification is structural, not name-pattern: a rack entry counts as an
 * instrument only when the plugin scan cache recognises its stable scan
 * identifier (or, for engines that do not emit identifiers, its exact name)
 * as a scanned instrument. Internal plugins (Level Meter, Volume & Pan,
 * sampler) are never classified here — callers that must handle the built-in
 * sampler keep their own slot-0 handling.
 */

import type { PluginInfo } from '../../audio-engine/bridge-interface';
import { readPluginListStrict, type StrictPluginListEngine } from './sampler-ensure';
import { planFromRackInstruments, type RackInstrumentEntry, type ReusedTrackInstrumentPlan } from './rack-instrument-pure';

// S-550 A2: the decision is pure (rack-instrument-pure.ts); the names stay importable from here.
export {
  DEFAULT_INSTRUMENT_ID,
  dbPresetFitsReusedInstrument,
  planFromRackInstruments,
  rackInstrumentsInSync,
  type RackInstrumentEntry,
  type ReusedTrackInstrumentPlan,
} from './rack-instrument-pure';

export type InstrumentClassifier = (
  plugin: Pick<PluginInfo, 'name' | 'identifier' | 'type'>
) => Promise<boolean>;

/** Minimal engine surface this module needs — keeps tests free of the full EngineClient. */
export interface PluginListSource {
  getPluginList(
    trackId: string
  ): Promise<{ ok: boolean; data?: PluginInfo[]; error?: string }>;
}

/**
 * Default classifier: asks the plugin scan cache whether the entry is a known
 * instrument. Identifier lookup first (the only id that is stable across
 * machines), exact-name lookup as the fallback for engines/rows without one.
 */
export const scanCacheInstrumentClassifier: InstrumentClassifier = async (
  plugin
): Promise<boolean> => {
  if (plugin.type === 'internal') {
    return false;
  }
  const { pluginScanCache } = await import('./plugin-scan-cache');
  if (plugin.identifier) {
    const byId = await pluginScanCache.getInstrumentByPluginId(plugin.identifier);
    if (byId) {
      return true;
    }
  }
  const byName = await pluginScanCache.getInstrumentByName(plugin.name);
  return byName !== undefined;
};

/**
 * Engine itemIDs (`pluginId`) of the EXTERNAL plugins in an already-read chain
 * that classify as instruments (S-037: the frozen-chain guard and the
 * duplicate-Sampler repair). Internal plugins are never classified here (the
 * built-in Sampler is recognised structurally by its callers). A classifier
 * error counts as not-an-instrument.
 */
export async function classifyExternalInstrumentIds(
  plugins: ReadonlyArray<Pick<PluginInfo, 'name' | 'identifier' | 'type' | 'pluginId'>>,
  classify: InstrumentClassifier = scanCacheInstrumentClassifier
): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const plugin of plugins) {
    if (plugin.type === 'internal') continue;
    try {
      if (await classify(plugin)) ids.add(plugin.pluginId);
    } catch {
      /* unknown to the scan cache: not counted */
    }
  }
  return ids;
}

/**
 * List every plugin in the track's rack that classifies as an instrument,
 * in rack order. Returns [] when the rack cannot be read — callers treat the
 * guard as best-effort and fall back to their legacy behavior.
 *
 * Never decide a LOAD on it: [] also means "could not read". Use
 * `findRackInstrumentsStrict` (reads) or `rackInstrumentsIn` (a chain already
 * read strictly). Since S-042 no production path calls it.
 */
export async function findRackInstruments(
  engine: PluginListSource,
  trackId: string,
  classify: InstrumentClassifier = scanCacheInstrumentClassifier
): Promise<RackInstrumentEntry[]> {
  let list: Awaited<ReturnType<PluginListSource['getPluginList']>>;
  try {
    list = await engine.getPluginList(trackId);
  } catch {
    return [];
  }
  if (!list.ok || !list.data) {
    return [];
  }
  const found: RackInstrumentEntry[] = [];
  for (const plugin of list.data) {
    let isInstrument = false;
    try {
      isInstrument = await classify(plugin);
    } catch {
      // Best-effort guard: an unreadable scan cache must never break the
      // caller (project load, instrument swap) — treat as not-an-instrument.
      isInstrument = false;
    }
    if (isInstrument) {
      found.push({
        index: plugin.index,
        name: plugin.name,
        identifier: plugin.identifier,
        enabled: plugin.enabled,
      });
    }
  }
  return found;
}

/**
 * `findRackInstruments`, but a rack that cannot be read is REPORTED, never
 * "no instruments" (S-040, D-027). A timed-out plugin.list is retried once
 * with the longer budget (`readPluginListStrict`). Callers that would LOAD an
 * instrument on an empty answer must use this one: loadPlugin always inserts,
 * so a failed read taken for an empty rack stacked a second instrument.
 */
export async function findRackInstrumentsStrict(
  engine: StrictPluginListEngine,
  trackId: string,
  classify: InstrumentClassifier = scanCacheInstrumentClassifier
): Promise<{ ok: true; instruments: RackInstrumentEntry[] } | { ok: false; error: string }> {
  let read: Awaited<ReturnType<typeof readPluginListStrict>>;
  try {
    read = await readPluginListStrict(engine, trackId);
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!read.ok) return { ok: false, error: read.error };
  return { ok: true, instruments: await rackInstrumentsIn(read.plugins, classify) };
}

/**
 * The instruments of a chain the caller ALREADY read (strictly), in rack
 * order: no second plugin.list, so no second read that could fail and answer
 * "none" (S-042: setTrackInstrument's zombie sweep). A classifier error counts
 * as not-an-instrument.
 */
export async function rackInstrumentsIn(
  plugins: ReadonlyArray<Pick<PluginInfo, 'index' | 'name' | 'identifier' | 'type' | 'enabled'>>,
  classify: InstrumentClassifier = scanCacheInstrumentClassifier
): Promise<RackInstrumentEntry[]> {
  const instruments: RackInstrumentEntry[] = [];
  for (const plugin of plugins) {
    let isInstrument = false;
    try {
      isInstrument = await classify(plugin);
    } catch {
      isInstrument = false; // an unreadable scan cache never breaks the caller (project load)
    }
    if (isInstrument) {
      instruments.push({ index: plugin.index, name: plugin.name, identifier: plugin.identifier, enabled: plugin.enabled });
    }
  }
  return instruments;
}

/**
 * The loader's instrument step for a track REUSED from the .sasproj
 * (engine-load, synth-track:load-to-engine). The rack is read strictly: an
 * unreadable rack is a skip, never "no instrument" (loading on it stacked a
 * second instrument on the reused track, D-027).
 */
export async function planReusedTrackInstrument(
  engine: StrictPluginListEngine,
  trackId: string,
  classify: InstrumentClassifier = scanCacheInstrumentClassifier
): Promise<ReusedTrackInstrumentPlan> {
  const rack = await findRackInstrumentsStrict(engine, trackId, classify);
  if (!rack.ok) return { kind: 'skip', reason: rack.error };
  return planFromRackInstruments(rack.instruments);
}

/** Engine surface for rack repair: list + remove. */
export interface RackInstrumentSweepTarget extends PluginListSource {
  removePlugin(trackId: string, index: number): Promise<{ ok: boolean; error?: string }>;
}

export interface RackInstrumentSweepOptions {
  /**
   * Per-instance ids (PluginInfo.pluginId — engine itemIDs) that were in
   * the rack BEFORE the load being reconciled. Instruments carrying one of
   * these are pre-existing and left alone (the pre-load sweep owns them);
   * only NEW instances other than the one at keepIndex are removed. An
   * instrument with no per-instance id cannot be told apart and is left
   * alone too. Omit to sweep every instrument except keepIndex.
   */
  preExistingInstanceIds?: ReadonlySet<string>;
}

export interface RackInstrumentSweepResult {
  removed: RackInstrumentEntry[];
  failed: RackInstrumentEntry[];
}

/**
 * Enforce the rack invariant "exactly one instrument per track" after a load:
 * remove every classified instrument except the one at `keepIndex`, highest
 * index first so the indices recorded from the single listing stay valid
 * while sweeping.
 *
 * Why: engine.loadPlugin() inserts and never dedupes, and a load the transport
 * timed out on still lands in the rack when the engine finishes — so a retry
 * left two Kontakt 8 instances on one track (2026-09-04). Instrument plugins
 * take no audio input, so the EMPTY duplicate downstream replaced the patched
 * instrument's audio with silence while MIDI kept playing. Best-effort: an
 * unreadable rack sweeps nothing; a failed removal is reported, not thrown.
 */
export async function removeExtraRackInstruments(
  engine: RackInstrumentSweepTarget,
  trackId: string,
  keepIndex: number,
  options: RackInstrumentSweepOptions = {},
  classify: InstrumentClassifier = scanCacheInstrumentClassifier
): Promise<RackInstrumentSweepResult> {
  let list: Awaited<ReturnType<PluginListSource['getPluginList']>>;
  try {
    list = await engine.getPluginList(trackId);
  } catch {
    return { removed: [], failed: [] };
  }
  if (!list.ok || !list.data) {
    return { removed: [], failed: [] };
  }
  const extras: RackInstrumentEntry[] = [];
  for (const plugin of list.data) {
    if (plugin.index === keepIndex) {
      continue;
    }
    if (options.preExistingInstanceIds) {
      if (!plugin.pluginId || options.preExistingInstanceIds.has(plugin.pluginId)) {
        continue;
      }
    }
    let isInstrument = false;
    try {
      isInstrument = await classify(plugin);
    } catch {
      isInstrument = false;
    }
    if (isInstrument) {
      extras.push({
        index: plugin.index,
        name: plugin.name,
        identifier: plugin.identifier,
        enabled: plugin.enabled,
      });
    }
  }
  const removed: RackInstrumentEntry[] = [];
  const failed: RackInstrumentEntry[] = [];
  for (const extra of [...extras].sort((a, b) => b.index - a.index)) {
    let ok = false;
    try {
      ok = (await engine.removePlugin(trackId, extra.index)).ok;
    } catch {
      ok = false;
    }
    (ok ? removed : failed).push(extra);
  }
  return { removed, failed };
}

/**
 * Whether a plugin id names a scanned INSTRUMENT — identifier lookup first,
 * exact-name fallback (the same two lookups setTrackInstrument resolves
 * with). Best-effort: an unreadable scan cache classifies as not-an-instrument.
 */
export async function isScannedInstrumentId(pluginId: string): Promise<boolean> {
  try {
    const { pluginScanCache } = await import('./plugin-scan-cache');
    if (await pluginScanCache.getInstrumentByPluginId(pluginId)) {
      return true;
    }
    return (await pluginScanCache.getInstrumentByName(pluginId)) !== undefined;
  } catch {
    return false;
  }
}
