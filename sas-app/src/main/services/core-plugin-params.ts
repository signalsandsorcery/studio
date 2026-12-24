/**
 * S-631 (D-497 parity, D-499 headless): an External plugin's parameters on a project of the engine core.
 *
 * The core (sas-engine-core l2-package cc8c526, ADR 0005 amendment 2026-11-14, protocol 3.7, `crates/core/src/
 * ext_params.rs`) answers the C++ parameter wire on an External row, in C++'s shapes:
 *   - `plugin.listParameters {trackId, pluginIndex}` → a bare array `{name, index, currentValue, rangeMin, rangeMax,
 *     automated}`: index 0 `Dry Level`, 1 `Wet Level`, then the live instance's automatable parameters in the host's
 *     flattened order, named by the legacy engine's rules ("Unnamed <n>", " (n)" for a repeat), range {0, 1}; an unknown
 *     track or slot answers `[]`;
 *   - `plugin.setParameter {trackId, pluginIndex, paramIndex, value}` → `{success: true}` at the child's ack, the value
 *     clamped to the range; out of range (or not a parameter): C++'s -32603 "Failed to set parameter".
 * Addressing is the document's: `trackId` is the track's uuid, `pluginIndex` its chain slot (then the fader, then the
 * meter), the index the panels' `getTrackPlugins` and `fx_list_plugins` show. Names are resolved by the app, as in C++.
 *
 * What a slot that is not live answers (S631-6), as the app maps it:
 *   - a dormant (frozen) track is woken by the core first; a loading chain is waited for (at most 4 s);
 *   - `ENGINE_BUSY {retryable: true, reason: "slotNotLive"}` past that bound or with the chain down: `busy`, retryable;
 *   - `NOT_AVAILABLE {what: "pluginParameters", reason: "pluginHostTooOld" | "noPluginHost" | "slotNotHosted"}`: the
 *     plugin's own parameters cannot be set there (the list then holds Dry and Wet only): `unavailable`, not retryable.
 * Nothing here reads or writes the music DB.
 */

import type { BridgeResult, PluginParameterInfo } from '../../audio-engine/bridge-interface';
import { PluginError } from '../../shared/types/plugin-sdk.types';
import { activeCoreDocument } from './core-document-runtime';
import { findCoreTrack, type CoreTrack } from './core-document';
import type { CoreHostHandler } from './core-host-methods';
import { engineCause } from './engine-refusal';

/** The engine slice (the shared engine's mixin methods; a fake in the tests). */
export interface CoreParamEngine {
  listPluginParameters(trackId: string, pluginIndex: number): Promise<BridgeResult<PluginParameterInfo[]>>;
  setPluginParameter(trackId: string, pluginIndex: number, paramIndex: number, value: number, group?: string): Promise<BridgeResult<{ success: boolean }>>;
}

async function defaultEngine(): Promise<CoreParamEngine> {
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  return getSharedEngine();
}

let engineOverride: (() => Promise<CoreParamEngine>) | null = null;

/** Test seam. */
export function _setCoreParamEngineForTests(get: (() => Promise<CoreParamEngine>) | null): void {
  engineOverride = get;
}

/** The parameter names of a slot as last listed, for the words of an Undo step. */
const listed = new Map<string, readonly (string | undefined)[]>();

/** The slot at a chain index of a track or a panel's bus, with what a musician calls the two. */
function placeOf(ownerId: string, index: number): { slotId: string; plugin: string; on: string } | null {
  const project = activeCoreDocument()?.doc.project;
  if (!project) return null;
  const track = findCoreTrack(project, ownerId)?.track;
  const bus = track ? undefined : project.decks.flatMap((deck) => deck.scenes.flatMap((scene) => scene.buses)).find(({ id }) => id === ownerId);
  const slot = (track ?? bus)?.chain[index];
  if (!slot) return null;
  return { slotId: slot.id, plugin: typeof slot.fields.name === 'string' && slot.fields.name ? slot.fields.name : 'Plug-in', on: track?.name ?? 'the panel' };
}

