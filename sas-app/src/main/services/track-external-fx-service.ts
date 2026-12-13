/**
 * Track External FX Service — third-party (VST3/AU) FX inserts on ONE track.
 *
 * The track analogue of the panel-bus FX chain (plugin-host-mixins/bus.ts). The engine owns chain STRUCTURE and
 * plugin STATE; this service lists, adds, removes, bypasses, moves and opens the external inserts by ENGINE track id.
 *
 * "External FX" = a chain plugin that is not the track's instrument, not a built-in the legacy engine plugin (the
 * FX-toggle categories, Volume & Pan, Level Meter — all `type === 'internal'`), classified via the plugin scan cache.
 *
 * S-591C (D-879): the per-track durable blob (`track:<dbId>:externalFx`) lived in the bound legacy project's music
 * DB; with no legacy project ever bound (D-672) its adopt / rebuild / refresh branches never ran and are gone. The
 * blob's types and key (track-external-fx-keys.ts) stay for the freeze hash and the v1 convert reader.
 *
 * Used by BOTH the PluginHost mixin (plugin-host-mixins/track-fx.ts — panel UI path, ownership-scoped) and the
 * dsl_fx_* agent tools (fx-tools.ts).
 */

import { getSharedEngine } from '../../audio-engine/engine-client';
import type { EngineClient } from '../../audio-engine/engine-client';
import type { PluginInfo } from '../../audio-engine/bridge-interface';
import type { TrackExternalFxEntry } from '../../shared/types/plugin-sdk.types';
import type { PluginHostMix } from './plugin-host-mix';

// Namespace + key live in the leaf module track-external-fx-keys.ts (so the
// freeze hash can read the blob without importing this engine-dependent
// service); re-exported here for existing importers.
import { TRACK_EXTERNAL_FX_NS, trackExternalFxKey } from './track-external-fx-keys';
export { TRACK_EXTERNAL_FX_NS, trackExternalFxKey };

/** One persisted insert. rawState is the plugin's OWN getStateInformation()
 *  blob (base64), captured via the raw path. */
export interface TrackExternalFxBlobEntry {
  /** Engine-reported id at capture time (engine itemID — per-instance). */
  pluginId: string;
  /** Stable scan identity (createIdentifierString). The only id that can
   *  re-load the plugin on another machine; absent on pre-2026-07 blobs. */
  identifier?: string;
  name: string;
  enabled: boolean;
  rawState?: string;
  /** S-110: the legacy engine's Dry / Wet Level around it (outside rawState); absent = the legacy engine's defaults. */
  host?: PluginHostMix;
}

/** The persisted per-track blob. */
export interface TrackExternalFxBlob {
  version: 1;
  fx: TrackExternalFxBlobEntry[];
}

// ---------------------------------------------------------------------------
// Chain classification
// ---------------------------------------------------------------------------

/**
 * Filter a live chain down to the external FX inserts. Built-ins are excluded
 * by type; the instrument is excluded by scan-cache membership, with a
 * chain-head fallback for plugins the scan doesn't know (an external at
 * index 0 on an instrument-bearing track IS the instrument).
 */
async function filterExternalFx(live: PluginInfo[], contentType: string | null): Promise<PluginInfo[]> {
  const { pluginScanCache } = await import('./plugin-scan-cache');
  let instrumentIds: ReadonlySet<string> = new Set();
  let fxIds: ReadonlySet<string> = new Set();
  try {
    instrumentIds = await pluginScanCache.getInstrumentPluginIdSet();
    fxIds = await pluginScanCache.getFxPluginIdSet();
  } catch {
    // Scan unavailable — fall through to the structural heuristics.
  }
  return live.filter((p: PluginInfo) => {
    if (p.type === 'internal') return false;
    // Membership checks use the stable scan identity when the engine emits it
    // (live pluginId is the per-instance itemID, which is never in the scan
    // sets); pluginId is kept as a fallback for stub/legacy engines.
    const scanId = p.identifier ?? p.pluginId;
    if (instrumentIds.has(scanId)) return false;
    if (fxIds.has(scanId)) return true;
    return !(contentType !== 'audio' && p.index === 0);
  });
}

function toEntries(live: PluginInfo[]): TrackExternalFxEntry[] {
  return live.map((p: PluginInfo) => ({
    index: p.index,
    pluginId: p.pluginId,
    name: p.name,
    enabled: p.enabled,
  }));
}