/** The parameter wire; every value that is set is also told to the names of the Undo steps. */
export async function coreParamEngine(): Promise<CoreParamEngine> {
  const engine = await (engineOverride ? engineOverride() : defaultEngine());
  const list: CoreParamEngine['listPluginParameters'] = async (id, index) => {
    const place = placeOf(id, index);
    const reply = await engine.listPluginParameters(id, index);
    if (reply.ok && reply.data && place) {
      listed.delete(place.slotId);
      listed.set(place.slotId, reply.data.map(({ name }) => name));
      if (listed.size > 32) listed.delete(listed.keys().next().value!);
    }
    return reply;
  };
  return {
    listPluginParameters: list,
    setPluginParameter: async (id, index, param, value) => {
      const place = placeOf(id, index);
      const [{ currentCoreWrite, groupOfSetValue }, { isCoreTrackFrozen }] = await Promise.all([import('./core-write-context'), import('./core-track-freeze')]);
      const track = activeCoreDocument() ? findCoreTrack(activeCoreDocument()!.doc.project, id)?.track : undefined;
      // A frozen track is unfrozen right after, by the same call: both are one step.
      const group = groupOfSetValue(track !== undefined && isCoreTrackFrozen(track));
      const reply = await (group === undefined ? engine.setPluginParameter(id, index, param, value) : engine.setPluginParameter(id, index, param, value, group));
      if (reply.ok && place) {
        const { noteKnob } = await import('./core-step-labels');
        const seqs = currentCoreWrite()?.seqs;
        noteKnob(place.slotId, param, {
          plugin: place.plugin, on: place.on, nameOf: (at) => listed.get(place.slotId)?.[at], ...(group !== undefined && seqs ? { partOf: { group, seqs } } : {}),
        });
        if (!listed.has(place.slotId)) void list(id, index).catch(() => undefined);
      }
      return reply;
    },
  };
}

/** A refused parameter call, by what the caller can do about it. */
export interface CoreParamFailure {
  kind: 'busy' | 'unavailable' | 'refused' | 'engine';
  error: string;
  /** The core's reason (`slotNotLive`, `pluginHostTooOld`, `noPluginHost`, `slotNotHosted`), when it named one. */
  reason?: string;
  retryable: boolean;
}

function detailReason(r: BridgeResult<unknown>): string | undefined {
  const d = (r as { details?: unknown }).details;
  if (typeof d === 'object' && d !== null) {
    const reason = (d as { reason?: unknown }).reason;
    if (typeof reason === 'string') return reason;
  }
  return undefined;
}

/** The core's words for a not-hosted / too-old plugin host, for a user (the core's `reason`s). */
const UNAVAILABLE_WORDS: Readonly<Record<string, string>> = {
  pluginHostTooOld: "the new engine's plugin host is too old to set this plugin's own parameters",
  noPluginHost: 'the new engine runs without its plugin host, so this plugin is not live',
  slotNotHosted: 'this plugin is not hosted (it is not in the plugin scan, or cannot be loaded)',
  /** S-631 AMEND A2: an External listing only its two host rows (the core's answer below 3.7 or with no plugin host). */
  hostRowsOnly: "the new engine's plugin host is too old or not running, so this plugin lists only Dry Level and Wet Level (or the plugin exposes no parameters)",
};

/** the legacy engine's two host rows of an External (the core's ext_params.rs DRY / WET). */
const HOST_ROWS = ['Dry Level', 'Wet Level'];

/** Whether a list is an External's two host rows only (the plugin's own parameters are not served there). */
export function listsHostRowsOnly(list: readonly PluginParameterInfo[]): boolean {
  return list.length === HOST_ROWS.length && list.every((p, i) => p.name === HOST_ROWS[i]);
}

/** A failed BridgeResult of the parameter wire, classified (C++'s "Failed to set parameter" is `refused`). */
export function coreParamFailure(r: BridgeResult<unknown>): CoreParamFailure {
  const reason = detailReason(r);
  if (r.errorCode === 'ENGINE_BUSY') {
    return { kind: 'busy', error: `the plugin is not ready yet (${reason ?? 'busy'}); try again in a moment`, ...(reason ? { reason } : {}), retryable: true };
  }
  if (r.errorCode === 'NOT_AVAILABLE') {
    return { kind: 'unavailable', error: (reason && UNAVAILABLE_WORDS[reason]) ?? r.error ?? 'not available', ...(reason ? { reason } : {}), retryable: false };
  }
  const msg = r.error ?? 'the new engine did not answer';
  if (['parameterNotTaken', 'parameterNotFound', 'pluginNotFound'].includes(engineCause(r) ?? '')) return { kind: 'refused', error: msg, retryable: false };
  return { kind: 'engine', error: msg, retryable: true };
}

/** The open document's track, or null. */
export function coreParamTrack(trackId: string): CoreTrack | null {
  const a = activeCoreDocument();
  return a ? (findCoreTrack(a.doc.project, trackId)?.track ?? null) : null;
}

/** The slot id at a chain index (a replaced plugin is a new slot id: the cache follows it), or null. */
export function coreSlotIdAt(track: CoreTrack, pluginIndex: number): string | null {
  return track.chain[pluginIndex]?.id ?? null;
}

/** `dsl_fx_set_param`'s pick: the FIRST parameter whose lowercased name contains the needle (fx-tools.ts). */
export function pickParamBySubstring(list: readonly PluginParameterInfo[], needle: string): number {
  const n = needle.toLowerCase();
  return list.findIndex((p) => (p.name ?? '').toLowerCase().includes(n));
}