async function listLiveExternal(
  engine: EngineClient,
  engineTrackId: string,
  contentType: string | null
): Promise<PluginInfo[]> {
  const listResult = await engine.getPluginList(engineTrackId);
  if (!listResult.ok || !listResult.data) {
    throw new Error(`Failed to list plugins on track ${engineTrackId}: ${listResult.error ?? 'unknown engine error'}`);
  }
  return filterExternalFx(listResult.data, contentType);
}

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

/**
 * List a track's external FX (the instrument, built-ins and Volume & Pan filtered out).
 *
 * S-591C (D-879): the per-track blob lived in the bound legacy project's music DB. No legacy project is ever bound
 * once the DB is retired (D-672), so the track context was always null and the adopt / rebuild / blob-refresh
 * branches never ran; they are gone. On the core the engine's own document carries chain structure and state.
 */
export async function ensureTrackExternalFx(engineTrackId: string): Promise<TrackExternalFxEntry[]> {
  return listTrackExternalFx(engineTrackId);
}

/**
 * The post-mutation refresh the dsl_fx_* / fx_rack_* tools and the host mixin call: the live external chain
 * (S-591C: no blob is persisted any more, see {@link ensureTrackExternalFx}).
 */
export async function refreshTrackExternalFxBlob(engineTrackId: string): Promise<TrackExternalFxEntry[]> {
  return listTrackExternalFx(engineTrackId);
}

async function listTrackExternalFx(engineTrackId: string): Promise<TrackExternalFxEntry[]> {
  const engine = await getSharedEngine();
  return toEntries(await listLiveExternal(engine, engineTrackId, null));
}

/**
 * Best-effort blob refresh for callers that must not fail on persistence
 * hiccups — the dsl_fx_* / fx_rack_* agent tools call this after every chain
 * mutation so agent-driven changes stay durable without changing the tools'
 * own failure envelopes.
 */
export async function refreshTrackExternalFxBlobSafe(engineTrackId: string): Promise<void> {
  try {
    await refreshTrackExternalFxBlob(engineTrackId);
  } catch (e) {
    console.warn(
      `[TrackExternalFx] post-mutation blob refresh failed for ${engineTrackId}:`,
      e instanceof Error ? e.message : e
    );
  }
}

/**
 * Add an external FX (scanned pluginId) to the track's chain, inserted
 * before Volume & Pan. Instruments are refused — a second synth on the chain
 * would shadow the track's sound source.
 */
export async function loadTrackExternalFx(engineTrackId: string, pluginId: string): Promise<TrackExternalFxEntry> {
  // Freeze gate (§8.1 revision): the external-FX blob is a freeze-hash input
  // and the chain is disabled while frozen — adding an insert would be
  // inaudible. Lift the freeze first (or refuse when deps are missing).
  // NOTE: only USER mutations are gated — the passive projections
  // (ensureTrackExternalFx / refreshTrackExternalFxBlob) run on load and
  // must never change what's audible.
  {
    const { autoUnfreezeForSoundEdit } = await import('./track-freeze-service');
    await autoUnfreezeForSoundEdit(engineTrackId, 'add an external FX');
  }
  const { pluginScanCache } = await import('./plugin-scan-cache');
  try {
    const instrumentIds = await pluginScanCache.getInstrumentPluginIdSet();
    if (instrumentIds.has(pluginId)) {
      throw new Error(`'${pluginId}' is an instrument — track FX inserts are FX-only`);
    }
  } catch (e) {
    if (e instanceof Error && e.message.includes('FX-only')) throw e;
    // Scan unavailable — let the engine decide.
  }

  // Converge first (adopt/rebuild) so the new insert lands on a stable chain.
  await ensureTrackExternalFx(engineTrackId);

  const engine = await getSharedEngine();
  const loaded = await engine.loadPlugin(engineTrackId, pluginId);
  if (!loaded.ok || loaded.data === undefined || loaded.data < 0) {
    throw new Error(`Failed to load FX '${pluginId}': ${loaded.ok ? 'plugin not found' : loaded.error ?? 'unknown engine error'}`);
  }

  const entries = await refreshTrackExternalFxBlob(engineTrackId);
  const entry = entries.find((e: TrackExternalFxEntry) => e.index === loaded.data);
  if (entry) return entry;

  const descriptor = await (await import('./plugin-scan-cache')).pluginScanCache.getFxByPluginId(pluginId);
  return { index: loaded.data, pluginId, name: descriptor?.name ?? pluginId, enabled: true };
}

/** Validate that `fxIndex` addresses an external FX (never the instrument /
 *  built-ins), then run `mutate`. Shared by remove/bypass/editor. */
async function withExternalFxAt<T>(
  engineTrackId: string,
  fxIndex: number,
  mutate: (engine: EngineClient, entry: PluginInfo) => Promise<T>
): Promise<T> {
  const engine = await getSharedEngine();
  const live = await listLiveExternal(engine, engineTrackId, null);
  const entry = live.find((p: PluginInfo) => p.index === fxIndex);
  if (!entry) {
    throw new Error(
      `No external FX at chain index ${fxIndex} on track ${engineTrackId} — the instrument and built-in FX are not addressable here`
    );
  }
  return mutate(engine, entry);
}

/** Remove an external FX by its chain index. */
export async function removeTrackExternalFx(engineTrackId: string, fxIndex: number): Promise<void> {
  // Freeze gate (§8.1 revision) — see loadTrackExternalFx.
  {
    const { autoUnfreezeForSoundEdit } = await import('./track-freeze-service');
    await autoUnfreezeForSoundEdit(engineTrackId, 'remove an external FX');
  }
  await withExternalFxAt(engineTrackId, fxIndex, async (engine: EngineClient) => {
    const result = await engine.removePlugin(engineTrackId, fxIndex);
    if (!result.ok) {
      throw new Error(`Failed to remove FX at ${fxIndex}: ${result.error ?? 'unknown engine error'}`);
    }
  });
  await refreshTrackExternalFxBlob(engineTrackId);
}

/** Bypass toggle for an external FX by its chain index. */
export async function setTrackExternalFxEnabled(engineTrackId: string, fxIndex: number, enabled: boolean): Promise<void> {
  // Freeze gate (§8.1 revision) — see loadTrackExternalFx.
  {
    const { autoUnfreezeForSoundEdit } = await import('./track-freeze-service');
    await autoUnfreezeForSoundEdit(engineTrackId, 'toggle an external FX');
  }
  await withExternalFxAt(engineTrackId, fxIndex, async (engine: EngineClient) => {
    const result = await engine.setPluginEnabled(engineTrackId, fxIndex, enabled);
    if (!result.ok) {
      throw new Error(`Failed to ${enabled ? 'enable' : 'bypass'} FX at ${fxIndex}: ${result.error ?? 'unknown engine error'}`);
    }
  });
  await refreshTrackExternalFxBlob(engineTrackId);
}

/**
 * Move an external FX to another slot in the chain (drag-to-reorder).
 * BOTH indices must address external FX — the instrument and built-ins are
 * neither movable nor valid landing slots, so a reorder can only permute the
 * external inserts among themselves. Splice semantics: the FX lands AT
 * `toFxIndex` (the engine additionally re-forces Volume & Pan to the tail).
 */
export async function moveTrackExternalFx(
  engineTrackId: string,
  fromFxIndex: number,
  toFxIndex: number
): Promise<void> {
  // Freeze gate (§8.1 revision) — see loadTrackExternalFx.
  {
    const { autoUnfreezeForSoundEdit } = await import('./track-freeze-service');
    await autoUnfreezeForSoundEdit(engineTrackId, 'reorder external FX');
  }
  const engine = await getSharedEngine();
  const live = await listLiveExternal(engine, engineTrackId, null);
  for (const idx of [fromFxIndex, toFxIndex]) {
    if (!live.some((p: PluginInfo) => p.index === idx)) {
      throw new Error(
        `No external FX at chain index ${idx} on track ${engineTrackId} — the instrument and built-in FX are not addressable here`
      );
    }
  }
  if (fromFxIndex === toFxIndex) return;
  const result = await engine.movePlugin(engineTrackId, fromFxIndex, toFxIndex);
  if (!result.ok) {
    throw new Error(
      `Failed to move FX from ${fromFxIndex} to ${toFxIndex}: ${result.error ?? 'unknown engine error'}`
    );
  }
  await refreshTrackExternalFxBlob(engineTrackId);
}

/** Open the native editor window for an external FX. */
export async function showTrackExternalFxEditor(engineTrackId: string, fxIndex: number): Promise<void> {
  await withExternalFxAt(engineTrackId, fxIndex, async (engine: EngineClient, entry: PluginInfo) => {
    const result = await engine.showPluginEditor(engineTrackId, fxIndex);
    // S-164: a dormant FX while the main transport plays — a calm word, and it wakes on stop.
    const { isDeferredUntilStop, deferredEditorOpen } = await import('./dormant-wake-deferral');
    if (isDeferredUntilStop(result)) {
      await deferredEditorOpen(engine, engineTrackId, entry.name);
      return;
    }
    if (!result.ok) {
      throw new Error(`Failed to open FX editor at ${fxIndex}: ${result.error ?? 'unknown engine error'}`);
    }
  });
}