// ---------------------------------------------------------------------------------------------------------------
// The panel door: setSynthParameters (SDK 2.57)
// ---------------------------------------------------------------------------------------------------------------

/** Maps a parameter-wire refusal to the PluginError the panel's legacy host throws. */
function asPluginError(f: CoreParamFailure, trackId: string): PluginError {
  if (f.kind === 'unavailable') return new PluginError('NOT_IMPLEMENTED', `Could not set parameters on track ${trackId}: ${f.error}`, { reason: f.reason ?? 'NOT_AVAILABLE', retryable: false });
  return new PluginError('ENGINE_ERROR', `Could not set parameters on track ${trackId}: ${f.error}`, { ...(f.reason ? { reason: f.reason } : {}), retryable: f.retryable });
}

/** The engine with a refusal turned into words the legacy body throws (its own `!ok` messages read `error`). */
function wordedEngine(engine: CoreParamEngine): CoreParamEngine {
  const word = <T>(r: BridgeResult<T>): BridgeResult<T> => (r.ok ? r : { ...r, error: coreParamFailure(r).error });
  return {
    listPluginParameters: async (t, i) => word(await engine.listPluginParameters(t, i)),
    setPluginParameter: async (t, i, p, v) => word(await engine.setPluginParameter(t, i, p, v)),
  };
}

/**
 * `setSynthParameters(trackId, params, pluginIndex = 0, options?)` on a core project: the panel's own track only
 * (`app.owner`), the manifest's `requiresSurgeXT`, then the legacy body itself (writeSynthParametersByName: exact
 * name, then normalized, the table cached per slot id, the writes pipelined 16 at a time) over the core's wire.
 */
const setSynthParameters: CoreHostHandler = async (call, args): Promise<void> => {
  call.assertCapability?.('requiresSurgeXT');
  const trackId = typeof args[0] === 'string' ? args[0] : '';
  const params = typeof args[1] === 'object' && args[1] !== null ? (args[1] as Record<string, number>) : {};
  const pluginIndex = typeof args[2] === 'number' && Number.isInteger(args[2]) && args[2] >= 0 ? args[2] : 0;
  const options = typeof args[3] === 'object' && args[3] !== null ? (args[3] as { relative?: boolean; skipUnknown?: boolean }) : undefined;
  const track = trackId ? coreParamTrack(trackId) : null;
  const { coreTrackOwner } = await import('./core-host-methods');
  if (!track || coreTrackOwner(track) !== call.pluginId) {
    throw new PluginError('NOT_OWNED', `Plugin "${call.pluginId}" does not own track "${trackId}"`, { pluginId: call.pluginId, trackId, reason: 'NOT_OWNED' });
  }
  if (Object.keys(params).length === 0) return;
  const slotId = coreSlotIdAt(track, pluginIndex);
  if (!slotId) throw new PluginError('PLUGIN_NOT_FOUND', `Track ${trackId} has no plugin at slot ${pluginIndex}`, { trackId, pluginIndex });
  const engine = await coreParamEngine();
  const { writeSynthParametersByName, hasCachedParamTable } = await import('./plugin-host-mixins/instrument');
  const cacheKey = `core:${trackId}:${slotId}`;
  let lister: CoreParamEngine['listPluginParameters'] = (t, i) => engine.listPluginParameters(t, i);
  if (!hasCachedParamTable(cacheKey)) {
    // a refusal the core types (busy, not available) is thrown as such, before the legacy body's own messages
    const probe = await engine.listPluginParameters(trackId, pluginIndex);
    if (!probe.ok) throw asPluginError(coreParamFailure(probe), trackId);
    // AMEND A2: an External whose list is Dry and Wet only is a plugin host too old or missing: the unavailable
    // refusal, never the shared body's "Unknown parameter(s)"
    if (track.chain[pluginIndex]?.type === 'external' && listsHostRowsOnly(probe.data ?? [])) {
      throw asPluginError({ kind: 'unavailable', error: UNAVAILABLE_WORDS.hostRowsOnly, reason: 'hostRowsOnly', retryable: false }, trackId);
    }
    lister = async () => probe;
  }
  await writeSynthParametersByName(wordedEngine({ listPluginParameters: lister, setPluginParameter: (t, i, p, v) => engine.setPluginParameter(t, i, p, v) }), {
    trackId,
    params,
    pluginIndex,
    ...(options ? { options } : {}),
    cacheKey,
  });
};

/** The parameter host methods' core handlers (joined to core-host-methods.ts `CORE_HOST_HANDLERS`). */
export const CORE_PARAM_HOST_HANDLERS: Readonly<Record<string, CoreHostHandler>> = {
  setSynthParameters,
};
