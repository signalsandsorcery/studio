import { readCoreMusicalContextSnapshotFor } from './core-musical-context';
import { beginCoreMutation, assertCoreMutationContinuation, hasCoreMutationObserver } from './core-mutation-evidence';
/**
 * Plugin hosting on projects of the engine core (the panel host's `plugin-hosting` family, S-497's B4 deferral).
 *
 * The core serves the C++ engine's plugin wire on its document (sas-engine-core `l2-package` 2d1245d:
 * `crates/core/src/plugins.rs`, `ext_plugins.rs`, ADR 0005 + 0013), so a panel's track gets its instrument, its sound
 * and its effects the way it does on a legacy-engine project; only the addressing and the write path differ:
 *   - a track is its document uuid (its id, engine id and row id are one value), and a plugin index is the slot's index
 *     in the document's chain (`plugin.list` lists the chain first, then the fader and meter rows);
 *   - a new track is ONE `track.insert` intent naming its role and `meta['app.owner']` (S-544: the core also stamps a
 *     `plugin:<id>` actor's inserts); the instrument and effect loads, the state sets and the sampler sounds are the
 *     core's façade methods, each sent with the call's C-9 actor and its D26 `group` (S-499), so one host call is one
 *     undo step (`plan:call-<intentId>`, core-write-context.ts) whatever it sends;
 *   - reads come from the S3 document store; the live plugin state from `plugin.getRawState`.
 *
 * What the core holds that the music DB held on a legacy-engine project:
 *   - the instrument's state: the External slot's `stateRef` (a SASP blob in the package). The app never writes a
 *     legacy row, a preset file or a state back in another format (D-452, D-441); a legacy ValueTree preset is an
 *     input the core converts in memory (S-538, `plugin.setState` on an External);
 *   - which plugin the app loaded: the slot holds only the VST3 class id (D15), which the scan list (`plugin.scan`)
 *     does not carry, so the app keeps the picker's id and name per slot in `meta['app.plugins'] = {<slotId>:
 *     {pluginId, name}}` (the `tracks.instrument_plugin_id` / `instrument_name` columns' home, core-meta.ts); a
 *     record counts only while its slot is in the chain.
 *
 * Where the core does not serve the call yet:
 *   - `getPluginState` on an External: l2-package answers `NOT_AVAILABLE {what: pluginState}` (refused here, the raw
 *     state named); core-hosting-gaps (S-565 G2) serves it in C++'s form, and it is passed through;
 *   - an AudioUnit instrument: `plugin.load` resolves VST3 classes only.
 *
 * D-418: nothing here runs for a legacy-engine project; the legacy bodies are unchanged.
 */

import { assertCoreOperationCurrent } from './core-operation-guard';
import { randomUUID } from 'crypto';
import { copyAudioIntents } from './core-copy-audio';
import {
  PluginError,
  type InstrumentDescriptor,
  type InstrumentZone,
  type PanelBusFxEntry,
  type PanelBusMotionState,
  type PanelBusMotionUpdate,
  type PanelBusSidechainState,
  type PluginErrorCode,
  type PluginGenerationContext,
  type PluginMidiNote,
  type PluginTrackHandle,
  type ShufflePresetResult,
  type StateApplyVerdict,
  type TrackExternalFxEntry,
  type TrackFxCopyResult,
  type TrackSoundSnapshot,
  type PluginSynthInfo,
} from '../../shared/types/plugin-sdk.types';
import type { Actor } from '../../shared/types/actor';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import { activeCoreDocument, peekCoreDocumentStore } from './core-document-runtime';
import { TICKS_PER_QUARTER, coreTracks, findCoreScene, findCoreTrack, type CoreBus, type CoreDocument, type CoreScene, type CoreSlot, type CoreTrack } from './core-document';
import { getCurrentCoreProject, isCoreProjectClosing } from './core-project-state';
import { nameCorePanelEdit } from './core-step-labels';
import {
  AUDIO_CLASSIFYING_MESSAGE, PLUGIN_STILL_BUSY_MESSAGE, PROJECT_CLOSING, isAudioClassifyingBusy, isPluginStillBusy, readOnlyRefusal,
  type CoreWriteFailure, type CoreWriteResult,
} from './core-intents';
import { awaitCoreSeq, coreWriteContextFor, coreWriteOptions, currentCoreWrite, noteCoreWrite, runInCoreWrite, submitCoreIntents } from './core-write-context';
import { isCoreTrackFrozen, liftCoreFreezeAfterEdit, unrestorableEditRefusal } from './core-track-freeze';
import { inCoreWriteLane } from './core-intent-inflight';
import { getCurrentExecuteContext, getCurrentUserIntent } from './execute-context';
import { coreSceneFor } from './core-musical-context';
import { corePanelDataPort, type CorePanelDataCaller, type CorePanelDataScope } from './core-panel-data-port';
import { META_REGISTRY, coreTrackRole, metaPatchIntent } from './core-meta';
import { DATABASE_FILE_REFUSED, databaseFileRefused, databaseFileRefusedMessage } from './database-file-refused';
import { simulacrumPresetService } from '../../music-engine/services/simulacrum-preset-service';
import { getPresetRetrievalService, semanticPatchesEnabled } from './preset-retrieval-service';

/** The S5 call (core-host-methods.ts `CoreHostCall`), restated so this module never imports its dispatcher. */
export interface CoreHostingCall {
  pluginId: string;
  activeSceneId: string | null;
  projectRef: string;
  /** A slider drag's gesture token (core-host-methods.ts `CoreHostCall.gesture`): the write joins the drag's step. */
  gesture?: string;
  /** The panel's track limit per scene (the host's `maxTracks`). */
  maxTracks?: number;
  /** The panel's content type (the host's `generatorType`: `midi`, `sample`, …). */
  generatorType?: string;
  assertSceneMeter?: (sceneId: string | null) => Promise<void>;
  /** The host's manifest capability check (core-host-methods.ts `CoreHostCall.assertCapability`). */
  assertCapability?: (name: 'crossTrackAutomation' | 'requiresSurgeXT') => void;
}

export type CoreHostingHandler = (call: CoreHostingCall, args: readonly unknown[]) => Promise<unknown>;

/** The owner key (core-host-methods.ts `CORE_OWNER_META_KEY`, ADR 0006 D23). */
const OWNER_KEY = META_REGISTRY.track.owner;
const PLUGINS_KEY = META_REGISTRY.track.plugins;
/** A meta value is at most 1 KiB (core-meta.ts): the records of a long chain past it are not kept (names fall back). */
const PLUGINS_VALUE_MAX = 1000;
/** The built-in default synthesizer (`createTrackReserved`: `options.instrumentPluginId ?? options.synthName ?? 'Simulacrum'`). */
export const DEFAULT_SYNTH = 'Simulacrum';
/** The core document's slot identifier for built-in in-process Simulacrum (`crates/model/src/types.rs`). */
export const SIMULACRUM_IDENTIFIER = 'sas.simulacrum';
/** The legacy external Surge XT synth name (preserved as an external VST3 on saved and ported projects). */
export const LEGACY_SURGE_SYNTH = 'Surge XT';
/** The legacy host's default limit (PluginHostImpl `maxTracks`). */
const DEFAULT_MAX_TRACKS = 16;
/** Legacy sampler markers (`tracks.instrument_plugin_id`), kept in `app.plugins` for the panels that read them. */
const DRUM_SAMPLER_ID = 'sas.drum-sampler';
const INSTRUMENT_SAMPLER_ID = 'sas.instrument-sampler';

// ---------------------------------------------------------------------------------------------------------------
// The engine seam
// ---------------------------------------------------------------------------------------------------------------

/** The engine surface: the shared engine client's allow-listed plugin wire (engine-mixins/plugin.ts). */
export interface CoreHostingEngine {
  coreHostingCall(method: string, params: Record<string, unknown>): Promise<BridgeResult<unknown>>;
}

let engineOverride: (() => Promise<CoreHostingEngine>) | null = null;

/** Test seam: the engine the plugin wire goes to (null: the shared engine). */
export function _setCoreHostingEngineForTests(get: (() => Promise<CoreHostingEngine>) | null): void {
  engineOverride = get;
}

async function hostingEngine(): Promise<CoreHostingEngine> {
  if (engineOverride) return engineOverride();
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  return getSharedEngine();
}

/** Panels creating tracks right now, per plugin (the legacy check-then-act race fix: reserve before the await). */
const pendingCreates = new Map<string, number>();

export function _resetCoreHostingForTests(): void {
  pendingCreates.clear();
  busFxLoaded.clear();
  busDuckKnobs.clear();
}

/**
 * S-572: what the app loaded into a bus slot this session (`loadPanelBusFx`'s pluginId and name), by slot id: a bus
 * has no meta to keep an `app.plugins` record in, and a core whose scan lists no class ids names the slot by its class
 * id only (trial s572-r1: Replika listed as "5653544e…").
 */
const busFxLoaded = new Map<string, { pluginId: string; name: string }>();

// ---------------------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function notLoaded(): PluginError {
  return new PluginError('NO_PROJECT', 'The project document is not loaded yet.', { reason: 'NOT_LOADED' });
}

function projectChanged(what: string): PluginError {
  return new PluginError('NO_PROJECT', `The project changed while ${what} waited; nothing was written`, {
    reason: 'PROJECT_CHANGED_WHILE_WAITING',
    retryable: false,
  });
}

function assertSameProject(call: CoreHostingCall, what: string): void {
  if (getCurrentCoreProject()?.id !== call.projectRef) throw projectChanged(what);
}

/** A core refusal (an intent's or a façade method's) as the SDK's error, the core's code kept in `details`. */
function coreFailure(what: string, f: { errorCode?: string; error?: string; retryable?: boolean }): PluginError {
  const code = f.errorCode ?? '';
  const sdk: PluginErrorCode =
    code === PROJECT_CLOSING || code === 'NO_PROJECT' || code === 'READ_ONLY' || code === 'PROJECT_CHANGED_WHILE_WAITING'
      ? 'NO_PROJECT'
      : code === 'RPC_TIMEOUT' || code === 'UNCERTAIN'
        ? 'TIMEOUT'
        : code === 'NOT_AVAILABLE'
          ? 'NOT_IMPLEMENTED'
          : code === DATABASE_FILE_REFUSED
            ? 'INVALID_FORMAT'
            : 'ENGINE_ERROR';
  // S-747: a database file is never retryable: asWriteResult / coreWriteFailure say so in `f.retryable`
  const retryable = f.retryable ?? (code === 'ENGINE_BUSY' || code === 'WRITER_BUSY' || code === 'CORE_PARKED');
  return new PluginError(sdk, `${what}: ${f.error ?? 'the new engine refused it'}`, { ...(code ? { reason: code } : {}), retryable });
}

/** The legacy wording of a load the engine refused (instrument.ts `loadSynthPlugin`). */
/**
 * S-565 (core-hosting-gaps 0a11166): the core's typed `plugin.load` failures, `error.data.errorCode` with
 * `details: {reason, retryable, pluginId, owner}`: `SCAN_NOT_READY` (no scan has finished, an empty one, or a walk
 * running: retryable once the scan is done), `PLUGIN_NOT_FOUND` (a ready scan does not list it), `SCAN_RECORD_INVALID`
 * (a rescan rebuilds the record), `PLUGIN_LOAD_FAILED` (no project, no track); and G8 `INSTRUMENT_CONFLICT {trackId,
 * reason: secondInstrument | instrumentNotFirst, index, name}`. A core before S-565 answers C++'s plain
 * `INTERNAL_ERROR "Failed to load plugin: <id>"`.
 */
export type CoreLoadFailureKind = 'scanNotReady' | 'notFound' | 'recordInvalid' | 'conflict' | 'failed' | 'plain';

function loadFailureKind(f: { errorCode?: string }): CoreLoadFailureKind {
  switch (f.errorCode) {
    case 'SCAN_NOT_READY':
      return 'scanNotReady';
    case 'PLUGIN_NOT_FOUND':
      return 'notFound';
    case 'SCAN_RECORD_INVALID':
      return 'recordInvalid';
    case 'INSTRUMENT_CONFLICT':
      return 'conflict';
    case 'PLUGIN_LOAD_FAILED':
      return 'failed';
    default:
      return 'plain';
  }
}

function detailString(d: unknown, key: string): string | undefined {
  return isRecord(d) && typeof d[key] === 'string' ? (d[key] as string) : undefined;
}

/** The legacy wording of a load the engine refused (instrument.ts `loadSynthPlugin`), with the core's reason kept. */
function loadFailed(plugin: string, f: { errorCode?: string; error?: string; details?: unknown }): PluginError {
  if (f.errorCode === 'RPC_TIMEOUT' || f.errorCode === 'UNCERTAIN') return coreFailure(`Loading "${plugin}" timed out (it may still finish)`, f);
  const kind = loadFailureKind(f);
  const why = detailString(f.details, 'reason');
  const base = { plugin, ...(f.errorCode ? { reason: f.errorCode } : {}), loadFailure: kind, ...(why !== undefined ? { coreReason: why } : {}) };
  if (kind === 'conflict') {
    return new PluginError('ENGINE_ERROR', `Failed to load plugin "${plugin}": the track already holds an instrument (one per track)`, {
      ...base,
      ...(isRecord(f.details) ? { conflict: f.details } : {}),
    });
  }
  if (kind === 'scanNotReady') {
    return new PluginError('PLUGIN_NOT_FOUND', `Failed to load plugin "${plugin}": the list of installed plug-ins is not ready yet. Try again in a moment; if it stays so, rescan plug-ins in Settings.`, { ...base, retryable: true });
  }
  if (kind === 'recordInvalid') {
    return new PluginError('PLUGIN_NOT_FOUND', `Failed to load plugin "${plugin}": the plugin scan record is unreadable; rescan plugins in Settings`, { ...base, retryable: false });
  }
  return new PluginError('PLUGIN_NOT_FOUND', `Failed to load plugin "${plugin}": ${why ?? f.error ?? 'Not found'}`, base);
}

// ---------------------------------------------------------------------------------------------------------------
// The document, ownership, the instrument
// ---------------------------------------------------------------------------------------------------------------

function docOrThrow(): CoreDocument {
  const a = activeCoreDocument();
  if (!a) throw notLoaded();
  return a.doc;
}

function ownerOf(track: CoreTrack): string | null {
  const v = track.meta[OWNER_KEY];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

export const HOSTING_NOT_OWNED_REASON =
  'on projects made with the new engine a panel changes only the tracks it created; tracks of another panel, or made ' +
  'outside the panels, stay read-only to it';

/** A track the panel owns (`meta['app.owner']`), or `NOT_OWNED`; `TRACK_NOT_FOUND` for one that is gone. */
function ownedTrack(call: CoreHostingCall, trackId: unknown): { doc: CoreDocument; track: CoreTrack; scene: CoreScene } {
  const doc = docOrThrow();
  const id = typeof trackId === 'string' ? trackId : '';
  const place = id ? findCoreTrack(doc.project, id) : null;
  if (!place) throw new PluginError('TRACK_NOT_FOUND', 'The track is not in the project any more.', { trackId: id });
  if (ownerOf(place.track) !== call.pluginId) {
    throw new PluginError('NOT_OWNED', `Plugin "${call.pluginId}" does not own track "${id}": ${HOSTING_NOT_OWNED_REASON}`, {
      pluginId: call.pluginId,
      trackId: id,
      reason: 'NOT_OWNED',
    });
  }
  return { doc, track: place.track, scene: place.scene };
}

/** The panel's bus in a scene (core-host-methods.ts `corePanelBusOf`: the one bus its own tracks route to), or null. */
function panelBusIdOf(scene: CoreScene, pluginId: string): string | null {
  const ids = new Set(scene.tracks.filter((t) => ownerOf(t) === pluginId && t.busId !== null).map((t) => t.busId as string));
  if (ids.size !== 1) return null;
  const [only] = [...ids];
  return only !== undefined && scene.buses.some((b) => b.id === only) ? only : null;
}

/** What `meta['app.plugins']` records for one slot the app loaded. */
export interface CorePluginRecord {
  pluginId: string;
  name: string;
  /** The slot's `identifier` when it was recorded (the core's VST3 class id): names the same class on any track. */
  classId?: string;
  kind: 'instrument' | 'fx';
}

function recordOf(v: unknown): CorePluginRecord | null {
  if (!isRecord(v) || typeof v.pluginId !== 'string' || typeof v.name !== 'string') return null;
  return {
    pluginId: v.pluginId,
    name: v.name,
    ...(typeof v.classId === 'string' && v.classId.length > 0 ? { classId: v.classId } : {}),
    kind: v.kind === 'fx' ? 'fx' : 'instrument',
  };
}

/** The app's records of the track's slots, by slot id, for the slots still in its chain. */
export function corePluginRecords(track: CoreTrack): Map<string, CorePluginRecord> {
  const out = new Map<string, CorePluginRecord>();
  const v = track.meta[PLUGINS_KEY];
  if (!isRecord(v)) return out;
  const live = new Set(track.chain.map((s) => s.id));
  for (const [slotId, raw] of Object.entries(v)) {
    const r = recordOf(raw);
    if (live.has(slotId) && r) out.set(slotId, r);
  }
  return out;
}

/** Every record of the document by class id: a plugin the app loaded on any track names that class everywhere. */
function recordsByClassId(doc: CoreDocument): Map<string, CorePluginRecord> {
  const out = new Map<string, CorePluginRecord>();
  for (const { track } of coreTracks(doc.project)) {
    for (const r of corePluginRecords(track).values()) if (r.classId !== undefined && !out.has(r.classId.toLowerCase())) out.set(r.classId.toLowerCase(), r);
  }
  return out;
}

/**
 * Built-in default Simulacrum instrument identifiers across Desktop (`Simulacrum`, `sas.simulacrum`,
 * `internal:simulacrum`) and Web Lab (`simulacrum-wasm`).
 */
export const DEFAULT_SIMULACRUM_IDS: ReadonlySet<string> = new Set([
  DEFAULT_SYNTH,
  SIMULACRUM_IDENTIFIER,
  'simulacrum-wasm',
  'internal:simulacrum',
]);

/** Is this the built-in default instrument (Simulacrum, by id or by name)? */
export function isDefaultSimulacrum(id: { pluginId: string; name: string }): boolean {
  return (
    DEFAULT_SIMULACRUM_IDS.has(id.pluginId) ||
    id.pluginId.toLowerCase() === SIMULACRUM_IDENTIFIER ||
    id.name === DEFAULT_SYNTH
  );
}

export const SURGE_VST3_CLASS_ID = 'abcdef019182faeb566d624153675854';

/**
 * Legacy external Surge XT VST3 identifiers. Under Option A, saved and ported projects referencing
 * Surge XT keep hosting external `Surge XT.vst3` with their saved SASP `stateRef`.
 */
export const DEFAULT_SURGE_IDS: ReadonlySet<string> = new Set([
  LEGACY_SURGE_SYNTH,
  'VST3-Surge XT-4e479fad-190e4fbd',
  SURGE_VST3_CLASS_ID,
]);

/** Is this legacy external Surge XT (by id or by name)? */
export function isDefaultSurge(id: { pluginId: string; name: string }): boolean {
  return DEFAULT_SURGE_IDS.has(id.pluginId) || id.name === LEGACY_SURGE_SYNTH;
}

/** The sampler markers (legacy `tracks.instrument_plugin_id`): a sampler is the default too (never "missing"). */
export function isSamplerMarker(pluginId: string): boolean {
  return pluginId === DRUM_SAMPLER_ID || pluginId === INSTRUMENT_SAMPLER_ID;
}

/**
 * The instrument slot, from the document alone: chain[0] when it is a sampler, or an External the app did not record
 * as an effect. (The core has no instrument flag on a slot; the structural rule is the C++ app's: the first plugin.)
 */
function instrumentSlotSync(track: CoreTrack): CoreSlot | null {
  const first = track.chain[0];
  if (!first) return null;
  if (first.type === 'sampler') return first;
  if (first.type !== 'external') return null;
  return corePluginRecords(track).get(first.id)?.kind === 'fx' ? null : first;
}

/**
 * Does this track rely on external `Surge XT.vst3` to be heard (`core-deck-play.ts` / `silentTracksNotice` when Surge XT
 * is not installed)? Built-in `Simulacrum` runs in-process inside `sas-core` and is never silent when VST3s are absent.
 */
export function playsDefaultSurge(track: CoreTrack): boolean {
  const slot = instrumentSlotSync(track);
  if (slot?.type !== 'external' || !slot.enabled) return false;
  const id = identifierOf(slot);
  if (id === SIMULACRUM_IDENTIFIER) return false;
  const record = corePluginRecords(track).get(slot.id);
  return record
    ? isDefaultSurge(record)
    : id.includes(`-${LEGACY_SURGE_SYNTH}-`) || id.toLowerCase() === SURGE_VST3_CLASS_ID;
}

/** The app's record of the track's instrument slot, or null. */
export function coreInstrumentMeta(track: CoreTrack): (CorePluginRecord & { slotId: string }) | null {
  const slot = instrumentSlotSync(track);
  const r = slot ? corePluginRecords(track).get(slot.id) : undefined;
  return slot && r ? { ...r, slotId: slot.id } : null;
}

/** S-565 G6: a track's role (core-meta.ts `coreTrackRole`: `meta['app.role']` first), re-exported for the host. */
export { coreTrackRole };

function identifierOf(slot: CoreSlot): string {
  const v = slot.fields.identifier;
  return typeof v === 'string' ? v : '';
}

/** Who a slot is: the app's record, the scan's entry for its class id (G1), another track's record, or its identifier. */
export interface CoreSlotIdentity {
  pluginId: string;
  name: string;
  kind: 'instrument' | 'fx' | null;
  source: 'record' | 'scan' | 'list' | 'project' | 'identifier';
}

/**
 * r4 (N1): a read of the plugin scan cache, bounded. On a core project the cache waits for a running first scan (up to
 * 60 s, S-555 r4); a hosting call only names or classifies a plugin from it, so it never waits that long: past the
 * bound it answers `TIMED_OUT` and the caller falls back (names from records, or "cannot tell").
 */
export const SCAN_READ_BOUND_MS = 2_000;
const TIMED_OUT = Symbol('scan read timed out');
let scanReadBound = SCAN_READ_BOUND_MS;

/** Test seam: the scan-read bound (null: the default). */
export function _setScanReadBoundForTests(ms: number | null): void {
  scanReadBound = ms ?? SCAN_READ_BOUND_MS;
}

async function boundedScanRead<T>(read: () => Promise<T>): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const bound = new Promise<typeof TIMED_OUT>((r) => {
    timer = setTimeout(() => r(TIMED_OUT), scanReadBound);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([read(), bound]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * #558: the plugin scan's display name for a bare VST3 class id (32 hex digits), which the engine core lists as a
 * slot's name when it loaded the plugin by its app id; null for anything else, or a class id the scan does not know.
 */
export async function scanNameOfClassId(classId: string): Promise<string | null> {
  if (!/^[0-9a-f]{32}$/i.test(classId)) return null;
  const name = (await scanByClassId(classId))?.descriptor.name ?? null;
  if (name !== null) return name;
  // #560: an editor opened right after a start can ask before the app has read the core's first scan (pending until
  // the idle tick, or running): wait for it, bounded, then look once more. Unresolved, the caller's fallback applies.
  const { coreFirstScanEndedWithin } = await import('./core-first-scan');
  if (!(await coreFirstScanEndedWithin(firstScanNameWait))) {
    unresolvedClassIdOnce(classId);
    return null;
  }
  const after = (await scanByClassId(classId))?.descriptor.name ?? null;
  if (after === null) unresolvedClassIdOnce(classId);
  return after;
}

/** #560: how long {@link scanNameOfClassId} waits for the first scan before it falls back. */
export const FIRST_SCAN_NAME_WAIT_MS = 5_000;
let firstScanNameWait = FIRST_SCAN_NAME_WAIT_MS;
const unresolvedSaid = new Set<string>();

function unresolvedClassIdOnce(classId: string): void {
  if (unresolvedSaid.has(classId)) return;
  unresolvedSaid.add(classId);
  console.warn(`[CoreHosting] no scan entry names the class id ${classId}; its slot keeps the default name`);
}

/** Test seam: the first-scan name wait (null: the default); clears the said-once set. */
export function _setFirstScanNameWaitForTests(ms: number | null): void {
  firstScanNameWait = ms ?? FIRST_SCAN_NAME_WAIT_MS;
  unresolvedSaid.clear();
}

async function scanByClassId(classId: string): Promise<{ descriptor: InstrumentDescriptor; instrument: boolean } | null> {
  try {
    const { pluginScanCache } = await import('./plugin-scan-cache');
    const r = await boundedScanRead(() => pluginScanCache.getByClassId(classId));
    return r === TIMED_OUT ? null : (r ?? null);
  } catch {
    return null;
  }
}

async function scanSets(): Promise<{ instruments: ReadonlySet<string>; fx: ReadonlySet<string> } | null> {
  try {
    const { pluginScanCache } = await import('./plugin-scan-cache');
    const r = await boundedScanRead(async () => ({ instruments: await pluginScanCache.getInstrumentPluginIdSet(), fx: await pluginScanCache.getFxPluginIdSet() }));
    return r === TIMED_OUT ? null : r;
  } catch {
    return null;
  }
}

async function slotIdentity(doc: CoreDocument, track: CoreTrack, slot: CoreSlot): Promise<CoreSlotIdentity | null> {
  if (slot.type === 'external' && identifierOf(slot) === SIMULACRUM_IDENTIFIER) {
    return { pluginId: DEFAULT_SYNTH, name: DEFAULT_SYNTH, kind: 'instrument', source: 'identifier' };
  }
  const rec = corePluginRecords(track).get(slot.id);
  if (rec) return { pluginId: rec.pluginId, name: rec.name, kind: rec.kind, source: 'record' };
  if (slot.type === 'sampler') return { pluginId: INSTRUMENT_SAMPLER_ID, name: 'Sampler', kind: 'instrument', source: 'identifier' };
  if (slot.type !== 'external') return null;
  const id = identifierOf(slot);
  if (id === '') return null;
  if (DEFAULT_SIMULACRUM_IDS.has(id)) {
    return { pluginId: DEFAULT_SYNTH, name: DEFAULT_SYNTH, kind: 'instrument', source: 'identifier' };
  }
  const scan = await scanByClassId(id);
  if (scan) return { pluginId: scan.descriptor.pluginId, name: scan.descriptor.name, kind: scan.instrument ? 'instrument' : 'fx', source: 'scan' };
  const listed = await listedIdentity(track, slot, id);
  if (listed) return listed;
  const other = recordsByClassId(doc).get(id.toLowerCase());
  if (other) return { pluginId: other.pluginId, name: other.name, kind: other.kind, source: 'project' };
  if (id.toLowerCase() === SURGE_VST3_CLASS_ID) {
    return {
      pluginId: 'VST3-Surge XT-4e479fad-190e4fbd',
      name: LEGACY_SURGE_SYNTH,
      kind: 'instrument',
      source: 'identifier',
    };
  }
  // A converted track's plugin identifier (`VST3-<name>-<hash>-<uid>`) names the plugin; a bare class id names nothing.
  if (id.split('-').length < 4) return null;
  const { defaultSlotName } = await import('../tools/lib/resolver-source');
  const sets = await scanSets();
  const kind = sets?.instruments.has(id) ? 'instrument' : sets?.fx.has(id) ? 'fx' : null;
  return { pluginId: id, name: defaultSlotName(slot), kind, source: 'identifier' };
}

export async function coreSlotSoundIdentity(doc: CoreDocument, track: CoreTrack, slot: CoreSlot): Promise<Pick<PluginSynthInfo, 'role' | 'instrumentId'>> {
  if (slot.type === 'sampler') return { role: 'instrument' };
  if (slot.type !== 'external') return { role: 'other' };
  const identifier = identifierOf(slot);
  if (identifier === SIMULACRUM_IDENTIFIER || DEFAULT_SIMULACRUM_IDS.has(identifier)) {
    return { role: 'instrument', instrumentId: 'internal:simulacrum' };
  }
  const identity = await slotIdentity(doc, track, slot);
  if (!identity?.kind) return { role: 'unknown' };
  if (identity.kind === 'fx') return { role: 'fx' };
  if (isDefaultSimulacrum(identity)) {
    return { role: 'instrument', instrumentId: 'internal:simulacrum' };
  }
  const classId = /^[0-9a-f]{32}$/i.test(identifier) ? identifier : corePluginRecords(track).get(slot.id)?.classId;
  const format = typeof slot.fields.format === 'string' ? slot.fields.format.toLowerCase() : '';
  if (format === 'vst3' && classId && /^[0-9a-f]{32}$/i.test(classId)) return { role: 'instrument', instrumentId: 'vst3:' + classId.toLowerCase() };
  if ((format === 'au' || format === 'audiounit') && /^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}$/i.test(identifier)) {
    return { role: 'instrument', instrumentId: 'au:' + identifier.toLowerCase() };
  }
  return { role: 'instrument' };
}

/**
 * S-565 G1: `plugin.list`'s row of the slot names it as C++ does (`name`, `identifier` = the scan id) beside the core's
 * `classId`; a core before S-565 lists the class id for both (no `classId`), which names nothing.
 */
async function listedIdentity(track: CoreTrack, slot: CoreSlot, classId: string): Promise<CoreSlotIdentity | null> {
  let r: BridgeResult<unknown>;
  try {
    r = await facadeRead('plugin.list', { trackId: track.id });
  } catch {
    return null;
  }
  if (!r.ok || !Array.isArray(r.data)) return null;
  const row = (r.data as unknown[]).find((x) => isRecord(x) && x.pluginId === slot.id);
  if (!isRecord(row) || typeof row.classId !== 'string' || row.classId.toLowerCase() !== classId.toLowerCase()) return null;
  const name = typeof row.name === 'string' ? row.name : '';
  const pluginId = typeof row.identifier === 'string' ? row.identifier : '';
  if (name === '' || pluginId === '' || pluginId === classId) return null;
  const sets = await scanSets();
  const kind = sets?.instruments.has(pluginId) ? 'instrument' : sets?.fx.has(pluginId) ? 'fx' : null;
  return { pluginId, name, kind, source: 'list' };
}

/** The instrument slot, the identity consulted when the app keeps no record of chain[0]. */
async function instrumentSlot(doc: CoreDocument, track: CoreTrack): Promise<CoreSlot | null> {
  const slot = instrumentSlotSync(track);
  if (!slot || slot.type !== 'external' || corePluginRecords(track).has(slot.id)) return slot;
  return (await slotIdentity(doc, track, slot))?.kind === 'fx' ? null : slot;
}

/**
 * Every instrument of the chain, by index: the instrument slot, and any other External whose identity is an
 * instrument (a duplicate: the core's `plugin.load` inserts an External wherever it is asked, ADR 0006's chain rule
 * covers samplers only). The legacy path's one-instrument-per-track sweep (S-040, S-042, 4b) reads this.
 */
export async function instrumentsIn(doc: CoreDocument, track: CoreTrack): Promise<number[]> {
  const out: number[] = [];
  if (await instrumentSlot(doc, track)) out.push(0);
  for (let i = 1; i < track.chain.length; i++) {
    const s = track.chain[i] as CoreSlot;
    if (s.type === 'sampler' || (s.type === 'external' && (await slotIdentity(doc, track, s))?.kind === 'instrument')) out.push(i);
  }
  return out;
}

/** Is the track's instrument the built-in default Simulacrum? */
async function instrumentIsSimulacrum(doc: CoreDocument, track: CoreTrack): Promise<boolean> {
  const slot = await instrumentSlot(doc, track);
  if (!slot || slot.type !== 'external') return false;
  if (identifierOf(slot) === SIMULACRUM_IDENTIFIER) return true;
  const id = await slotIdentity(doc, track, slot);
  return id !== null && isDefaultSimulacrum(id);
}

async function scanFxRead(pluginId: string): Promise<InstrumentDescriptor | null | 'unknown'> {
  try {
    const { pluginScanCache } = await import('./plugin-scan-cache');
    const r = await boundedScanRead(() => pluginScanCache.getFxByPluginId(pluginId));
    return r === TIMED_OUT ? 'unknown' : (r ?? null);
  } catch {
    return null;
  }
}

/** The scan's instrument entry, `null` when the scan does not list it, `'unknown'` when the scan cannot answer now. */
async function scanInstrumentRead(pluginId: string): Promise<InstrumentDescriptor | null | 'unknown'> {
  try {
    const { pluginScanCache } = await import('./plugin-scan-cache');
    const r = await boundedScanRead(async () => (await pluginScanCache.getInstrumentByPluginId(pluginId)) ?? (await pluginScanCache.getInstrumentByName(pluginId)) ?? null);
    return r === TIMED_OUT ? 'unknown' : r;
  } catch {
    return null;
  }
}

/** False while the plug-in list is not there yet (the first scan is still to come or running): "not listed" means nothing then. */
async function scanListReady(): Promise<boolean> {
  try {
    const { pluginScanCache } = await import('./plugin-scan-cache');
    return pluginScanCache.isCacheValid !== false;
  } catch {
    return true;
  }
}

/** A plug-in the list cannot place yet is not loaded: an instrument would be kept as an effect from then on. */
function cannotTellYet(plugin: string, trackId: string): PluginError {
  return new PluginError('ENGINE_ERROR', `Cannot tell yet whether "${plugin}" is an instrument (the plugin list is still loading); try again in a moment`, { trackId, plugin, reason: 'SCAN_NOT_READY', retryable: true });
}

async function scanFx(pluginId: string): Promise<InstrumentDescriptor | null> {
  const r = await scanFxRead(pluginId);
  return r === 'unknown' ? null : r;
}

async function scanInstrument(pluginId: string): Promise<InstrumentDescriptor | null> {
  const r = await scanInstrumentRead(pluginId);
  return r === 'unknown' ? null : r;
}

// ---------------------------------------------------------------------------------------------------------------
// The write path: one host call = one write context (actor, group), intents and façade methods alike
// ---------------------------------------------------------------------------------------------------------------

function corePanelActorOf(pluginId: string): Actor {
  return { participantId: `plugin:${pluginId}`, kind: 'human', surface: 'plugin', verified: true };
}

function assertWritable(what: string): void {
  if (isCoreProjectClosing()) {
    throw new PluginError('NO_PROJECT', `${what}: the project is closing; nothing was written`, { reason: PROJECT_CLOSING, retryable: false });
  }
  const ro = readOnlyRefusal<unknown>();
  if (ro && !ro.ok) throw coreFailure(what, ro);
}

/**
 * Run a hosting write in the call's write context: the registry's or a gateway command's when there is one (it keeps
 * that actor and group), else its own (the panel's actor, `plan:call-<intent>`: one undo step), recorded in the
 * IntentLog when no user intent or command records it.
 */
async function hostingWrite<R>(call: CoreHostingCall, method: string, args: readonly unknown[], fn: () => Promise<R>): Promise<R> {
  assertWritable(method);
  assertSameProject(call, method);
  if (currentCoreWrite()) return fn();
  const exec = getCurrentExecuteContext();
  const user = getCurrentUserIntent();
  const actor = exec?.actor ?? corePanelActorOf(call.pluginId);
  const ctx = coreWriteContextFor(actor, exec?.intentId ?? user?.intentId ?? randomUUID(), call.gesture);
  if (exec !== undefined || user !== undefined) return runInCoreWrite(ctx, fn);
  const { IntentLog } = await import('./intent-log');
  const log = IntentLog.getInstance();
  const h = log.begin({ projectId: call.projectRef, actor, tool: `pluginHost:${call.pluginId}.${method}`, params: { args: args.map(summariseArg) }, status: 'pending' });
  try {
    const r = await runInCoreWrite(ctx, fn);
    log.end(h, { status: 'applied', eventTypes: [] });
    return r;
  } catch (err: unknown) {
    log.end(h, { status: 'failed', error: err instanceof Error ? err.message : String(err), eventTypes: [] });
    throw err;
  }
}

/** A state blob is never copied into the IntentLog: its size only. */
function summariseArg(a: unknown): unknown {
  return typeof a === 'string' && a.length > 256 ? `<${a.length} chars>` : a;
}

function asWriteResult(r: BridgeResult<unknown>): CoreWriteResult<unknown> {
  if (r.ok) return { ok: true, data: r.data };
  // With no code, the client says whether the engine answered: an unanswered request that left this process is uncertain,
  // one that never left is definite (nothing applied), and an answer without a code is a refusal. The texts are for a
  // client that does not say.
  const msg = r.error ?? '';
  const code =
    r.errorCode ??
    (r.unanswered !== undefined ? (r.unanswered === 'unknown' ? 'UNCERTAIN' : 'NOT_CONNECTED') : undefined) ??
    (/may already have been applied|ECONNRESET|socket hang up/i.test(msg) ? 'UNCERTAIN' : /Not connected|ECONNREFUSED/i.test(msg) ? 'NOT_CONNECTED' : 'ENGINE_ERROR');
  const f: CoreWriteFailure = {
    ok: false,
    errorCode: code,
    // S-600: an audio file the core just received is still being read: calm words (core-intents.ts); S-747: a database
    // file where audio is expected (the sampler, audio.import): plain words, never retryable (below)
    error: isAudioClassifyingBusy(code, r.details)
      ? AUDIO_CLASSIFYING_MESSAGE
      : isPluginStillBusy(code, r.details)
        ? PLUGIN_STILL_BUSY_MESSAGE
        : code === DATABASE_FILE_REFUSED
          ? databaseFileRefusedMessage(databaseFileRefused(r))
          : (r.error ?? 'the new engine refused it'),
    ...(r.details !== undefined ? { details: r.details } : {}),
    retryable: code === 'ENGINE_BUSY' || code === 'WRITER_BUSY' || code === 'NOT_CONNECTED',
  };
  return f;
}

/** A failure that may still have applied (the transport gave up, or the link dropped after the send). */
function maybeApplied(f: { errorCode?: string }): boolean {
  return f.errorCode === 'RPC_TIMEOUT' || f.errorCode === 'UNCERTAIN';
}

/** Re-read the document (the store missed or may have missed a change): every decision after this reads it fresh. */
async function resyncStore(): Promise<void> {
  assertCoreMutationContinuation();
  const store = peekCoreDocumentStore();
  if (!store?.getDocument()) return;
  try {
    await store.resync();
    assertCoreMutationContinuation();
  } catch (err: unknown) {
    assertCoreMutationContinuation();
    console.warn(`[CoreHosting] re-read of the document failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * One façade method of the plugin wire, in the current write context (its actor and group), in the document's write
 * lane. `structural` (a slot in or out): the store is waited on (bounded) for the seq after the one it held when the
 * request left the lane; a miss, or a failure that may have applied, is uncertain: the document is re-read before
 * the caller decides anything from it.
 */
async function facade(call: CoreHostingCall, method: string, params: Record<string, unknown>, structural: boolean): Promise<CoreWriteResult<unknown>> {
  assertSameProject(call, method);
  const { soundFilesOf, withEngineSounds } = await import('./sound-file-for-engine');
  try {
    params = await withEngineSounds(method, params);
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), errorCode: 'AUDIO_FILE_UNREADABLE', retryable: false };
  }
  const files = soundFilesOf(method, params);
  if (!files.length) return facadeOnce(call, method, params, structural);
  const { importInTurn } = await import('./long-import');
  return importInTurn(files, () => facadeOnce(call, method, params, structural));
}

async function facadeOnce(call: CoreHostingCall, method: string, params: Record<string, unknown>, structural: boolean): Promise<CoreWriteResult<unknown>> {
  assertSameProject(call, method); // another project may be open by now
  const o = coreWriteOptions();
  const engine = await hostingEngine();
  let before = 0;
  const r = await inCoreWriteLane(async () => {
    assertCoreOperationCurrent();
    const store = peekCoreDocumentStore();
    before = Math.max(store?.getDocument()?.seq ?? 0, store?.getSeenSeq() ?? 0);
    const received = beginCoreMutation(method, params);
    const reply = asWriteResult(await engine.coreHostingCall(method, { ...params, actor: o.actor, ...(o.group !== undefined ? { group: o.group } : {}) }));
    received?.(reply);
    assertCoreMutationContinuation();
    return reply;
  });
  assertCoreMutationContinuation();
  // A C++ `{success: false}` changed nothing: nothing to wait for.
  const refused = r.ok && isRecord(r.data) && r.data.success === false;
  if (r.ok && !refused) noteCoreWrite();
  if (structural && !refused && (r.ok || maybeApplied(r))) {
    const caughtUp = r.ok ? await awaitCoreSeq(before + 1) : false;
    if (caughtUp) nameCorePanelEdit(before + 1, method);
    else await resyncStore();
  }
  return r;
}

/** A read of the plugin wire (no actor, no lane). */
async function facadeRead(method: string, params: Record<string, unknown>): Promise<BridgeResult<unknown>> {
  return (await hostingEngine()).coreHostingCall(method, params);
}

/** `{success: true}` (the core's C++ answer), else the call failed as C++ fails it. */
function succeeded(data: unknown): boolean {
  return isRecord(data) && data.success === true;
}

/** The track as the store holds it now (after a structural write), or the refusal. */
function trackNow(trackId: string): CoreTrack {
  const place = findCoreTrack(docOrThrow().project, trackId);
  if (!place) throw new PluginError('TRACK_NOT_FOUND', `Track not found: ${trackId}`, { trackId });
  return place.track;
}

/**
 * Record what the app loaded into a slot (one `meta.patch` of `app.plugins`; records of slots no longer in the chain
 * pruned). Past the value's 1 KiB the OTHER slots' records are dropped (effects first, oldest first) so this one is
 * kept; every drop and every refusal is logged.
 */
async function recordPlugin(track: CoreTrack, slotId: string, value: CorePluginRecord): Promise<void> {
  await recordPlugins(track, [[slotId, value]]);
}

/** {@link recordPlugin} for several slots in ONE `meta.patch` (S-647: the copies of a `track.copyFxFrom`). */
async function recordPlugins(track: CoreTrack, values: ReadonlyArray<[string, CorePluginRecord]>): Promise<void> {
  if (values.length === 0) return;
  const kept = new Set(values.map(([id]) => id));
  const label = [...kept].join(', ');
  const others = [...corePluginRecords(track).entries()].filter(([id]) => !kept.has(id));
  const fits = (rest: Array<[string, CorePluginRecord]>): Record<string, CorePluginRecord> | null => {
    const next: Record<string, CorePluginRecord> = Object.fromEntries([...rest, ...values]);
    return Buffer.byteLength(JSON.stringify(next), 'utf8') <= PLUGINS_VALUE_MAX ? next : null;
  };
  let rest = others;
  let next = fits(rest);
  const order = [...others.filter(([, r]) => r.kind === 'fx'), ...others.filter(([, r]) => r.kind !== 'fx')];
  while (next === null && order.length > 0) {
    const [dropped] = order.splice(0, 1);
    rest = rest.filter(([id]) => id !== dropped?.[0]);
    console.warn(`[CoreHosting] track ${track.id}: the name record of slot ${dropped?.[0]} was dropped to keep ${label}'s (1 KiB)`);
    next = fits(rest);
  }
  if (next === null) {
    console.error(`[CoreHosting] track ${track.id}: the plugin record of slot ${label} is over 1 KiB by itself and is not kept`);
    return;
  }
  if (JSON.stringify(next) === JSON.stringify(track.meta[PLUGINS_KEY] ?? null)) return;
  const p = metaPatchIntent({ kind: 'track', id: track.id }, { [PLUGINS_KEY]: next });
  if (!p.ok) {
    console.error(`[CoreHosting] track ${track.id}: the plugin record was refused (${p.error})`);
    return;
  }
  const r = await submitCoreIntents([p.intent]);
  if (!r.ok) console.error(`[CoreHosting] could not record the plugins of track ${track.id}: ${r.error}`);
  else if (!r.data.caughtUp) await resyncStore();
}

/** Load an external plugin into the chain (`plugin.load`); its chain index. */
async function loadExternal(call: CoreHostingCall, trackId: string, pluginId: string, index?: number): Promise<number> {
  const r = await facade(call, 'plugin.load', { trackId, pluginId, ...(index !== undefined ? { index } : {}) }, true);
  if (!r.ok) throw loadFailed(pluginId, r);
  if (typeof r.data !== 'number' || !Number.isInteger(r.data)) throw new PluginError('ENGINE_ERROR', `plugin.load answered ${JSON.stringify(r.data)}`, { reason: 'REPLY_SHAPE' });
  return r.data;
}

async function removeSlot(call: CoreHostingCall, trackId: string, pluginIndex: number): Promise<void> {
  const r = await facade(call, 'plugin.remove', { trackId, pluginIndex }, true);
  if (!r.ok) throw coreFailure('Failed to remove plugin', r);
  if (!succeeded(r.data)) throw new PluginError('ENGINE_ERROR', `Failed to remove plugin at index ${pluginIndex}: the track or plugin index was not found`, { trackId, pluginIndex });
}

/** The live state of an External (`plugin.getRawState`), or null (S-339 (3): a rollback restores the patch). */
async function liveRawState(trackId: string, pluginIndex: number): Promise<string | null> {
  try {
    const r = await facadeRead('plugin.getRawState', { trackId, pluginIndex });
    const s = r.ok && isRecord(r.data) ? r.data.state : undefined;
    return typeof s === 'string' && s.length > 0 ? s : null;
  } catch {
    return null;
  }
}

/** What a swap took out: the instrument slot (its value, its record, its live state), for a rollback. */
interface Removed {
  slot: CoreSlot;
  record: CorePluginRecord | null;
  rawState: string | null;
}

/**
 * Take every instrument out of the chain (S-040 / S-042: the duplicates too, highest index first, the instrument
 * slot last; a failed removal ABORTS, as the legacy-engine swap does). The instrument slot's live state is read first.
 */
async function removeInstruments(call: CoreHostingCall, trackId: string): Promise<Removed | null> {
  const doc = docOrThrow();
  const t = trackNow(trackId);
  const at = await instrumentsIn(doc, t);
  const first = at.includes(0) ? (t.chain[0] as CoreSlot) : null;
  const removed: Removed | null = first
    ? { slot: first, record: corePluginRecords(t).get(first.id) ?? (await identityRecord(doc, t, first)), rawState: first.type === 'external' ? await liveRawState(trackId, 0) : null }
    : null;
  // r4 (N3): the slots to take out are decided ONCE, from this snapshot (an unidentifiable External past chain[0] is an
  // effect and stays); each is then found by its id in the document as it is now, so a re-read in between can never
  // remove another slot in its place.
  const targets = [...at].sort((a, b) => b - a).map((i) => (t.chain[i] as CoreSlot).id);
  for (const slotId of targets) {
    const i = trackNow(trackId).chain.findIndex((x) => x.id === slotId);
    if (i < 0) continue;
    await removeSlot(call, trackId, i);
    if (slotId !== first?.id) console.log(`[CoreHosting:${call.pluginId}] Removed duplicate instrument (slot ${slotId}) on ${trackId}`);
  }
  // r4 (N3): an effect the removal moved up to chain[0] stays an effect (the snapshot said so): recorded as one, so
  // the structural rule ("the first plugin is the instrument") never reads it as the instrument afterwards.
  const after = trackNow(trackId);
  const moved = after.chain[0];
  const instrumentIds = new Set(targets);
  if (moved && moved.type === 'external' && !instrumentIds.has(moved.id) && !corePluginRecords(after).has(moved.id) && t.chain.some((x) => x.id === moved.id)) {
    const id = await slotIdentity(doc, after, moved);
    await recordPlugin(after, moved.id, { pluginId: id?.pluginId ?? identifierOf(moved), name: id?.name ?? identifierOf(moved), classId: identifierOf(moved), kind: 'fx' });
  }
  return removed;
}

async function identityRecord(doc: CoreDocument, track: CoreTrack, slot: CoreSlot): Promise<CorePluginRecord | null> {
  const id = await slotIdentity(doc, track, slot);
  return id ? { pluginId: id.pluginId, name: id.name, ...(slot.type === 'external' ? { classId: identifierOf(slot) } : {}), kind: 'instrument' } : null;
}

/**
 * Put a removed instrument back at chain[0] (`slot.insert` of its own value with a new slot id: the same plugin and
 * stored state), re-record it under the new id, then give it back the live state read before the removal. Only into
 * an empty chain[0]: a load that may have applied after all is never doubled.
 */
async function restoreInstrument(call: CoreHostingCall, trackId: string, removed: Removed): Promise<boolean> {
  await resyncStore();
  const doc = docOrThrow();
  if (await instrumentSlot(doc, trackNow(trackId))) {
    console.warn(`[CoreHosting:${call.pluginId}] track ${trackId} has an instrument at chain[0] again (a load that may have applied): the old one is not put back`);
    return false;
  }
  const value: Record<string, unknown> = { ...removed.slot.fields, type: removed.slot.type, id: randomUUID(), enabled: removed.slot.enabled };
  const r = await submitCoreIntents([{ command: 'slot.insert', params: { owner: trackId, index: 0, slot: value } }]);
  if (!r.ok) {
    console.error(`[CoreHosting] the old instrument of track ${trackId} could not be put back (${r.error}); undo restores it`);
    return false;
  }
  if (!r.data.caughtUp) await resyncStore();
  const now = trackNow(trackId);
  const slot = now.chain[0];
  if (!slot) return false;
  if (removed.record) await recordPlugin(now, slot.id, removed.record);
  if (removed.rawState !== null && slot.type === 'external') {
    const s = await facade(call, 'plugin.setRawState', { trackId, pluginIndex: 0, state: removed.rawState }, false);
    if (!s.ok || !succeeded(s.data)) console.warn(`[CoreHosting:${call.pluginId}] Rollback: the old instrument of ${trackId} is back, but its patch did not apply`);
  }
  return true;
}

/**
 * Load an instrument at chain[0] into a chain with none (checked on a fresh read: never a second instrument), record
 * it, then sweep any other instrument (4b: one instrument per track).
 */
async function loadInstrumentAt0(call: CoreHostingCall, trackId: string, pluginId: string): Promise<void> {
  const doc = docOrThrow();
  const t = trackNow(trackId);
  if ((await instrumentsIn(doc, t)).length > 0) {
    throw new PluginError('ENGINE_ERROR', `Track ${trackId} already has an instrument; nothing was loaded (one instrument per track)`, { trackId, pluginId, reason: 'INSTRUMENT_PRESENT' });
  }
  const targetId = DEFAULT_SIMULACRUM_IDS.has(pluginId) ? DEFAULT_SYNTH : pluginId;
  const pre = new Set(t.chain.map((s) => s.id));
  await loadExternal(call, trackId, targetId, 0);
  const now = trackNow(trackId);
  const slot = now.chain[0];
  if (!slot || pre.has(slot.id)) {
    console.error(`[CoreHosting:${call.pluginId}] "${targetId}" was loaded on ${trackId} but the document does not show it at chain[0]`);
    return;
  }
  const name = DEFAULT_SIMULACRUM_IDS.has(targetId)
    ? DEFAULT_SYNTH
    : ((await scanInstrument(targetId))?.name ?? targetId);
  await recordPlugin(now, slot.id, { pluginId: targetId, name, classId: identifierOf(slot), kind: 'instrument' });
  await sweepExtraInstruments(call, trackId);
}

/** 4b: remove every instrument but chain[0]'s (highest index first); a failure is logged, the load stands. */
async function sweepExtraInstruments(call: CoreHostingCall, trackId: string): Promise<void> {
  const doc = docOrThrow();
  const t = trackNow(trackId);
  const extra = (await instrumentsIn(doc, t)).filter((i) => i !== 0).sort((a, b) => b - a);
  for (const i of extra) {
    try {
      await removeSlot(call, trackId, i);
      console.warn(`[CoreHosting:${call.pluginId}] Removed duplicate instrument (index ${i}) on ${trackId}: one instrument per track`);
    } catch (err: unknown) {
      console.warn(`[CoreHosting:${call.pluginId}] Failed to remove duplicate instrument (index ${i}) on ${trackId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * A swap: every instrument out (its live state kept), the new one in at chain[0]. A load that fails is re-read before
 * deciding: the old instrument goes back (with its patch) only into an empty chain[0]; a load that may still apply
 * (`RPC_TIMEOUT`, a dropped link) leaves the chain to the core, and the error says so.
 */
async function swapInstrument(call: CoreHostingCall, trackId: string, load: () => Promise<void>): Promise<void> {
  const removed = await removeInstruments(call, trackId);
  try {
    await load();
  } catch (err: unknown) {
    const uncertain = err instanceof PluginError && (err.code === 'TIMEOUT' || err.details?.reason === 'UNCERTAIN');
    if (uncertain) await resyncStore();
    if (removed && !uncertain) await restoreInstrument(call, trackId, removed);
    else if (removed) await sweepExtraInstruments(call, trackId);
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// (1) Tracks and their instruments
// ---------------------------------------------------------------------------------------------------------------

/** The core façade's name rule (`track.create`): empty, over 256 bytes or holding a control character → the default. */
function trackName(raw: unknown, pluginId: string): string {
  const name = typeof raw === 'string' ? raw : `${pluginId}-${Date.now()}`;
  // eslint-disable-next-line no-control-regex
  return name.length === 0 || Buffer.byteLength(name, 'utf8') > 256 || /[\u0000-\u001f\u007f]/u.test(name) ? 'New Track' : name;
}

/**
 * How long a create waits for the core's first plugin scan before its one retry of a refused load (combined2: in a
 * fresh home the core's first scan walks every installed plugin, minutes on a full machine, and Surge XT is not in its
 * list until the walk reaches it). Bounded: the panel's other calls queue behind the create meanwhile.
 */
export const CREATE_LOAD_SCAN_WAIT_MS = 60_000;
/** The pause before the one retry when no first scan runs or is armed (the core's scan index may still be loading). */
export const CREATE_LOAD_RETRY_MS = 1_500;
/** How often a create re-checks an ARMED first scan (it starts within ~2 s of the app being idle with the project). */
const ARMED_POLL_MS = 1_000;

let createRetryDelay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Test seam: the retry's pauses. */
export function _setCoreCreateRetryDelayForTests(fn: ((ms: number) => Promise<void>) | null): void {
  createRetryDelay = fn ?? ((ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)));
}

/**
 * r4 (N1): ONE wait per first scan, shared by every create that waits on it (a 5-voice ensemble waits once, not five
 * times), and a scan a wait already timed out on (still running, the same run) fails the next creates at once.
 */
let sharedScanWait: { key: unknown; done: Promise<{ scanning: boolean }> } | null = null;
let expiredScanKey: unknown = undefined;

export function _resetCoreScanWaitForTests(): void {
  sharedScanWait = null;
  expiredScanKey = undefined;
}

/**
 * Before the one retry: wait (bounded) for THIS core start's first plugin scan to finish. An armed scan starts once
 * the app is idle with the project open (core-first-scan.ts), a running one is awaited, and one ended by a link loss
 * or a new engine start is re-armed by that start (its connect or heal), so the loop follows it. It leaves early when
 * the project closes or another one opens (the caller then refuses). `scanning`: a first scan was still running or
 * armed when the wait ended (the error says so).
 */
async function beforeLoadRetry(call: CoreHostingCall): Promise<{ scanning: boolean }> {
  let scan: typeof import('./core-first-scan');
  try {
    scan = await import('./core-first-scan');
  } catch {
    await createRetryDelay(CREATE_LOAD_RETRY_MS);
    return { scanning: false };
  }
  const keyOf = (): unknown => {
    const phase = scan.coreFirstScanPhase();
    return phase === 'running' ? scan.coreFirstScanInFlight() : phase === 'pending' ? `pending:${scan.coreFirstScanStart()}` : null;
  };
  const key = keyOf();
  if (key === null) {
    expiredScanKey = undefined;
    await createRetryDelay(CREATE_LOAD_RETRY_MS);
    return { scanning: false };
  }
  if (expiredScanKey !== undefined && expiredScanKey === key) return { scanning: true };
  const pendingWait = sharedScanWait;
  if (pendingWait !== null && pendingWait.key === key) return pendingWait.done;
  const projectRef = call.projectRef;
  const done = (async (): Promise<{ scanning: boolean }> => {
    const deadline = Date.now() + CREATE_LOAD_SCAN_WAIT_MS;
    for (;;) {
      if (getCurrentCoreProject()?.id !== projectRef || isCoreProjectClosing()) return { scanning: false };
      const phase = scan.coreFirstScanPhase();
      if (phase === 'settled') return { scanning: false };
      const left = deadline - Date.now();
      if (left <= 0) {
        expiredScanKey = keyOf();
        return { scanning: true };
      }
      const running = phase === 'running' ? scan.coreFirstScanInFlight() : null;
      if (running) await Promise.race([running, createRetryDelay(left)]);
      else await createRetryDelay(Math.min(ARMED_POLL_MS, left));
    }
  })();
  sharedScanWait = { key, done };
  try {
    return await done;
  } finally {
    if (sharedScanWait?.done === done) sharedScanWait = null;
  }
}

/**
 * The instrument of a new track (e2e hosting-r2: the core refused "Failed to load plugin: Surge XT" now and then,
 * and the panel got a silent, empty track). A definite refusal inserted nothing (`insert_external` refuses before
 * its `slot.insert`), so ONE retry is safe: after the core's running first scan, else after a short pause. A second
 * refusal takes the new track out again (same undo step) and the panel is told why (the scan is still running, or the
 * load failed); a load that may still apply
 * (a timeout) keeps the track and says so. Either way the error reaches the panel's "Failed to create track" toast.
 */
/** Take a new track out again (its create's undo step), as the panel never got it. */
async function takeOutNewTrack(trackId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const r = await submitCoreIntents([{ command: 'track.remove', params: { trackId } }]);
  if (!r.ok) return { ok: false, error: r.error };
  if (!r.data.caughtUp) await resyncStore();
  return { ok: true };
}

/**
 * The default synth on a track that has none, asked for by a tool or an agent. While the first plug-in scan still runs
 * the engine refuses the load and inserts nothing, so it waits for that scan as a new track does, then loads once more.
 */
async function loadInstrumentAfterScan(call: CoreHostingCall, trackId: string, plugin: string, what: string): Promise<void> {
  try {
    return await loadInstrumentAt0(call, trackId, plugin);
  } catch (e: unknown) {
    if (!(e instanceof PluginError) || e.details?.loadFailure !== 'scanNotReady') throw e;
    const { scanning } = await beforeLoadRetry(call);
    if (getCurrentCoreProject()?.id !== call.projectRef) throw projectChanged(what);
    if (isCoreProjectClosing()) throw new PluginError('NO_PROJECT', `${what}: the project is closing; nothing more was written`, { reason: PROJECT_CLOSING, retryable: false });
    if (scanning) throw e;
  }
  await loadInstrumentAt0(call, trackId, plugin);
}

/** A track with the default synth is there: its sound is chosen soon, so what that choice reads is read now. */
async function warmSoundChoice(): Promise<void> {
  await Promise.allSettled([
    simulacrumPresetService.getCategories(),
    semanticPatchesEnabled() ? getPresetRetrievalService().warm() : Promise.resolve(),
  ]);
}

async function loadNewTrackInstrument(call: CoreHostingCall, trackId: string, plugin: string): Promise<void> {
  const uncertain = (): PluginError =>
    new PluginError('TIMEOUT', `The track was added, but loading "${plugin}" on it timed out; it may still finish loading (check the track before generating)`, { trackId, plugin, reason: 'INSTRUMENT_LOAD_UNCERTAIN' });
  const kindOf = (e: unknown): CoreLoadFailureKind | 'timeout' | 'other' =>
    e instanceof PluginError ? (e.code === 'TIMEOUT' ? 'timeout' : typeof e.details?.loadFailure === 'string' ? (e.details.loadFailure as CoreLoadFailureKind) : 'other') : 'other';
  let err: unknown;
  try {
    await loadInstrumentAt0(call, trackId, plugin);
    return;
  } catch (e: unknown) {
    err = e;
  }
  let kind = kindOf(err);
  if (kind === 'timeout') throw uncertain();
  let scanning = false;
  // Retry only what the scan can change: the core's SCAN_NOT_READY, or a core before S-565's plain refusal (it
  // cannot tell). A typed "not listed" / "record unreadable" / conflict is definite: no retry.
  // r4 (N1): only a load failure the scan can cure; never `other` (no project, the project changed, an instrument
  // already there): those are thrown as they are, after the new track is taken out.
  if (kind === 'other') {
    await takeOutNewTrack(trackId);
    throw err;
  }
  if (kind === 'scanNotReady' || kind === 'plain') {
    console.warn(`[CoreHosting:${call.pluginId}] loading "${plugin}" on new track ${trackId} failed; retrying once after the plugin scan: ${err instanceof Error ? err.message : String(err)}`);
    scanning = (await beforeLoadRetry(call)).scanning;
    if (getCurrentCoreProject()?.id !== call.projectRef) throw projectChanged('createTrack');
    if (isCoreProjectClosing()) throw new PluginError('NO_PROJECT', 'createTrack: the project is closing; nothing more was written', { reason: PROJECT_CLOSING, retryable: false });
    try {
      await loadInstrumentAt0(call, trackId, plugin);
      return;
    } catch (e: unknown) {
      err = e;
      kind = kindOf(e);
      if (kind === 'timeout') throw uncertain();
    }
  }
  const r = await takeOutNewTrack(trackId);
  const kept = r.ok ? 'the track was not added' : `the empty track could not be taken out (${r.error}); delete it or undo`;
  if (scanning || kind === 'scanNotReady') {
    throw new PluginError(
      'PLUGIN_NOT_FOUND',
      `The new engine is still scanning your plugins and "${plugin}" is not in its list yet; ${kept}. Try again when the plugin scan finishes.`,
      { trackId, plugin, reason: 'PLUGIN_SCAN_IN_PROGRESS', trackRemoved: r.ok, retryable: true }
    );
  }
  const advice =
    kind === 'notFound'
      ? 'Its plugin scan does not list it: install it, or rescan plugins in Settings.'
      : kind === 'recordInvalid'
        ? 'Rescan plugins in Settings to rebuild the plugin list.'
        : 'Try again in a moment; if it keeps failing, rescan plugins in Settings.';
  throw new PluginError(
    'PLUGIN_NOT_FOUND',
    `Could not load "${plugin}" on the new track (${err instanceof Error ? err.message : String(err)}); ${kept}. ${advice}`,
    { trackId, plugin, reason: 'INSTRUMENT_LOAD_FAILED', trackRemoved: r.ok, ...(kind !== 'other' ? { loadFailure: kind } : {}) }
  );
}

/**
 * The legacy `createTrack` (plugin-host-impl.ts `createTrackReserved`): a track in the ACTIVE scene, owned by the
 * panel, with its instrument when `loadSynth` (the panel's `instrumentPluginId`, else `synthName`, else Simulacrum). A
 * failed load is NOT a silent warning here, unlike legacy (`loadNewTrackInstrument`: one retry, then the error). The track joins the panel's bus in that scene when it has one (legacy G1).
 * The limit counts the panel's tracks in the document plus the creates in flight; a create the store has not shown
 * yet re-reads the document before its reservation ends, so the next create counts it.
 */
const createTrack: CoreHostingHandler = async (call, [raw]) => {
  // Every option is type-checked where it is read (no unchecked cast of the panel's object).
  const options: Record<string, unknown> = isRecord(raw) ? raw : {};
  if (!call.activeSceneId) {
    throw new PluginError('NO_ACTIVE_SCENE', 'No active scene selected. Select a scene before creating tracks.', { pluginId: call.pluginId });
  }
  const doc = docOrThrow();
  const scene = findCoreScene(doc.project, call.activeSceneId)?.scene;
  if (!scene) {
    throw new PluginError('NO_ACTIVE_SCENE', `The active scene "${call.activeSceneId}" is not in the open project`, { pluginId: call.pluginId, sceneId: call.activeSceneId });
  }
  await call.assertSceneMeter?.(scene.id);
  const max = call.maxTracks ?? DEFAULT_MAX_TRACKS;
  const owned = scene.tracks.filter((t) => ownerOf(t) === call.pluginId).length;
  const pending = pendingCreates.get(call.pluginId) ?? 0;
  if (owned + pending >= max) {
    throw new PluginError('TRACK_LIMIT_EXCEEDED', `Plugin "${call.pluginId}" has reached the maximum of ${max} tracks`, { pluginId: call.pluginId, maxTracks: max });
  }
  pendingCreates.set(call.pluginId, pending + 1);
  try {
    return await hostingWrite(call, 'createTrack', [raw], async (): Promise<PluginTrackHandle> => {
      const name = trackName(options.name, call.pluginId);
      const role = typeof options.role === 'string' && options.role.length > 0 ? options.role : null;
      const trackId = await insertEmptyPanelTrack(call.pluginId, scene.id, name, role, options.trackIndex);
      const instrumentPluginId = typeof options.instrumentPluginId === 'string' && options.instrumentPluginId.length > 0 ? options.instrumentPluginId : null;
      let instrumentName: string | null = null;
      if (options.loadSynth === true) {
        const plugin = instrumentPluginId ?? (typeof options.synthName === 'string' && options.synthName.length > 0 ? options.synthName : DEFAULT_SYNTH);
        await loadNewTrackInstrument(call, trackId, plugin);
        if (DEFAULT_SIMULACRUM_IDS.has(plugin) || DEFAULT_SURGE_IDS.has(plugin)) void warmSoundChoice();
      }
      if (instrumentPluginId && !DEFAULT_SIMULACRUM_IDS.has(instrumentPluginId)) {
        instrumentName = (await scanInstrument(instrumentPluginId))?.name ?? instrumentPluginId;
      }
      const returnedPluginId = instrumentPluginId && !DEFAULT_SIMULACRUM_IDS.has(instrumentPluginId) ? instrumentPluginId : null;
      console.log(`[CoreHosting:${call.pluginId}] Created track: ${name} (${trackId})`);
      return {
        id: trackId,
        name,
        dbId: trackId,
        ...(role !== null ? { role } : {}),
        instrumentPluginId: returnedPluginId,
        instrumentName,
      };
    });
  } finally {
    const n = (pendingCreates.get(call.pluginId) ?? 1) - 1;
    if (n > 0) pendingCreates.set(call.pluginId, n);
    else pendingCreates.delete(call.pluginId);
  }
};

/**
 * The panel's empty track, as ONE `track.insert` in the current write context (createTrack's value, shared with
 * {@link coreInsertPanelTrack}): the owner meta, the role, the panel's bus in that scene, no instrument, an empty clip.
 * Returns the track's id.
 */
async function insertEmptyPanelTrack(pluginId: string, sceneId: string, name: string, role: string | null, trackIndex?: unknown): Promise<string> {
  const now = findCoreScene(docOrThrow().project, sceneId)?.scene;
  if (!now) throw new PluginError('NO_ACTIVE_SCENE', `The scene "${sceneId}" is not in the open project`, { pluginId, sceneId });
  const index = typeof trackIndex === 'number' && Number.isInteger(trackIndex) ? Math.min(Math.max(0, trackIndex), now.tracks.length) : now.tracks.length;
  const id = randomUUID();
  const busId = panelBusIdOf(now, pluginId);
  const r = await submitCoreIntents([
    {
      command: 'track.insert',
      params: {
        sceneId,
        index,
        track: { id, name, role, kind: 'midi', busId, levelDb: 0, pan: 0, muted: false, soloed: false, chain: [], audioClips: [], meta: { [OWNER_KEY]: pluginId } },
        clip: { notes: [] },
      },
    },
  ]);
  assertCoreMutationContinuation();
  if (!r.ok) {
    if (!hasCoreMutationObserver() && maybeApplied(r)) await resyncStore();
    throw coreFailure('Failed to create track', r);
  }
  if (!r.data.caughtUp) await resyncStore();
  return typeof r.data.result.trackId === 'string' ? r.data.result.trackId : id;
}

/**
 * S-639 B2b: a panel's EMPTY track in ANY scene of the open core project, with no UI or playback side effect (the
 * panels' active scene is not moved, no panel is notified): the same document as that panel's empty `createTrack`
 * (one `track.insert`: `meta['app.owner']`, the role, the panel's bus there, the name rule), in the caller's write
 * context (a tool call's plan group). The panel's track limit in that scene applies (`maxTracks`, the panel's own,
 * else the host default). Returns createTrack's handle.
 */
export async function coreInsertPanelTrack(
  pluginId: string,
  sceneId: string,
  opts: { name?: string; role?: string; maxTracks?: number; assertSceneMeter?: (sceneId: string) => Promise<void>; beforeInsert?: () => void }
): Promise<PluginTrackHandle> {
  const doc = docOrThrow();
  const scene = findCoreScene(doc.project, sceneId)?.scene;
  if (!scene) throw new PluginError('NO_ACTIVE_SCENE', `The scene "${sceneId}" is not in the open project`, { pluginId, sceneId });
  // re-review AMEND: the panel's meter gate for THAT scene (createTrack's own gate), before anything is written
  await opts.assertSceneMeter?.(sceneId);
  const call: CoreHostingCall = { pluginId, activeSceneId: null, projectRef: getCurrentCoreProject()?.id ?? '', ...(opts.maxTracks !== undefined ? { maxTracks: opts.maxTracks } : {}) };
  // NIT: the panel's creates in flight count too (createTrack's counter), so a panel create and a tool insert at once
  // cannot pass its limit
  const release = coreHostingKit.reserveCreate(call, scene);
  const name = trackName(opts.name, pluginId);
  const role = typeof opts.role === 'string' && opts.role.length > 0 ? opts.role : null;
  try {
    return await hostingWrite(call, 'createTrack', [{ name, role, sceneId }], async (): Promise<PluginTrackHandle> => {
      // Internal composite admission: all unsent gates passed; keep their outcome separate from uncertain writes.
      opts.beforeInsert?.();
      const id = await insertEmptyPanelTrack(pluginId, sceneId, name, role);
      assertCoreMutationContinuation();
      console.log(`[CoreHosting:${pluginId}] Created track (scene ${sceneId}): ${name} (${id})`);
      return { id, name, dbId: id, ...(role !== null ? { role } : {}), instrumentPluginId: null, instrumentName: null };
    });
  } finally {
    release();
  }
}

/**
 * #619: the track's instrument when it is not the default (Surge XT, a sampler, none), for the panel's track handle:
 * the app's record of it, else (a track converted from v1 keeps no record) the slot's identity as getTrackInstrument
 * resolves it. A slot nothing can name still answers its identifier, so the panel asks getTrackInstrument and shows
 * it as missing, never as the default.
 */
export async function coreCustomInstrument(doc: CoreDocument, track: CoreTrack): Promise<{ pluginId: string; name: string } | null> {
  // A listing never reads the engine (the panel's track list): the document, the app's records and the scan cache as
  // it stands only. getTrackInstrument, asked per track, still resolves fully (plugin.list, a scan read).
  const slot = instrumentSlotSync(track);
  if (!slot || slot.type !== 'external') return null;
  if (identifierOf(slot) === SIMULACRUM_IDENTIFIER) return null;
  const rec = corePluginRecords(track).get(slot.id);
  const id: { pluginId: string; name: string } | null = rec
    ? (rec.kind === 'fx' ? null : { pluginId: rec.pluginId, name: rec.name })
    : await cachedSlotIdentity(doc, slot);
  if (!id) return null;
  if (isDefaultSimulacrum(id) || isSamplerMarker(id.pluginId)) return null;
  return id;
}

/** #619: an unrecorded External's identity from the scan cache, other tracks' records, or a converted identifier. */
async function cachedSlotIdentity(doc: CoreDocument, slot: CoreSlot): Promise<{ pluginId: string; name: string } | null> {
  const id = identifierOf(slot);
  if (id === '') return null;
  if (id === SIMULACRUM_IDENTIFIER || DEFAULT_SIMULACRUM_IDS.has(id)) {
    return { pluginId: DEFAULT_SYNTH, name: DEFAULT_SYNTH };
  }
  let scan: { descriptor: InstrumentDescriptor; instrument: boolean } | undefined;
  try {
    const { pluginScanCache } = await import('./plugin-scan-cache');
    scan = pluginScanCache.peekByClassId(id);
  } catch {
    scan = undefined;
  }
  if (scan) return scan.instrument ? { pluginId: scan.descriptor.pluginId, name: scan.descriptor.name } : null;
  const other = recordsByClassId(doc).get(id.toLowerCase());
  if (other) return other.kind === 'fx' ? null : { pluginId: other.pluginId, name: other.name };
  if (id.toLowerCase() === SURGE_VST3_CLASS_ID) {
    return { pluginId: 'VST3-Surge XT-4e479fad-190e4fbd', name: LEGACY_SURGE_SYNTH };
  }
  if (id.split('-').length >= 4) {
    const { defaultSlotName } = await import('../tools/lib/resolver-source');
    return { pluginId: id, name: defaultSlotName(slot) };
  }
  // Nothing names it (yet): its identifier, so the panel asks getTrackInstrument and shows it as missing or resolved.
  return { pluginId: id, name: id };
}

/**
 * `getTrackInstrument`: null for the built-in default (`Simulacrum` by id or name, or no instrument / sampler), else
 * the scan's descriptor of the external VST3/AU instrument (including legacy `Surge XT.vst3` on saved/ported projects
 * under Option A!), or a `missing` descriptor if not installed.
 */
const getTrackInstrument: CoreHostingHandler = async (call, [trackId]): Promise<InstrumentDescriptor | null> => {
  const { doc, track } = ownedTrack(call, trackId);
  const slot = await instrumentSlot(doc, track);
  if (!slot || slot.type !== 'external') return null;
  if (identifierOf(slot) === SIMULACRUM_IDENTIFIER) return null;
  const id = await slotIdentity(doc, track, slot);
  if (!id) {
    const missing = await scanListReady();
    return { pluginId: identifierOf(slot), name: identifierOf(slot), manufacturer: '', type: 'vst3', category: '', ...(missing ? { missing } : {}) };
  }
  if (isDefaultSimulacrum(id) || isSamplerMarker(id.pluginId)) return null;
  const listed = await scanInstrumentRead(id.pluginId);
  if (listed !== null && listed !== 'unknown') return listed;
  // "Missing" only from a list that is there: during the first scan an installed instrument is not listed yet.
  const missing = listed === null && (await scanListReady());
  return { pluginId: id.pluginId, name: id.name, manufacturer: '', type: 'vst3', category: '', ...(missing ? { missing } : {}) };
};

/**
 * `setTrackInstrument`: the same instrument is a no-op (the patch is kept); otherwise every instrument leaves the chain
 * and the new one loads at chain[0], in ONE undo step (`swapInstrument`). Built-in Simulacrum loads without any plugin
 * scan; external VST3/AU plugins not in the scan are refused before anything changes.
 */
const setTrackInstrument: CoreHostingHandler = async (call, args) => {
  const [trackId, pluginId] = args;
  const { doc, track } = ownedTrack(call, trackId);
  if (typeof pluginId !== 'string' || pluginId.length === 0) throw new PluginError('VALIDATION_ERROR', 'pluginId is required');
  const inst = await instrumentSlot(doc, track);
  const current = inst ? await slotIdentity(doc, track, inst) : null;
  if (
    current &&
    (current.pluginId === pluginId ||
      (isDefaultSimulacrum(current) && DEFAULT_SIMULACRUM_IDS.has(pluginId)) ||
      (isDefaultSurge(current) && DEFAULT_SURGE_IDS.has(pluginId)))
  ) {
    console.log(`[CoreHosting:${call.pluginId}] setTrackInstrument: "${pluginId}" already loaded on ${track.id}: preserving patch (no reload)`);
    return;
  }
  // A scan that cannot answer now ('unknown') leaves it to the core (its typed refusal comes back unchanged).
  if (!DEFAULT_SIMULACRUM_IDS.has(pluginId) && (await scanInstrumentRead(pluginId)) === null) {
    throw new PluginError('PLUGIN_NOT_FOUND', `Failed to load plugin "${pluginId}": the plugin scan does not list it; nothing was changed`, { trackId: track.id, pluginId });
  }
  await hostingWrite(call, 'setTrackInstrument', args, () => swapInstrument(call, track.id, () => loadInstrumentAt0(call, track.id, pluginId)));
};

/**
 * The sampler at chain[0] for a sampler sound (legacy `ensureSampler`): kept when there, else every instrument leaves
 * (its live state kept) and an empty sampler loads (`plugin.loadBuiltIn {builtInName: sampler, index: 0}`).
 */
async function ensureSampler(call: CoreHostingCall, trackId: string, marker: string, name: string): Promise<{ index: number; removed: Removed | null; created: boolean }> {
  const t = trackNow(trackId);
  if (t.chain[0]?.type === 'sampler') return { index: 0, removed: null, created: false };
  const removed = await removeInstruments(call, trackId);
  const r = await facade(call, 'plugin.loadBuiltIn', { trackId, builtInName: 'sampler', index: 0 }, true);
  if (!r.ok || !succeeded(r.data)) {
    if (removed && !(!r.ok && maybeApplied(r))) await restoreInstrument(call, trackId, removed);
    throw r.ok ? new PluginError('ENGINE_ERROR', 'Failed to load built-in plugin: sampler', { trackId }) : coreFailure('Failed to load the sampler', r);
  }
  const now = trackNow(trackId);
  const slot = now.chain[0];
  if (slot) await recordPlugin(now, slot.id, { pluginId: marker, name, kind: 'instrument' });
  return { index: 0, removed, created: true };
}

/**
 * A sampler sound the core refused: a sampler this call loaded leaves again and the old instrument comes back (with
 * its patch); an existing sampler keeps its old sound (the core changes nothing on a failed import). A failure that
 * may still apply is left to the core. The error says which.
 */
async function samplerSoundFailed(call: CoreHostingCall, trackId: string, what: string, r: CoreWriteResult<unknown>, ensured: { removed: Removed | null; created: boolean }): Promise<PluginError> {
  if (!r.ok && maybeApplied(r)) return coreFailure(`${what} (it may still apply)`, r);
  let tail = 'the sampler keeps its previous sound';
  if (ensured.created) {
    try {
      if (trackNow(trackId).chain[0]?.type === 'sampler') await removeSlot(call, trackId, 0);
      tail = ensured.removed && (await restoreInstrument(call, trackId, ensured.removed)) ? 'the previous instrument was put back' : 'the sampler this call loaded was removed';
    } catch (err: unknown) {
      tail = `the new sampler could not be rolled back (${err instanceof Error ? err.message : String(err)}); undo restores the track`;
    }
  }
  return r.ok ? new PluginError('ENGINE_ERROR', `${what}; ${tail}`, { trackId }) : coreFailure(`${what}; ${tail}`, r);
}

/** A restore replay (scene or project load) on a core project: the document already holds the sound. */
function holdsSamplerSound(track: CoreTrack): boolean {
  const first = track.chain[0];
  return first?.type === 'sampler' && Array.isArray(first.fields.zones) && first.fields.zones.length > 0;
}

/** The legacy `setTrackDrumKit` (drum-kit-service.ts `applyDrumKit`): one sample on every key of the sampler. */
const setTrackDrumKit: CoreHostingHandler = async (call, args) => {
  const [trackId, kit] = args;
  const { track, scene } = ownedTrack(call, trackId);
  if (!isRecord(kit) || typeof kit.samplePath !== 'string' || kit.samplePath.length === 0) throw new PluginError('VALIDATION_ERROR', 'samplePath is required');
  const samplePath = kit.samplePath;
  if (kit.restore === true && holdsSamplerSound(track)) return;
  const { reRootSamplePath } = await import('./drum-kit-service');
  await hostingWrite(call, 'setTrackDrumKit', args, async () => {
    const name = samplePath.split(/[\\/]/).pop() ?? 'drum-sample';
    const ensured = await ensureSampler(call, track.id, DRUM_SAMPLER_ID, name);
    const r = await facade(call, 'sampler.setSingleSound', { trackId: track.id, pluginIndex: ensured.index, samplePath: reRootSamplePath(samplePath), openEnded: true }, true);
    if (!r.ok || !succeeded(r.data)) throw await samplerSoundFailed(call, track.id, 'Failed to set sampler sound', r, ensured);
    // The panel's restore key (legacy `track:<dbId>:samplePath`), the drum family's getTrackSound source.
    await putPanelData(call, { kind: 'scene', sceneId: scene.id }, `track:${track.id}:samplePath`, samplePath);
  });
};

/** The legacy `setTrackInstrumentSampler`: disjoint, ordered zones on the sampler (`sampler.setMultiZone`). */
const setTrackInstrumentSampler: CoreHostingHandler = async (call, args) => {
  const [trackId, instrument] = args;
  const { track } = ownedTrack(call, trackId);
  if (!isRecord(instrument) || !Array.isArray(instrument.zones) || instrument.zones.length === 0) {
    throw new PluginError('VALIDATION_ERROR', 'instrument.zones must contain at least one zone');
  }
  let prevMax = -1;
  const zones: Array<Record<string, unknown>> = [];
  const { reRootSamplePath } = await import('./drum-kit-service');
  for (let i = 0; i < instrument.zones.length; i++) {
    const z: unknown = instrument.zones[i];
    const ok = (k: unknown): k is number => typeof k === 'number' && Number.isInteger(k) && k >= 0 && k <= 127;
    if (!isRecord(z) || typeof z.samplePath !== 'string' || z.samplePath.length === 0 || !ok(z.rootKey) || !ok(z.minKey) || !ok(z.maxKey) || z.minKey > z.maxKey) {
      throw new PluginError('VALIDATION_ERROR', `zone ${i} has invalid fields`);
    }
    if (z.minKey <= prevMax) {
      throw new PluginError('VALIDATION_ERROR', `zones must be disjoint and ordered low to high (zone ${i} minKey=${z.minKey} overlaps prevMax=${prevMax})`);
    }
    prevMax = z.maxKey;
    zones.push({ samplePath: reRootSamplePath(z.samplePath), rootKey: z.rootKey, minKey: z.minKey, maxKey: z.maxKey, openEnded: z.openEnded === true });
  }
  if (instrument.restore === true && holdsSamplerSound(track)) return;
  const name = typeof instrument.name === 'string' && instrument.name.length > 0 ? instrument.name : 'instrument';
  await hostingWrite(call, 'setTrackInstrumentSampler', args, async () => {
    const ensured = await ensureSampler(call, track.id, INSTRUMENT_SAMPLER_ID, name);
    const r = await facade(call, 'sampler.setMultiZone', { trackId: track.id, pluginIndex: ensured.index, zones }, true);
    if (!r.ok || !succeeded(r.data)) throw await samplerSoundFailed(call, track.id, 'Failed to configure instrument sampler', r, ensured);
    const now = trackNow(track.id);
    const slot = now.chain[0];
    if (slot) await recordPlugin(now, slot.id, { pluginId: INSTRUMENT_SAMPLER_ID, name, kind: 'instrument' });
  });
};

/**
 * The legacy `loadSynthPlugin`: an effect lands at the chain's end; an instrument lands at chain[0] of a track with
 * none (one instrument per track: a track that has one keeps it, the same instrument answers its index, another is
 * refused, `setTrackInstrument` swaps). Its chain index.
 */
const loadSynthPlugin: CoreHostingHandler = async (call, args) => {
  const [trackId, pluginName] = args;
  const { doc, track } = ownedTrack(call, trackId);
  if (typeof pluginName !== 'string' || pluginName.length === 0) throw new PluginError('VALIDATION_ERROR', 'pluginName is required');
  const isBuiltinSim = DEFAULT_SIMULACRUM_IDS.has(pluginName);
  const listed = isBuiltinSim ? 'instrument' : await scanInstrumentRead(pluginName);
  const fxListed = listed === 'unknown' || listed === null ? await scanFxRead(pluginName) : null;
  const named = DEFAULT_SURGE_IDS.has(pluginName);
  const fx = fxListed !== null && fxListed !== 'unknown';
  if (!named && !fx && (listed === 'unknown' || (listed === null && !(await scanListReady())))) throw cannotTellYet(pluginName, track.id);
  const asInstrument = (listed !== null && listed !== 'unknown') || (named && !fx);
  if (asInstrument) {
    const inst = await instrumentSlot(doc, track);
    if (inst) {
      const id = await slotIdentity(doc, track, inst);
      if (
        id &&
        (id.pluginId === pluginName ||
          (isDefaultSimulacrum(id) && DEFAULT_SIMULACRUM_IDS.has(pluginName)) ||
          (isDefaultSurge(id) && DEFAULT_SURGE_IDS.has(pluginName)))
      ) {
        return 0;
      }
      throw new PluginError('ENGINE_ERROR', `Track ${track.id} already has an instrument; use setTrackInstrument to change it (one instrument per track)`, { trackId: track.id, plugin: pluginName, reason: 'INSTRUMENT_PRESENT' });
    }
    return hostingWrite(call, 'loadSynthPlugin', args, async () => {
      await loadInstrumentAfterScan(call, track.id, pluginName, 'loadSynthPlugin');
      return 0;
    });
  }
  return hostingWrite(call, 'loadSynthPlugin', args, async () => {
    const index = await loadExternal(call, track.id, pluginName);
    const now = trackNow(track.id);
    const slot = now.chain[index];
    if (slot) await recordPlugin(now, slot.id, { pluginId: pluginName, name: (await scanFx(pluginName))?.name ?? pluginName, classId: identifierOf(slot), kind: 'fx' });
    return index;
  });
};

/**
 * The legacy `setTrackRole` (S-565 G6): the role and its coarse transition family (`familyFromProvenanceAndRole`, as
 * the legacy path stamps `tracks.layer_family`), ONE `meta.patch` of `app.role` + `app.layerFamily` (the core has no
 * role intent after `track.insert`; readers take `meta['app.role'] ?? track.role`, `coreTrackRole`). An unclassified
 * role clears the family. A frozen track's freeze is lifted after the write (S-578, `liftingFreeze`).
 */
const setTrackRole: CoreHostingHandler = async (call, args) => {
  const [trackId, role] = args;
  const { track } = ownedTrack(call, trackId);
  if (typeof role !== 'string' || role.length === 0 || role.length > 64) throw new PluginError('VALIDATION_ERROR', 'role must be a string of 1-64 characters');
  const { familyFromProvenanceAndRole } = await import('../../music-engine/services/layer-family-resolver');
  const family = familyFromProvenanceAndRole(call.pluginId, role, undefined, call.generatorType === 'sample' ? 'sample' : 'synth');
  const p = metaPatchIntent({ kind: 'track', id: track.id }, { [META_REGISTRY.track.role]: role, [META_REGISTRY.track.layerFamily]: family ?? null });
  if (!p.ok) throw new PluginError('VALIDATION_ERROR', `setTrackRole: ${p.error}`, { trackId: track.id, role });
  await hostingWrite(call, 'setTrackRole', args, async () => {
    const r = await submitCoreIntents([p.intent]);
    if (!r.ok) throw coreFailure('Failed to set the track role', r);
  });
};

/** The legacy `removePlugin`: the slot at `pluginIndex` (its record no longer names a slot of the chain). */
const removePlugin: CoreHostingHandler = async (call, args) => {
  const [trackId, pluginIndex] = args;
  const { track } = ownedTrack(call, trackId);
  if (typeof pluginIndex !== 'number' || !Number.isInteger(pluginIndex) || pluginIndex < 0) throw new PluginError('VALIDATION_ERROR', 'pluginIndex must be a chain index');
  await hostingWrite(call, 'removePlugin', args, async () => {
    await removeSlot(call, track.id, pluginIndex);
  });
};

// ---------------------------------------------------------------------------------------------------------------
// (2) State
// ---------------------------------------------------------------------------------------------------------------

function indexArg(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new PluginError('VALIDATION_ERROR', 'pluginIndex must be a chain index');
  return v;
}

function stateArg(v: unknown): string {
  if (typeof v !== 'string' || v.length === 0) throw new PluginError('VALIDATION_ERROR', 'state must be a non-empty base64 string');
  return v;
}

/**
 * The legacy `setPluginState` (a legacy-engine ValueTree, base64): on an External the core reads the node's `state`
 * attribute and converts it to its own state in memory (S-538); on a legacy-engine built-in it sets the params.
 */
const setPluginState: CoreHostingHandler = async (call, args) => {
  const [trackId, pluginIndex, state] = args;
  const { track } = ownedTrack(call, trackId);
  const index = indexArg(pluginIndex);
  const s = stateArg(state);
  await hostingWrite(call, 'setPluginState', args, async () => {
    const r = await facade(call, 'plugin.setState', { trackId: track.id, pluginIndex: index, state: s }, false);
    if (!r.ok) throw coreFailure('Failed to set plugin state', r);
    if (!succeeded(r.data)) throw new PluginError('ENGINE_ERROR', 'Failed to set plugin state: the new engine could not read this state for the plugin', { trackId: track.id, pluginIndex: index });
  });
};

/**
 * The legacy getPluginState returns a ValueTree. Recent cores also wrap an external plugin's state.
 * Older cores can return NOT_AVAILABLE for an external. Raw capture is available in that case.
 */
const getPluginState: CoreHostingHandler = async (call, [trackId, pluginIndex]) => {
  const { track } = ownedTrack(call, trackId);
  const index = indexArg(pluginIndex);
  const r = await facadeRead('plugin.getState', { trackId: track.id, pluginIndex: index });
  if (!r.ok) {
    if (r.errorCode === 'NOT_AVAILABLE') {
      throw new PluginError(
        'NOT_IMPLEMENTED',
        'getPluginState is not available for this plugin on projects made with the new engine: it keeps the plugin\'s own state, not the desktop engine\'s state tree (use getRawPluginState)',
        { reason: 'UNSUPPORTED_IN_CORE_PROJECT', method: 'getPluginState', coreCode: 'NOT_AVAILABLE', trackId: track.id, pluginIndex: index }
      );
    }
    throw coreFailure('Failed to get plugin state', r);
  }
  if (typeof r.data !== 'string' || r.data.length === 0) throw new PluginError('ENGINE_ERROR', 'Failed to get plugin state: no plugin at that index', { trackId: track.id, pluginIndex: index });
  return r.data;
};

/** The legacy `getRawPluginState`: the plugin's own state (the live one when its chain is ready, else the stored). */
const getRawPluginState: CoreHostingHandler = async (call, [trackId, pluginIndex]) => {
  const { track } = ownedTrack(call, trackId);
  const index = indexArg(pluginIndex);
  const r = await facadeRead('plugin.getRawState', { trackId: track.id, pluginIndex: index });
  if (!r.ok) throw coreFailure('Failed to get raw plugin state', r);
  const state = isRecord(r.data) ? r.data.state : undefined;
  if (typeof state !== 'string' || state.length === 0) throw new PluginError('ENGINE_ERROR', 'Failed to get raw plugin state: the plugin has no state yet', { trackId: track.id, pluginIndex: index });
  return state;
};

/**
 * The legacy `setRawPluginState`: the core takes its own state or today's engine's (a VST3 `VC2!` container, an AU
 * plist) and converts the latter in memory (S-538); one `plugin.setStateRef` intent, none for the same bytes.
 */
const setRawPluginState: CoreHostingHandler = async (call, args) => {
  const [trackId, pluginIndex, state] = args;
  const { track } = ownedTrack(call, trackId);
  const index = indexArg(pluginIndex);
  const s = stateArg(state);
  await hostingWrite(call, 'setRawPluginState', args, async () => {
    const r = await facade(call, 'plugin.setRawState', { trackId: track.id, pluginIndex: index, state: s }, false);
    if (!r.ok) throw coreFailure('Failed to set raw plugin state', r);
    if (!succeeded(r.data)) throw new PluginError('ENGINE_ERROR', 'Failed to set raw plugin state: the new engine could not read this state for the plugin', { trackId: track.id, pluginIndex: index });
  });
};

/**
 * The legacy `persistTrackPresetState` wrote `tracks.preset_state` (the track's durable sound). On a core project the
 * plugin's state IS the slot's stored state, saved with the package by the set that applied it, so there is nothing
 * more to keep; the label rides the panel's `track:<id>:presetName` (as shufflePreset writes it).
 */
const persistTrackPresetState: CoreHostingHandler = async (call, args) => {
  const [trackId, preset] = args;
  const { track, scene } = ownedTrack(call, trackId);
  if (!isRecord(preset) || typeof preset.state !== 'string' || (preset.stateType !== 'raw' && preset.stateType !== 'valuetree')) {
    throw new PluginError('VALIDATION_ERROR', 'preset must be {state, stateType: raw | valuetree, name?}');
  }
  if (typeof preset.name === 'string' && preset.name.length > 0) {
    const name = preset.name;
    await hostingWrite(call, 'persistTrackPresetState', [trackId, { name, stateType: preset.stateType }], () =>
      putPanelData(call, { kind: 'scene', sceneId: scene.id }, `track:${track.id}:presetName`, name)
    );
  }
};

/**
 * S-639 B3: the legacy `applySurgeFxpPreset(trackId, fxpPath, pluginIndex = 0)` (SDK 2.58) on a core project. The
 * manifest's `requiresSurgeXT` and the panel's own track, then the legacy read itself (surge-fxp-read.ts: the same
 * roots, the same refusals, the same <PLUGIN> state), applied with the core's `plugin.setState` (the state form
 * shufflePreset's library presets already apply). The legacy `persistTrackPresetState` label rides the panel's
 * `track:<id>:presetName`, in the same step. No new core method is needed (the ledger's old note was wrong:
 * plugin.loadFxpPreset is dropped, but the legacy method never used it).
 */
const applySurgeFxpPreset: CoreHostingHandler = async (call, args) => {
  call.assertCapability?.('requiresSurgeXT');
  const [trackId, fxpPath, pluginIndex] = args;
  const { track, scene } = ownedTrack(call, trackId);
  const index = pluginIndex === undefined ? 0 : indexArg(pluginIndex);
  if (typeof fxpPath !== 'string' || fxpPath.length === 0) throw new PluginError('VALIDATION_ERROR', 'fxpPath must be a non-empty path');
  const { readSurgeFxpState } = await import('./surge-fxp-read');
  const { stateB64, resolvedPath } = await readSurgeFxpState(fxpPath);
  const path = await import('path');
  const name = path.basename(resolvedPath).replace(/\.fxp$/i, '');
  await hostingWrite(call, 'applySurgeFxpPreset', [track.id, fxpPath, index], async () => {
    const { invalidateParamCache } = await import('./plugin-host-mixins/instrument');
    invalidateParamCache(track.id); // a preset change moves every value
    const r = await facade(call, 'plugin.setState', { trackId: track.id, pluginIndex: index, state: stateB64 }, false);
    if (!r.ok) throw coreFailure(`Failed to apply preset to track ${track.id}`, r);
    if (!succeeded(r.data)) {
      throw new PluginError('ENGINE_ERROR', `Failed to apply preset to track ${track.id}: the new engine could not read this state for the plugin`, { trackId: track.id, pluginIndex: index });
    }
    await putPanelData(call, { kind: 'scene', sceneId: scene.id }, `track:${track.id}:presetName`, name);
  });
};

/**
 * What a core track's instrument is, for the preset and generation tools (`dsl_set_preset`, `dsl_generate_midi`):
 * the built-in default Simulacrum (`'simulacrum'`), none at all (an empty or recovered track), or another instrument
 * (including external VST3 `Surge XT` on saved/ported projects under Option A, Diva, Serum, or Sampler). Read-only.
 */
export async function coreTrackInstrumentKind(
  trackId: string,
): Promise<{ kind: 'simulacrum' } | { kind: 'surge' } | { kind: 'none' } | { kind: 'other'; name: string }> {
  const doc = docOrThrow();
  const place = findCoreTrack(doc.project, trackId);
  if (!place) return { kind: 'none' };
  if (await instrumentIsSimulacrum(doc, place.track)) return { kind: 'simulacrum' };
  const inst = await instrumentSlot(doc, place.track);
  if (!inst) return { kind: 'none' };
  const { defaultSlotName } = await import('../tools/lib/resolver-source');
  return { kind: 'other', name: (await slotIdentity(doc, place.track, inst))?.name ?? defaultSlotName(inst) };
}

/**
 * The legacy `awaitStateApplied` reads the engine's deferred verdict; the core has none (its digests carry
 * `applyVerified: null`), so the answer is the legacy "can't tell" (`unsupported`), which the SDK reads as unknown.
 */
const awaitStateApplied: CoreHostingHandler = async (call, [trackId, opts]): Promise<StateApplyVerdict> => {
  const { doc, track } = ownedTrack(call, trackId);
  try {
    let pluginIndex = isRecord(opts) && typeof opts.pluginIndex === 'number' ? opts.pluginIndex : undefined;
    if (pluginIndex === undefined) {
      if (!(await instrumentSlot(doc, track))) return { status: 'unsupported' };
      pluginIndex = 0;
    }
    const timeoutMs = isRecord(opts) && typeof opts.timeoutMs === 'number' ? opts.timeoutMs : undefined;
    // S-565 G5: the core's digests carry the child's verdict (`applyVerified` / `applyVerdict`); a core before it
    // sends neither, which the shared reader answers `unsupported` at once (the legacy "can't tell").
    const engine = await hostingEngine();
    const { awaitStateAppliedVerdict } = await import('./state-apply-verdict');
    return await awaitStateAppliedVerdict(
      {
        getPluginStateDigests: async (trackIds: string[]) => {
          const r = await engine.coreHostingCall('plugin.getStateDigests', { trackIds });
          return r.ok ? { ok: true, data: r.data as never } : { ok: false, error: r.error ?? 'failed', ...(r.errorCode !== undefined ? { errorCode: r.errorCode } : {}) };
        },
      },
      track.id,
      pluginIndex,
      timeoutMs
    );
  } catch {
    return { status: 'unsupported' };
  }
};

// ---------------------------------------------------------------------------------------------------------------
// Panel data (the S6 port) from inside a hosting write
// ---------------------------------------------------------------------------------------------------------------

function dataCaller(call: CoreHostingCall): CorePanelDataCaller {
  const w = currentCoreWrite();
  const exec = getCurrentExecuteContext();
  const ctx = w ?? coreWriteContextFor(exec?.actor ?? corePanelActorOf(call.pluginId), exec?.intentId ?? randomUUID());
  return { pluginId: call.pluginId, actor: ctx.actor, ...(ctx.group !== undefined ? { group: ctx.group } : {}), projectRef: call.projectRef };
}

/** A panel data write the hosting call makes for the panel (legacy `dataService.set`): best-effort, never fatal. */
async function putPanelData(call: CoreHostingCall, scope: CorePanelDataScope, key: string, value: unknown): Promise<void> {
  const port = corePanelDataPort();
  if (!port || isCoreProjectClosing()) return;
  try {
    await port.set(dataCaller(call), scope, key, value);
  } catch (err: unknown) {
    if (hasCoreMutationObserver()) throw err;
    console.warn(`[CoreHosting:${call.pluginId}] panel data ${key} not written:`, err instanceof Error ? err.message : err);
  }
}

async function getPanelData(call: CoreHostingCall, scope: CorePanelDataScope, key: string): Promise<unknown> {
  const port = corePanelDataPort();
  if (!port) return null;
  try {
    return (await port.get(dataCaller(call), scope, key)) ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// (3) Presets
// ---------------------------------------------------------------------------------------------------------------

async function trackNotes(track: CoreTrack): Promise<PluginMidiNote[]> {
  const store = peekCoreDocumentStore();
  if (!store) return [];
  const r = await store.getClips([track.clipId]);
  if (!r.ok) return [];
  return [...(r.data[0]?.notes ?? [])]
    .sort((a, b) => a.start - b.start || a.pitch - b.pitch)
    .map((n) => ({ pitch: n.pitch, startBeat: n.start / TICKS_PER_QUARTER, durationBeats: n.dur / TICKS_PER_QUARTER, velocity: n.vel }));
}

/**
 * `shufflePreset`: selects a Simulacrum preset from the 3,369-patch catalog across the 24 unified unsplit categories
 * (supporting both Random and pinned-anchor `afp1`+`s12` Similar shuffle, Favorites, and Hide from Shuffle), and
 * applies its `PatchSpec` JSON via `plugin.setRawState`. External VST3 instruments (including legacy `Surge XT.vst3`
 * on saved/ported projects under Option A) are refused (`INCOMPATIBLE`); an empty track gets built-in Simulacrum first.
 */
const shufflePreset: CoreHostingHandler = async (call, args) => {
  const [trackId, excludeNames, options] = args;
  const { track, scene } = ownedTrack(call, trackId);
  return hostingWrite(call, 'shufflePreset', args, async (): Promise<ShufflePresetResult> => {
    const sceneScope: CorePanelDataScope = { kind: 'scene', sceneId: scene.id };
    const storedRole = await getPanelData(call, sceneScope, `track:${track.id}:role`);
    const role = typeof storedRole === 'string' && storedRole.length > 0 ? storedRole : (coreTrackRole(track) ?? '');
    const live = isRecord(options) && typeof options.description === 'string' ? options.description.trim() : '';
    const storedPrompt = live ? null : await getPanelData(call, sceneScope, `track:${track.id}:prompt`);
    const prompt = live || (typeof storedPrompt === 'string' ? storedPrompt.trim() : '');
    const shuffleMode = isRecord(options) && options.mode === 'similar' ? 'similar' : 'random';
    const explicitCategory =
      isRecord(options) && typeof (options as { category?: unknown }).category === 'string'
        ? ((options as { category: string }).category.trim() || null)
        : null;
    const storedCategoryRaw = await getPanelData(call, sceneScope, `track:${track.id}:presetCategory`);
    const storedCategory = typeof storedCategoryRaw === 'string' ? storedCategoryRaw : null;
    const storedPreset = await getPanelData(call, sceneScope, `track:${track.id}:presetName`);
    const storedPresetIdRaw = await getPanelData(call, sceneScope, `track:${track.id}:presetId`);
    const storedAnchorIdRaw = await getPanelData(call, sceneScope, `track:${track.id}:similarAnchorPresetId`);

    let now = trackNow(track.id);
    if (!(await instrumentIsSimulacrum(docOrThrow(), now))) {
      const inst = await instrumentSlot(docOrThrow(), now);
      if (inst) {
        const { defaultSlotName } = await import('../tools/lib/resolver-source');
        const name = (await slotIdentity(docOrThrow(), now, inst))?.name ?? defaultSlotName(inst);
        throw new PluginError(
          'INCOMPATIBLE',
          `Preset shuffle applies to the built-in Simulacrum synth. "${name}" patches are changed in the plugin's own editor, not by shuffle.`,
          { trackId: track.id, instrument: name },
        );
      }
      await loadInstrumentAt0(call, track.id, DEFAULT_SYNTH);
      now = trackNow(track.id);
    }
    if (!(await instrumentIsSimulacrum(docOrThrow(), now))) {
      throw new PluginError('PLUGIN_NOT_FOUND', 'No Simulacrum synth found on track for preset shuffle', { trackId: track.id });
    }

    const { simulacrumPresetService } = await import('../../music-engine/services/simulacrum-preset-service');
    let currentPresetId = typeof storedPresetIdRaw === 'string' && storedPresetIdRaw.length > 0 ? storedPresetIdRaw : null;
    if (!currentPresetId) {
      const raw = await liveRawState(track.id, 0);
      if (raw) currentPresetId = simulacrumPresetService.extractPresetIdFromRawStateSync(raw);
    }
    const pinnedAnchorId =
      shuffleMode === 'similar'
        ? (typeof storedAnchorIdRaw === 'string' && storedAnchorIdRaw.length > 0
            ? storedAnchorIdRaw
            : currentPresetId)
        : null;

    const tried: string[] = Array.from(
      new Set<string>([
        ...(Array.isArray(excludeNames) ? excludeNames.filter((n): n is string => typeof n === 'string') : []),
        ...(typeof storedPreset === 'string' ? [storedPreset] : []),
      ]),
    );
    const maxAttempts = 3;
    let lastCategory = storedCategory ?? 'Synths';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let preset: Awaited<ReturnType<typeof simulacrumPresetService.shufflePreset>>;
      try {
        preset = await simulacrumPresetService.shufflePreset({
          pluginId: call.pluginId,
          role,
          currentId: currentPresetId,
          anchorId: pinnedAnchorId,
          mode: shuffleMode,
          excludeNames: tried,
          category: explicitCategory,
          description: shuffleMode === 'similar' ? null : (prompt || null),
          currentCategory: storedCategory,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new PluginError('ENGINE_ERROR', msg, { category: lastCategory, triedNames: tried });
      }
      lastCategory = preset.category;
      const r = await facade(call, 'plugin.setRawState', { trackId: track.id, pluginIndex: 0, state: preset.stateBase64 }, false);
      if (r.ok && succeeded(r.data)) {
        await putPanelData(call, sceneScope, `track:${track.id}:presetId`, preset.id);
        await putPanelData(
          call,
          sceneScope,
          `track:${track.id}:similarAnchorPresetId`,
          shuffleMode === 'similar' ? (pinnedAnchorId ?? preset.id) : null,
        );
        await putPanelData(call, sceneScope, `track:${track.id}:presetName`, preset.badgeName);
        await putPanelData(call, sceneScope, `track:${track.id}:presetCategory`, preset.category);
        console.log(`[CoreHosting:${call.pluginId}] Shuffled Simulacrum preset on track ${track.id}: ${preset.badgeName} [${preset.id}]`);
        return { presetName: preset.badgeName, presetCategory: preset.category };
      }
      console.warn(
        `[CoreHosting:${call.pluginId}] Simulacrum preset ${preset.badgeName} [${preset.id}] failed on attempt ${attempt}/${maxAttempts}: ${r.ok ? 'the engine could not read it' : r.error}`,
      );
      tried.push(preset.badgeName, preset.name, preset.id);
    }
    throw new PluginError('ENGINE_ERROR', `All ${maxAttempts} preset shuffle attempts failed for category "${lastCategory}"`, { category: lastCategory, triedNames: tried });
  });
};

// ---------------------------------------------------------------------------------------------------------------
// Reads a panel's generation needs
// ---------------------------------------------------------------------------------------------------------------

/**
 * The legacy `getTrackSound` (track-sound-read.ts `readTrackSound`), by THIS panel's family, the source addressed by
 * its id (on core projects the row id): synth → the instrument's raw state (`stateType: raw`, which the apply side
 * sets with `setRawPluginState`), labelled by the panel's preset name; drum → the panel's `track:<id>:samplePath`;
 * instrument → the cursor entry of the panel's `track:<id>:soundHistory`. Read-only, ownership-free (legacy).
 */
const getTrackSound: CoreHostingHandler = async (call, [sourceTrackDbId]): Promise<TrackSoundSnapshot | null> => {
  const doc = activeCoreDocument()?.doc;
  const id = typeof sourceTrackDbId === 'string' ? sourceTrackDbId : '';
  if (!doc || !id) return null;
  const place = findCoreTrack(doc.project, id);
  if (!place) return null;
  const { familyFromPluginId } = await import('../tools/lib/track-sound-context');
  const family = familyFromPluginId(call.pluginId);
  if (!family) return null;
  const scope: CorePanelDataScope = { kind: 'scene', sceneId: place.scene.id };
  if (family === 'synth') {
    const slot = await instrumentSlot(doc, place.track);
    if (!slot || slot.type !== 'external') return null;
    const ident = await slotIdentity(doc, place.track, slot);
    const { instrumentId } = await coreSlotSoundIdentity(doc, place.track, slot);
    const r = await facadeRead('plugin.getRawState', { trackId: id, pluginIndex: 0 });
    const state = r.ok && isRecord(r.data) ? r.data.state : undefined;
    if (typeof state !== 'string' || state.length === 0) return null;
    const label = await getPanelData(call, scope, `track:${id}:presetName`);
    return {
      kind: 'preset',
      state,
      label: typeof label === 'string' && label.length > 0 ? label : 'preset',
      stateType: 'raw',
      ...(instrumentId ? { instrumentId } : {}),
      ...(ident && !isDefaultSimulacrum(ident) ? { instrument: { pluginId: ident.pluginId, name: ident.name } } : {}),
    };
  }
  if (family === 'instrument') {
    const sh = await getPanelData(call, scope, `track:${id}:soundHistory`);
    const entries = isRecord(sh) && Array.isArray(sh.entries) ? (sh.entries as unknown[]) : [];
    if (entries.length === 0 || !isRecord(sh)) return null;
    const idx = typeof sh.cursor === 'number' && sh.cursor >= 0 && sh.cursor < entries.length ? sh.cursor : entries.length - 1;
    const entry = entries[idx];
    const d = isRecord(entry) && isRecord(entry.descriptor) ? entry.descriptor : null;
    const zones = d ? zonesOf(d.zones) : [];
    if (!d || zones.length === 0) return null;
    const label = isRecord(entry) && typeof entry.label === 'string' ? entry.label : undefined;
    const displayName = typeof d.displayName === 'string' ? d.displayName : (coreInstrumentMeta(place.track)?.name ?? label ?? 'instrument');
    return {
      kind: 'instrument',
      displayName,
      instrumentId: typeof d.instrumentId === 'string' ? d.instrumentId : null,
      zones,
      label: label ?? displayName,
    };
  }
  const samplePath = await getPanelData(call, scope, `track:${id}:samplePath`);
  if (typeof samplePath !== 'string' || samplePath.length === 0) return null;
  return { kind: 'sample', samplePath, label: samplePath.split(/[\\/]/).pop() ?? 'sample' };
};

/** The zones of a stored sound (every field checked; a malformed zone drops the whole sound). */
function zonesOf(v: unknown): InstrumentZone[] {
  if (!Array.isArray(v)) return [];
  const out: InstrumentZone[] = [];
  for (const z of v) {
    if (!isRecord(z) || typeof z.samplePath !== 'string' || typeof z.rootKey !== 'number' || typeof z.minKey !== 'number' || typeof z.maxKey !== 'number') return [];
    out.push({ samplePath: z.samplePath, rootKey: z.rootKey, minKey: z.minKey, maxKey: z.maxKey, openEnded: z.openEnded === true });
  }
  return out;
}

/**
 * The legacy `getGenerationContext` (generation-context-service.ts): every other track of the call's scene with MIDI,
 * from the document (role, owner, name, notes; the budget and the groove-leader pins as legacy). Another panel's
 * prompt is that panel's data (not readable here), so `prompt` is absent.
 */
export async function coreGenerationContextForScene(sceneId: string | null | undefined, excludeTrackId: unknown, opts: unknown, logTag = 'CoreGeneration'): Promise<PluginGenerationContext> {
  const read = await readCoreMusicalContextSnapshotFor(sceneId);
  if (!read) throw notLoaded();
  read.check();
  const musical = read.context;
  const doc = docOrThrow();
  const scene = read.sceneId ? coreSceneFor(doc, read.sceneId) : null;
  const { assembleGenerationContext } = await import('./generation-context-service');
  const exclude = typeof excludeTrackId === 'string' ? excludeTrackId : undefined;
  const pins = isRecord(opts) && Array.isArray(opts.pinTrackDbIds) ? opts.pinTrackDbIds.filter((p): p is string => typeof p === 'string') : undefined;
  const candidates: Parameters<typeof assembleGenerationContext>[0] = [];
  for (const t of scene?.tracks ?? []) {
    if (t.id === exclude) continue;
    const notes = await trackNotes(t);
    if (notes.length === 0) continue;
    candidates.push({ trackId: t.id, role: coreTrackRole(t), pluginId: ownerOf(t), noteCount: notes.length, prompt: null, notes, dbId: t.id, name: t.name });
  }
  read.check();
  return assembleGenerationContext(candidates, musical, { ...(pins !== undefined ? { pinTrackDbIds: pins } : {}), logTag });
}

const getGenerationContext: CoreHostingHandler = async (call, [excludeTrackId, opts]): Promise<PluginGenerationContext> =>
  coreGenerationContextForScene(call.activeSceneId, excludeTrackId, opts, `CoreHosting:${call.pluginId}`);

// ---------------------------------------------------------------------------------------------------------------
// (4) Track external FX (chain indices, as the legacy track-external-fx-service.ts)
// ---------------------------------------------------------------------------------------------------------------

/**
 * The track's external effects by chain index: every External that is not an instrument (the instrument slot, or a
 * duplicate instrument the sweep has not removed), named by its identity (the app's record, the scan's class id,
 * another track's record), else its identifier.
 */
async function externalFxOf(doc: CoreDocument, track: CoreTrack): Promise<TrackExternalFxEntry[]> {
  const { coreEditorSlotName } = await import('./core-plugin-editors');
  const instruments = new Set(await instrumentsIn(doc, track));
  const out: TrackExternalFxEntry[] = [];
  for (let i = 0; i < track.chain.length; i++) {
    const slot = track.chain[i] as CoreSlot;
    if (slot.type !== 'external' || instruments.has(i)) continue;
    const id = await slotIdentity(doc, track, slot);
    out.push({ index: i, pluginId: id?.pluginId ?? identifierOf(slot), name: id?.name ?? (await coreEditorSlotName(slot)), enabled: slot.enabled });
  }
  return out;
}

async function assertExternalFx(doc: CoreDocument, track: CoreTrack, fxIndex: unknown): Promise<number> {
  const { notAnExternalFxWords } = await import('./core-plugin-editors');
  const i = typeof fxIndex === 'number' && Number.isInteger(fxIndex) ? fxIndex : -1;
  if (i < 0 || !(await externalFxOf(doc, track)).some((e) => e.index === i)) throw new PluginError('ENGINE_ERROR', notAnExternalFxWords(track.id, i));
  return i;
}

const getTrackExternalFx: CoreHostingHandler = async (call, [trackId]) => {
  const { doc, track } = ownedTrack(call, trackId);
  return externalFxOf(doc, track);
};

/** The legacy `loadTrackExternalFx`: an effect at the chain's end (the core refuses an instrument there by its rule). */
const loadTrackExternalFx: CoreHostingHandler = async (call, args): Promise<TrackExternalFxEntry> => {
  const [trackId, pluginId] = args;
  const { track } = ownedTrack(call, trackId);
  if (typeof pluginId !== 'string' || pluginId.length === 0) throw new PluginError('VALIDATION_ERROR', 'pluginId is required');
  const fx = await scanFx(pluginId);
  // Legacy: instruments are rejected here (the core would insert one anywhere: one instrument per track).
  if (!fx && (DEFAULT_SIMULACRUM_IDS.has(pluginId) || DEFAULT_SURGE_IDS.has(pluginId) || (await scanInstrument(pluginId)) !== null)) {
    throw new PluginError('VALIDATION_ERROR', `"${pluginId}" is an instrument, not an effect; use setTrackInstrument`, { trackId: track.id, pluginId });
  }
  if (!fx && ((await scanInstrumentRead(pluginId)) === 'unknown' || !(await scanListReady()))) throw cannotTellYet(pluginId, track.id);
  return hostingWrite(call, 'loadTrackExternalFx', args, async () => {
    const index = await loadExternal(call, track.id, pluginId);
    const now = trackNow(track.id);
    const slot = now.chain[index];
    const name = fx?.name ?? pluginId;
    if (slot) await recordPlugin(now, slot.id, { pluginId, name, classId: identifierOf(slot), kind: 'fx' });
    return { index, pluginId, name, enabled: slot?.enabled ?? true };
  });
};

const removeTrackExternalFx: CoreHostingHandler = async (call, args) => {
  const [trackId, fxIndex] = args;
  const { doc, track } = ownedTrack(call, trackId);
  const i = await assertExternalFx(doc, track, fxIndex);
  await hostingWrite(call, 'removeTrackExternalFx', args, () => removeSlot(call, track.id, i));
};

const setTrackExternalFxEnabled: CoreHostingHandler = async (call, args) => {
  const [trackId, fxIndex, enabled] = args;
  const { doc, track } = ownedTrack(call, trackId);
  const i = await assertExternalFx(doc, track, fxIndex);
  if (typeof enabled !== 'boolean') throw new PluginError('VALIDATION_ERROR', 'enabled must be true or false', { reason: 'NOT_A_BOOLEAN' });
  await hostingWrite(call, 'setTrackExternalFxEnabled', args, async () => {
    const r = await facade(call, 'plugin.setEnabled', { trackId: track.id, pluginIndex: i, enabled }, true);
    if (!r.ok) throw coreFailure('Failed to set the effect on or off', r);
    if (isRecord(r.data) && r.data.success === false) throw new PluginError('ENGINE_ERROR', `plugin.setEnabled refused: the track or plugin index was not found`, { trackId: track.id, fxIndex: i });
  });
};

/** The legacy `moveTrackExternalFx` (splice: the effect lands AT `toFxIndex`); never past the instrument at 0. */
const moveTrackExternalFx: CoreHostingHandler = async (call, args) => {
  const [trackId, from, to] = args;
  const { doc, track } = ownedTrack(call, trackId);
  const i = await assertExternalFx(doc, track, from);
  const j = typeof to === 'number' && Number.isInteger(to) ? to : -1;
  const floor = (await instrumentSlot(doc, track)) ? 1 : 0;
  if (j < floor || j >= track.chain.length) throw new PluginError('ENGINE_ERROR', `Cannot move the effect to chain index ${j} on track ${track.id}`);
  if (i === j) return;
  await hostingWrite(call, 'moveTrackExternalFx', args, async () => {
    const r = await facade(call, 'plugin.move', { trackId: track.id, fromIndex: i, toIndex: j }, true);
    if (!r.ok) throw coreFailure('Failed to move the effect', r);
  });
};

/**
 * S-647 (sas-engine-core ADR 0006 S-633 amendment, CF1-CF9): the legacy `copyTrackFxFrom` (track-fx-copy.ts) as ONE
 * `track.copyFxFrom {trackId: dest, sourceTrackId}`: the core copies the source's external effects (never its
 * instrument, never a built-in), each with its freshest state, at the dest chain's end as ONE all-or-nothing batch in
 * the call's group (one undo step with the app's `app.plugins` record of the copies). The source is addressed by its
 * row id, which on a core project IS its document id (as getTrackSound), cross-scene and ownership-free; only the
 * dest is ownership-asserted. Reply mapped to the SDK's `TrackFxCopyResult`: `builtIn` always `[]`,
 * `externalCopied` = the copies, `externalMissing` = the plugins this machine's scan does not resolve.
 */
type FxCopyState = 'live' | 'stored' | 'none';
interface FxCopied {
  sourceSlotId: string;
  slotId: string;
  name: string;
  state: FxCopyState;
}
interface FxCopyReply {
  copied: FxCopied[];
  missing: string[];
  skipped: string[];
  seq: number | null;
}

/** The core's `track.copyFxFrom` success reply, every field checked; null when it is not one. */
function fxCopyReplyOf(data: unknown): FxCopyReply | null {
  if (!isRecord(data) || data.success !== true || !Array.isArray(data.copied) || !Array.isArray(data.missing)) return null;
  const copied: FxCopied[] = [];
  for (const c of data.copied as unknown[]) {
    if (!isRecord(c) || typeof c.slotId !== 'string' || typeof c.sourceSlotId !== 'string') return null;
    if (c.state !== 'live' && c.state !== 'stored' && c.state !== 'none') return null;
    copied.push({ sourceSlotId: c.sourceSlotId, slotId: c.slotId, name: typeof c.name === 'string' ? c.name : '', state: c.state });
  }
  const missing = (data.missing as unknown[]).filter((m): m is string => typeof m === 'string');
  const skipped = Array.isArray(data.skipped) ? (data.skipped as unknown[]).map((s) => (isRecord(s) && typeof s.type === 'string' ? s.type : '?')) : [];
  const seq = typeof data.seq === 'number' && Number.isInteger(data.seq) ? data.seq : null;
  return { copied, missing, skipped, seq };
}

/** The core's typed copy refusals (CF6 + the as-built notes) in the host's words; nothing was copied in any of them. */
function fxCopyRefused(destId: string, sourceId: string, f: CoreWriteFailure): PluginError {
  const base = { trackId: destId, sourceTrackDbId: sourceId, reason: f.errorCode };
  switch (f.errorCode) {
    case 'TRACK_FROZEN':
      return new PluginError('ENGINE_ERROR', `Cannot copy effects onto track ${destId}: it is frozen (unfreeze it first); nothing was copied`, { ...base, retryable: false });
    case 'SAME_TRACK':
      return new PluginError('VALIDATION_ERROR', `Cannot copy a track's effects onto itself (${destId}); nothing was copied`, { ...base, retryable: false });
    case 'DOCUMENT_CHANGED':
      return new PluginError('NO_PROJECT', 'The project changed while the effects copy waited; nothing was copied', { ...base, retryable: false });
    case 'ENGINE_BUSY':
      return new PluginError('ENGINE_ERROR', 'The new engine is busy with other effect copies; try again in a moment (nothing was copied)', { ...base, retryable: true });
    case 'TRACK_NOT_FOUND':
      return new PluginError('TRACK_NOT_FOUND', `Track not found: ${destId}`, { ...base, retryable: false });
    default:
      return coreFailure('Failed to copy the effects', f);
  }
}

/** One log line of the copy; a copy that holds the plugin's defaults (`state: none`) says so, as a warning. */
function logFxCopy(call: CoreHostingCall, destId: string, sourceId: string, r: FxCopyReply): void {
  const n = (s: FxCopyState): number => r.copied.filter((c) => c.state === s).length;
  const defaults = r.copied.filter((c) => c.state === 'none').map((c) => c.name || c.slotId);
  const line =
    `[CoreHosting:${call.pluginId}] copyTrackFxFrom ${sourceId} -> ${destId}: ${r.copied.length} copied (${n('live')} live state, ${n('stored')} saved state, ${defaults.length} default)` +
    (r.missing.length > 0 ? `; not installed here: ${r.missing.join(', ')}` : '') +
    (r.skipped.length > 0 ? `; not copied (instrument or built-in): ${r.skipped.join(', ')}` : '');
  if (defaults.length > 0) {
    console.warn(`${line}; copied with the plugin's default settings (the source had no saved state): ${defaults.join(', ')}`);
  } else {
    console.log(line);
  }
}

const copyTrackFxFrom: CoreHostingHandler = async (call, args): Promise<TrackFxCopyResult> => {
  const [destTrackId, sourceTrackDbId] = args;
  const { doc, track } = ownedTrack(call, destTrackId);
  const sourceId = typeof sourceTrackDbId === 'string' ? sourceTrackDbId : '';
  const source = sourceId ? findCoreTrack(doc.project, sourceId) : null;
  // C++ (track-fx-copy.ts:62): an unknown source is the empty result, no error and nothing sent.
  if (!source) return { builtIn: [], externalCopied: 0, externalMissing: [] };
  return hostingWrite(call, 'copyTrackFxFrom', args, async () => {
    const r = await facade(call, 'track.copyFxFrom', { trackId: track.id, sourceTrackId: source.track.id }, false);
    if (!r.ok) {
      if (maybeApplied(r)) await resyncStore();
      throw fxCopyRefused(track.id, source.track.id, r);
    }
    const reply = fxCopyReplyOf(r.data);
    if (!reply) {
      await resyncStore();
      throw new PluginError('ENGINE_ERROR', `track.copyFxFrom answered ${JSON.stringify(r.data)?.slice(0, 200)}`, { reason: 'REPLY_SHAPE', trackId: track.id });
    }
    if (reply.seq !== null && !(await awaitCoreSeq(reply.seq))) await resyncStore();
    if (reply.copied.length > 0) {
      // The copies' names as the app loaded them on the source (its records), so they read as effects on any chain,
      // a dest with no instrument included (an External at chain[0] reads as the instrument without a record).
      const srcRecords = corePluginRecords(source.track);
      const now = trackNow(track.id);
      const values: Array<[string, CorePluginRecord]> = [];
      for (const c of reply.copied) {
        const slot = now.chain.find((s) => s.id === c.slotId);
        if (!slot) continue;
        const rec = srcRecords.get(c.sourceSlotId);
        const srcSlot = source.track.chain.find((s) => s.id === c.sourceSlotId);
        const ident = rec ? null : srcSlot ? await slotIdentity(doc, source.track, srcSlot) : null;
        const classId = identifierOf(slot);
        values.push([
          slot.id,
          {
            pluginId: rec?.pluginId ?? ident?.pluginId ?? (classId || c.name),
            name: rec?.name ?? ident?.name ?? (c.name || classId),
            ...(classId ? { classId } : {}),
            kind: 'fx',
          },
        ]);
      }
      await recordPlugins(now, values);
    }
    logFxCopy(call, track.id, source.track.id, reply);
    return { builtIn: [], externalCopied: reply.copied.length, externalMissing: reply.missing };
  });
};

/** An engine without the note audition: said once, never an error in the panel that drew the note. */
let auditionUnsupportedSaid = false;

/**
 * A drawn note sounds: the engine plays it once with the track's own instrument, through its effects, fader and pan.
 * It writes nothing (no undo step, no write context) and touches no transport. The panel does not wait for it, so a
 * refusal is a log line and never an error on the edit itself; only a track that is not the panel's is refused.
 */
const auditionNote: CoreHostingHandler = async (call, args): Promise<void> => {
  const [trackId, pitch, velocity, durationMs] = args;
  const { track } = ownedTrack(call, trackId);
  try {
    const reply = await (await hostingEngine()).coreHostingCall('track.auditionNote', { trackId: track.id, pitch, velocity, durationMs });
    if (reply.ok) return;
    if (reply.errorCode === 'METHOD_NOT_FOUND') {
      if (!auditionUnsupportedSaid) console.warn('[CoreHosting] this audio engine cannot play a drawn note');
      auditionUnsupportedSaid = true;
      return;
    }
    console.warn(`[CoreHosting:${call.pluginId}] auditionNote: ${reply.error ?? reply.errorCode ?? 'refused'}`);
  } catch (error: unknown) {
    console.warn(`[CoreHosting:${call.pluginId}] auditionNote:`, error);
  }
};

// ---------------------------------------------------------------------------------------------------------------
// (5) The panel bus's effects (S-572, S-557; the core's C++ panel-bus wire, sas-engine-core l2-package `facade.rs`
//     `panelBus.create` / `routeTrack`, `ext_plugins.rs` `panelBus.loadFx`, `plugins.rs` `panelBus.setFxEnabled` /
//     `removeFx` / `reorderFx`)
// ---------------------------------------------------------------------------------------------------------------

/** Bus slots the panels never list (the legacy `isHiddenBusPlugin`: the sidechain ducker and the motion filter). */
const HIDDEN_BUS_SLOT_TYPES: ReadonlySet<string> = new Set(['ducker', 'motion']);

/** A bus's longest generatorType (the core's bus field, ≤ 64 bytes). */
const BUS_GENERATOR_MAX = 64;

/** The panel's bus in a scene by ownership (core-host-methods.ts `corePanelBusOf`); ambiguous is refused, never guessed. */
function ownedBusOf(scene: CoreScene, pluginId: string, what: string): CoreBus | null {
  const ids = new Set(scene.tracks.filter((t) => ownerOf(t) === pluginId && t.busId !== null).map((t) => t.busId as string));
  if (ids.size > 1) {
    throw new PluginError('VALIDATION_ERROR', `${what}: the panel's tracks in scene "${scene.id}" route to more than one bus`, { reason: 'PANEL_BUS_AMBIGUOUS', sceneId: scene.id });
  }
  const [only] = [...ids];
  return only !== undefined ? scene.buses.find((b) => b.id === only) ?? null : null;
}

/** The legacy `panelBusAssertScene`: panel bus operations are scoped to the active scene. */
function busScene(call: CoreHostingCall, sceneId: unknown): CoreScene {
  if (!call.activeSceneId) throw new PluginError('NO_ACTIVE_SCENE', 'No active scene selected.', { pluginId: call.pluginId });
  if (sceneId !== call.activeSceneId) {
    throw new PluginError('NO_ACTIVE_SCENE', `Panel bus operations are scoped to the active scene (got ${String(sceneId)}, active ${call.activeSceneId})`);
  }
  const scene = findCoreScene(docOrThrow().project, call.activeSceneId)?.scene;
  if (!scene) throw new PluginError('NO_ACTIVE_SCENE', `The active scene "${call.activeSceneId}" is not in the open project`, { pluginId: call.pluginId, sceneId: call.activeSceneId });
  return scene;
}

function busNow(sceneId: string, busId: string): CoreBus {
  const bus = findCoreScene(docOrThrow().project, sceneId)?.scene.buses.find((b) => b.id === busId);
  if (!bus) throw new PluginError('ENGINE_ERROR', `The panel's bus ${busId} is not in the document`, { reason: 'BUS_NOT_FOUND', busId });
  return bus;
}

/**
 * The legacy `panelBusEngage` on a core project, inside the call's write (one undo step with what follows): the
 * panel's bus in the scene, or a new one (`panelBus.create`, a fresh uuid as its marker, which is its id on the core)
 * when it has none; then every track the panel owns there that is on no bus is routed into it
 * (`panelBus.routeTrack`), as the legacy ensurePanelBus routes owned tracks. A panel with no track in the scene has
 * nothing to sum: refused, as the legacy auto-engage is gated on ownership. Reads never engage (getPanelBusState).
 * `created`: this call made the bus (the caller removes it again when a later step fails, {@link dropCreatedBus}).
 * A route that fails after a create removes the bus before the refusal (mgmt review: an orphan bus no track routes
 * to is invisible to {@link ownedBusOf}, so every later load would make another).
 */
async function engageBus(call: CoreHostingCall, sceneId: string): Promise<{ bus: CoreBus; created: boolean }> {
  const what = 'Panel bus';
  const scene = findCoreScene(docOrThrow().project, sceneId)?.scene;
  if (!scene) throw new PluginError('NO_ACTIVE_SCENE', `The active scene "${sceneId}" is not in the open project`, { pluginId: call.pluginId, sceneId });
  const owned = scene.tracks.filter((t) => ownerOf(t) === call.pluginId);
  let busId = ownedBusOf(scene, call.pluginId, what)?.id ?? null;
  let created = false;
  if (busId === null) {
    if (owned.length === 0) {
      throw new PluginError('ENGINE_ERROR', `${what} could not be realized: the panel has no tracks in this scene yet`, { reason: 'NO_PANEL_TRACKS', sceneId });
    }
    busId = randomUUID();
    const generatorType = (call.generatorType ?? 'midi').slice(0, BUS_GENERATOR_MAX);
    const r = await facade(call, 'panelBus.create', { sceneId, generatorType, panelBusId: busId }, true);
    if (!r.ok) throw coreFailure(`${what} could not be created`, r);
    created = true;
  }
  try {
    for (const t of owned) {
      if (t.busId !== null) continue;
      const r = await facade(call, 'panelBus.routeTrack', { panelBusId: busId, trackId: t.id }, true);
      if (!r.ok) throw coreFailure(`Track "${t.name}" could not be routed into the panel's bus`, r);
    }
    return { bus: busNow(sceneId, busId), created };
  } catch (err: unknown) {
    if (created) await dropCreatedBus(call, busId);
    throw err;
  }
}

/**
 * Remove a bus this call created, after a later step failed (`panelBus.destroy`: its routed tracks back to the scene
 * folder, then the bus, one intent in the call's group). Never throws: a removal that fails is logged, and the
 * caller's own failure is the one reported.
 */
async function dropCreatedBus(call: CoreHostingCall, busId: string): Promise<void> {
  try {
    const r = await facade(call, 'panelBus.destroy', { panelBusId: busId }, true);
    if (!r.ok) console.error(`[CoreHosting:${call.pluginId}] the bus ${busId} this call created could not be removed after a failure: ${r.error}`);
  } catch (err: unknown) {
    console.error(`[CoreHosting:${call.pluginId}] the bus ${busId} this call created could not be removed after a failure: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * The bus's effects as the legacy `panelBusRefreshBlobFx` lists them: every slot but the hidden ducker and motion
 * filter, by its RAW chain index (the index the remove/bypass/move/editor calls take). An External is named by what
 * this session loaded into it, else the scan's entry for its class id (G1), else a track's record of the same class,
 * else the core's `plugin.list` row of the bus (read once), else its identifier; a built-in by its display name.
 */
export async function corePanelBusFx(bus: CoreBus): Promise<PanelBusFxEntry[]> {
  const { coreEditorSlotName } = await import('./core-plugin-editors');
  let rows: Promise<unknown[]> | null = null;
  const readRows = async (): Promise<unknown[]> => {
    try {
      const r = await facadeRead('plugin.list', { trackId: bus.id });
      return r.ok && Array.isArray(r.data) ? (r.data as unknown[]) : [];
    } catch {
      return [];
    }
  };
  const listed = async (slotId: string, classId: string): Promise<{ pluginId: string; name: string } | null> => {
    rows = rows ?? readRows();
    const row = (await rows).find((x) => isRecord(x) && x.pluginId === slotId);
    if (!isRecord(row) || typeof row.identifier !== 'string' || typeof row.name !== 'string' || row.identifier === '' || row.name === '') return null;
    // A core before S-565 lists the class id as the identifier, which names nothing (listedIdentity's rule).
    if (row.identifier.toLowerCase() === classId.toLowerCase()) return null;
    return { pluginId: row.identifier, name: row.name };
  };
  const out: PanelBusFxEntry[] = [];
  for (let i = 0; i < bus.chain.length; i++) {
    const slot = bus.chain[i] as CoreSlot;
    if (HIDDEN_BUS_SLOT_TYPES.has(slot.type)) continue;
    if (slot.type !== 'external') {
      const name = await coreEditorSlotName(slot);
      out.push({ index: i, pluginId: name, name, enabled: slot.enabled });
      continue;
    }
    const classId = identifierOf(slot);
    const id = busFxLoaded.get(slot.id) ?? (await busSlotIdentity(slot, classId)) ?? (await listed(slot.id, classId));
    out.push({ index: i, pluginId: id?.pluginId ?? classId, name: id?.name ?? (await coreEditorSlotName(slot)), enabled: slot.enabled });
  }
  return out;
}

/** A bus External's identity from the scan's class ids (G1), else from a track's record of the same class. */
async function busSlotIdentity(slot: CoreSlot, classId: string): Promise<{ pluginId: string; name: string } | null> {
  if (classId === '') return null;
  const scan = await scanByClassId(classId);
  if (scan) return { pluginId: scan.descriptor.pluginId, name: scan.descriptor.name };
  const doc = activeCoreDocument()?.doc;
  const other = doc ? recordsByClassId(doc).get(classId.toLowerCase()) : undefined;
  return other ? { pluginId: other.pluginId, name: other.name } : null;
}

/** The panel's bus and one of its listed effects, or the legacy engine's refusal words. */
function busFxAt(call: CoreHostingCall, sceneId: unknown, fxIndex: unknown, what: string): { scene: CoreScene; bus: CoreBus; index: number } {
  const scene = busScene(call, sceneId);
  const bus = ownedBusOf(scene, call.pluginId, what);
  const i = typeof fxIndex === 'number' && Number.isInteger(fxIndex) ? fxIndex : -1;
  if (!bus) throw new PluginError('ENGINE_ERROR', `${what}: the panel has no bus in this scene (no effect was ever loaded on it)`, { reason: 'NO_BUS', sceneId: scene.id });
  const slot = i >= 0 ? bus.chain[i] : undefined;
  // The listed effects' indices (corePanelBusFx), checked from the document alone: no read is sent for a refusal.
  if (!slot || HIDDEN_BUS_SLOT_TYPES.has(slot.type)) {
    throw new PluginError('ENGINE_ERROR', `${what}: no effect at chain index ${i} on the panel's bus`, { reason: 'NO_FX', index: i });
  }
  return { scene, bus, index: i };
}

/** The legacy `loadPanelBusFx`: the bus engaged (created and fed on first use), the effect at its chain's end. */
const loadPanelBusFx: CoreHostingHandler = async (call, args): Promise<PanelBusFxEntry> => {
  const [sceneId, pluginId] = args;
  const scene = busScene(call, sceneId);
  if (typeof pluginId !== 'string' || pluginId.length === 0) throw new PluginError('VALIDATION_ERROR', 'pluginId is required');
  const fx = await scanFx(pluginId);
  // The core refuses an instrument on a bus too (ext_plugins.rs); said here in the panel's words, before any write.
  if (!fx && (DEFAULT_SIMULACRUM_IDS.has(pluginId) || DEFAULT_SURGE_IDS.has(pluginId) || (await scanInstrument(pluginId)) !== null)) {
    throw new PluginError('VALIDATION_ERROR', `"${pluginId}" is an instrument, not an effect: a panel bus carries effects only`, { sceneId: scene.id, pluginId });
  }
  return hostingWrite(call, 'loadPanelBusFx', args, async () => {
    const { bus, created } = await engageBus(call, scene.id);
    const r = await facade(call, 'panelBus.loadFx', { panelBusId: bus.id, pluginId }, true);
    // A load that failed (or may not have landed) leaves no bus behind that this call made: an empty bus no effect
    // was ever loaded on is removed again, as on any failure after the create.
    if (!r.ok) {
      if (created && !maybeApplied(r)) await dropCreatedBus(call, bus.id);
      throw loadFailed(pluginId, r);
    }
    const index = isRecord(r.data) && typeof r.data.index === 'number' && Number.isInteger(r.data.index) ? r.data.index : null;
    if (index === null) throw new PluginError('ENGINE_ERROR', `panelBus.loadFx answered ${JSON.stringify(r.data)}`, { reason: 'REPLY_SHAPE' });
    const slot = busNow(scene.id, bus.id).chain[index];
    const name = fx?.name ?? pluginId;
    if (slot) busFxLoaded.set(slot.id, { pluginId, name });
    return { index, pluginId, name, enabled: slot?.enabled ?? true };
  });
};

const removePanelBusFx: CoreHostingHandler = async (call, args) => {
  const [sceneId, fxIndex] = args;
  const { bus, index } = busFxAt(call, sceneId, fxIndex, 'Failed to remove bus FX');
  await hostingWrite(call, 'removePanelBusFx', args, async () => {
    const r = await facade(call, 'panelBus.removeFx', { panelBusId: bus.id, pluginIndex: index }, true);
    if (!r.ok) throw coreFailure('Failed to remove bus FX', r);
  });
};

const setPanelBusFxEnabled: CoreHostingHandler = async (call, args) => {
  const [sceneId, fxIndex, enabled] = args;
  const { bus, index } = busFxAt(call, sceneId, fxIndex, 'Failed to toggle bus FX');
  if (typeof enabled !== 'boolean') throw new PluginError('VALIDATION_ERROR', 'enabled must be true or false', { reason: 'NOT_A_BOOLEAN' });
  await hostingWrite(call, 'setPanelBusFxEnabled', args, async () => {
    const r = await facade(call, 'panelBus.setFxEnabled', { panelBusId: bus.id, pluginIndex: index, enabled }, true);
    if (!r.ok) throw coreFailure('Failed to toggle bus FX', r);
  });
};

/** The legacy `movePanelBusFx` (splice: the effect lands AT `toFxIndex`, a chain index of the bus's slots). */
const movePanelBusFx: CoreHostingHandler = async (call, args) => {
  const [sceneId, from, to] = args;
  const { bus, index } = busFxAt(call, sceneId, from, 'Failed to move bus FX');
  const j = typeof to === 'number' && Number.isInteger(to) ? to : -1;
  if (j < 0 || j >= bus.chain.length) throw new PluginError('ENGINE_ERROR', `Failed to move bus FX: chain index ${j} is not on the panel's bus`, { reason: 'NO_FX', index: j });
  if (index === j) return;
  await hostingWrite(call, 'movePanelBusFx', args, async () => {
    const r = await facade(call, 'panelBus.reorderFx', { panelBusId: bus.id, fromIndex: index, toIndex: j }, true);
    if (!r.ok) throw coreFailure('Failed to move bus FX', r);
  });
};

// ---------------------------------------------------------------------------------------------------------------
// (6) The panel bus's strip (S-573, D-475): the fader, M, S, disengage, Duck (sidechain) and Motion, on the core's
//     panelBus.* wire (sas-engine-core l2-package `facade.rs` `panelBus.setVolume` / `setMute` / `setSolo` /
//     `destroy`, `builtins.rs` `panelBus.setSidechain` / `setMotion` and the reads `getSidechain` / `getMotion`)
// ---------------------------------------------------------------------------------------------------------------

const DUCK_PRESETS: ReadonlySet<string> = new Set(['subtle', 'classic', 'hard']);
const DUCK_SOURCES: ReadonlySet<string> = new Set(['kicks', 'four-floor', 'eighths']);
const DUCK_LENGTHS: ReadonlySet<string> = new Set(['preset', '1/8', '1/4', '1/2', 'bar']);
/** plugin-host-mixins/bus.ts `DUCK_LENGTH_QN`: the fixed divisions in quarter notes ('preset' = 0, the curve's own). */
const DUCK_LENGTH_QN: Readonly<Record<string, number>> = { '1/8': 0.5, '1/4': 1, '1/2': 2 };
/** GM kick pitches (kick-onset-service.ts): a whole-kit ('drums') lane triggers on these only, when it has any. */
const GM_KICK_PITCHES: ReadonlySet<number> = new Set([35, 36]);

/**
 * The Duck's source and length as this session set them, by bus id. The core's Ducker slot keeps the onsets and the
 * duck length it was sent, not the knobs (`source`, `length`) that made them, and a bus has no meta to keep them in:
 * a reopened project reads `source` as 'kicks' and decodes `length` from the stored duck length (core ask: a bus meta
 * map, or the two knobs on the Ducker).
 */
const busDuckKnobs = new Map<string, { source: string; length: string }>();

/**
 * S-677: the Duck knobs the document keeps for a bus (scene meta `app.busDuck`, by bus id): written by every
 * setPanelBusSidechain and by the copy converter (with `literalOnsets: true`: v1's onsets as they are), so a reopened
 * project reads the knobs that made the onsets. Null when the scene holds none for the bus.
 */
export function coreBusDuckKnobs(scene: CoreScene, busId: string): { source?: string; length?: string; literalOnsets: boolean } | null {
  const m = scene.meta[META_REGISTRY.scene.busDuck];
  const e = isRecord(m) ? m[busId] : undefined;
  if (!isRecord(e)) return null;
  return {
    ...(typeof e.source === 'string' && DUCK_SOURCES.has(e.source) ? { source: e.source } : {}),
    ...(typeof e.length === 'string' && DUCK_LENGTHS.has(e.length) ? { length: e.length } : {}),
    literalOnsets: e.literalOnsets === true,
  };
}

function qnPerBar(scene: CoreScene): number {
  return (scene.meter.num * 4) / scene.meter.den;
}

function loopQn(scene: CoreScene): number {
  return scene.lengthBars * qnPerBar(scene);
}

/** A scene of the open project (a read of any scene; never engages anything). */
function readScene(sceneId: unknown, what: string): CoreScene {
  const id = typeof sceneId === 'string' ? sceneId : '';
  const scene = id ? findCoreScene(docOrThrow().project, id)?.scene : undefined;
  if (!scene) throw new PluginError('VALIDATION_ERROR', `${what}: scene "${id}" is not in the open project`, { reason: 'SCENE_NOT_IN_PROJECT', sceneId: id });
  return scene;
}

/**
 * One strip write, as the legacy `panelBusEngage` + the engine call: the bus engaged (created and fed on first use),
 * then `send` on it, all in the call's write (one undo step). A bus this call created is removed again when the send
 * failed (or answered `{success: false}`), unless the failure may have applied.
 */
async function busStripWrite(
  call: CoreHostingCall,
  method: string,
  args: readonly unknown[],
  sceneId: unknown,
  what: string,
  send: (bus: CoreBus, scene: CoreScene) => Promise<CoreWriteResult<unknown>>
): Promise<void> {
  const scene = busScene(call, sceneId);
  await hostingWrite(call, method, args, async () => {
    const { bus, created } = await engageBus(call, scene.id);
    const r = await send(bus, scene);
    const refused = r.ok && isRecord(r.data) && r.data.success === false;
    if (!r.ok || refused) {
      if (created && (refused || (!r.ok && !maybeApplied(r)))) await dropCreatedBus(call, bus.id);
      throw r.ok ? new PluginError('ENGINE_ERROR', `${what}: the new engine refused it`, { busId: bus.id }) : coreFailure(what, r);
    }
  });
}

const setPanelBusVolume: CoreHostingHandler = async (call, args) => {
  const [sceneId, volumeDb] = args;
  if (typeof volumeDb !== 'number' || !Number.isFinite(volumeDb)) throw new PluginError('VALIDATION_ERROR', 'volumeDb must be a number', { reason: 'NOT_A_NUMBER' });
  await busStripWrite(call, 'setPanelBusVolume', args, sceneId, 'Failed to set bus volume', (bus) => facade(call, 'panelBus.setVolume', { panelBusId: bus.id, volumeDb }, true));
};

const setPanelBusMute: CoreHostingHandler = async (call, args) => {
  const [sceneId, muted] = args;
  if (typeof muted !== 'boolean') throw new PluginError('VALIDATION_ERROR', 'muted must be true or false', { reason: 'NOT_A_BOOLEAN' });
  await busStripWrite(call, 'setPanelBusMute', args, sceneId, 'Failed to set bus mute', (bus) => facade(call, 'panelBus.setMute', { panelBusId: bus.id, muted }, true));
};

const setPanelBusSolo: CoreHostingHandler = async (call, args) => {
  const [sceneId, soloed] = args;
  if (typeof soloed !== 'boolean') throw new PluginError('VALIDATION_ERROR', 'soloed must be true or false', { reason: 'NOT_A_BOOLEAN' });
  await busStripWrite(call, 'setPanelBusSolo', args, sceneId, 'Failed to set bus solo', (bus) => facade(call, 'panelBus.setSolo', { panelBusId: bus.id, solo: soloed }, true));
};

/**
 * The legacy `disengagePanelBus`: the bus's tracks back to the scene folder and the bus (with its effects, Duck and
 * Motion) removed, in ONE core batch (`panelBus.destroy`), so one undo brings it all back. No bus: nothing to do (the
 * legacy path tolerates a missing bus). The legacy durable opt-out is not needed: nothing engages a bus on a read here.
 */
const disengagePanelBus: CoreHostingHandler = async (call, args) => {
  const [sceneId] = args;
  const scene = busScene(call, sceneId);
  const bus = ownedBusOf(scene, call.pluginId, 'Failed to disengage the bus');
  if (!bus) return;
  await hostingWrite(call, 'disengagePanelBus', args, async () => {
    const r = await facade(call, 'panelBus.destroy', { panelBusId: bus.id }, true);
    if (!r.ok) throw coreFailure('Failed to disengage the bus', r);
    if (isRecord(r.data) && r.data.success === false) throw new PluginError('ENGINE_ERROR', 'Failed to disengage the bus: the new engine refused it', { busId: bus.id });
  });
  busDuckKnobs.delete(bus.id);
  for (const s of bus.chain) busFxLoaded.delete(s.id);
};

/** The scene's kick triggers for the Duck (kick-onset-service.ts `deriveKickOnsets`, on the document's tracks). */
const coreKickOnsets = (scene: CoreScene, excludePluginId: string) => kickOnsetsOfTracks(scene.tracks.filter((t) => ownerOf(t) !== excludePluginId));

/** The kicks in the notes of `tracks`; of a whole kit only its kick drum. `read` is false when the notes could not be read. */
export async function kickOnsetsOfTracks(tracks: readonly CoreTrack[]): Promise<{ onsetsQn: number[]; onsetVels: number[]; kickTrackCount: number; read: boolean }> {
  const { isKickRole, normalizePluginRole } = await import('../../music-engine/constants/instrument-classification');
  const triggers = tracks.filter((t) => isKickRole(normalizePluginRole(coreTrackRole(t))));
  const store = peekCoreDocumentStore();
  const clips = triggers.length > 0 && store ? await store.getClips(triggers.map((t) => t.clipId)) : null;
  const byId = new Map((clips?.ok ? clips.data : []).map((c) => [c.id, c.notes]));
  const raw: Array<{ qn: number; vel: number }> = [];
  let kickTrackCount = 0;
  for (const t of triggers) {
    const notes = byId.get(t.clipId) ?? [];
    let use = notes.filter((n) => n.start >= 0);
    if (normalizePluginRole(coreTrackRole(t)) === 'drums') {
      const kicks = use.filter((n) => GM_KICK_PITCHES.has(n.pitch));
      if (kicks.length > 0) use = kicks;
    }
    if (use.length === 0) continue;
    kickTrackCount++;
    for (const n of use) raw.push({ qn: n.start / TICKS_PER_QUARTER, vel: n.vel > 0 ? Math.min(n.vel, 127) : 127 });
  }
  raw.sort((a, b) => a.qn - b.qn);
  const merged: Array<{ qn: number; vel: number }> = [];
  for (const o of raw) {
    const last = merged[merged.length - 1];
    if (last && o.qn - last.qn <= 1e-3) last.vel = Math.max(last.vel, o.vel);
    else merged.push({ ...o });
  }
  const peak = merged.reduce((m, o) => Math.max(m, o.vel), 0);
  return { onsetsQn: merged.map((o) => o.qn), onsetVels: merged.map((o) => (peak > 0 ? o.vel / peak : 1)), kickTrackCount, read: triggers.length === 0 || clips?.ok === true };
}

/** The legacy ghost grid (`deriveGhostOnsets`): one trigger every `stepQn` across the loop. */
function ghostOnsets(loop: number, stepQn: number): number[] {
  const out: number[] = [];
  for (let qn = 0; qn < loop - 1e-9; qn += stepQn) out.push(qn);
  return out;
}

/**
 * What the Duck's source and length make of the scene as it is: the triggers, the dip's length and the loop, in the
 * core's fields. Null when the kicks' notes could not be read.
 */
export async function coreBusDuckTimes(scene: CoreScene, pluginId: string, source: string, length: string): Promise<{ onsetsQn: number[]; onsetVels: number[]; duckLengthQn: number; loopLengthQn: number } | null> {
  const loop = loopQn(scene);
  const kicks = source === 'kicks' ? await coreKickOnsets(scene, pluginId) : null;
  if (kicks && !kicks.read) return null;
  return {
    onsetsQn: kicks ? kicks.onsetsQn : ghostOnsets(loop, source === 'eighths' ? 0.5 : 1),
    onsetVels: kicks ? kicks.onsetVels : [],
    duckLengthQn: length === 'bar' ? qnPerBar(scene) : (DUCK_LENGTH_QN[length] ?? 0),
    loopLengthQn: loop,
  };
}

/** The stored duck length back to the strip's division ('bar' when it is the scene's bar and no fixed division). */
function duckLengthOf(qn: number, scene: CoreScene): string {
  if (!(qn > 0)) return 'preset';
  const fixed = Object.entries(DUCK_LENGTH_QN).find(([, v]) => Math.abs(v - qn) < 1e-4);
  if (fixed) return fixed[0];
  return Math.abs(qnPerBar(scene) - qn) < 1e-4 ? 'bar' : 'preset';
}

/** The legacy `getPanelBusSidechain` (a cheap read: the bus's Ducker from the core, a kick census; never engages). */
const getPanelBusSidechain: CoreHostingHandler = async (call, [sceneId]): Promise<PanelBusSidechainState> => {
  const scene = readScene(sceneId, 'getPanelBusSidechain');
  const census = await coreKickOnsets(scene, call.pluginId);
  const base: PanelBusSidechainState = { engaged: false, amount: 0, presetId: 'classic', source: 'kicks', length: 'preset', kickTrackCount: census.kickTrackCount, kickOnsetCount: census.onsetsQn.length };
  const bus = ownedBusOf(scene, call.pluginId, 'getPanelBusSidechain');
  if (!bus || !bus.chain.some((s) => s.type === 'ducker')) return base;
  const r = await facadeRead('panelBus.getSidechain', { panelBusId: bus.id });
  if (!r.ok || !isRecord(r.data) || r.data.present !== true) return base;
  const d = r.data;
  // The document first: an Undo changes it, and never this session's memory, which only fills in for a write that failed.
  const knobs = coreBusDuckKnobs(scene, bus.id) ?? busDuckKnobs.get(bus.id);
  const presetId = typeof d.presetId === 'string' && DUCK_PRESETS.has(d.presetId) ? (d.presetId as PanelBusSidechainState['presetId']) : 'classic';
  return {
    ...base,
    engaged: true,
    amount: typeof d.amount === 'number' ? d.amount : 0,
    presetId,
    source: (knobs?.source ?? 'kicks') as PanelBusSidechainState['source'],
    length: (knobs?.length ?? duckLengthOf(typeof d.duckLengthQn === 'number' ? d.duckLengthQn : 0, scene)) as NonNullable<PanelBusSidechainState['length']>,
  };
};

/**
 * The legacy `setPanelBusSidechain`: the bus engaged, the Ducker found or created with every field
 * (`panelBus.setSidechain`: the onsets derived NOW from the scene's kicks, or the ghost grid; the duck length from the
 * strip's division), one undo step. Later kick edits are followed by core-bus-duck-refresh.ts.
 */
const setPanelBusSidechain: CoreHostingHandler = async (call, args) => {
  const [sceneId, amount, presetId, sourceArg, lengthArg] = args;
  const source = sourceArg === undefined ? 'kicks' : sourceArg;
  const length = lengthArg === undefined ? 'preset' : lengthArg;
  if (typeof presetId !== 'string' || !DUCK_PRESETS.has(presetId)) throw new PluginError('VALIDATION_ERROR', `Unknown sidechain preset '${String(presetId)}' (subtle | classic | hard)`);
  if (typeof source !== 'string' || !DUCK_SOURCES.has(source)) throw new PluginError('VALIDATION_ERROR', `Unknown sidechain source '${String(source)}' (kicks | four-floor | eighths)`);
  if (typeof length !== 'string' || !DUCK_LENGTHS.has(length)) throw new PluginError('VALIDATION_ERROR', `Unknown duck length '${String(length)}' (preset | 1/8 | 1/4 | 1/2 | bar)`);
  if (typeof amount !== 'number' || !Number.isFinite(amount)) throw new PluginError('VALIDATION_ERROR', 'amount must be a number 0..1', { reason: 'NOT_A_NUMBER' });
  const clamped = Math.max(0, Math.min(1, amount));
  let busId: string | null = null;
  await busStripWrite(call, 'setPanelBusSidechain', args, sceneId, 'Failed to set the bus sidechain', async (bus, scene) => {
    busId = bus.id;
    const times = await coreBusDuckTimes(scene, call.pluginId, source, length);
    if (!times) throw new PluginError('ENGINE_ERROR', 'Failed to set the bus sidechain: the kick notes could not be read', { busId: bus.id });
    const r = await facade(call, 'panelBus.setSidechain', { panelBusId: bus.id, amount: clamped, presetId, ...times }, true);
    if (!r.ok || (isRecord(r.data) && r.data.success === false)) return r;
    // S-677: the knobs ride the document (same write, one undo step); a Duck set here is re-derived, never literal
    const prev = scene.meta[META_REGISTRY.scene.busDuck];
    const map: Record<string, unknown> = isRecord(prev) ? { ...prev } : {};
    const next = { source, length };
    // the same knobs already kept: nothing to write (the core would answer it unchanged)
    if (JSON.stringify(map[bus.id]) === JSON.stringify(next)) return r;
    map[bus.id] = next;
    const p = metaPatchIntent({ kind: 'scene', id: scene.id }, { [META_REGISTRY.scene.busDuck]: map });
    if (!p.ok) {
      console.warn(`[CoreHosting:${call.pluginId}] setPanelBusSidechain: the Duck knobs were not kept (${p.error})`);
      return r;
    }
    const m = await submitCoreIntents([p.intent]);
    if (!m.ok && m.errorCode !== 'UNCHANGED') console.warn(`[CoreHosting:${call.pluginId}] setPanelBusSidechain: the Duck knobs were not kept (${m.error})`);
    return r;
  });
  if (busId !== null) busDuckKnobs.set(busId, { source, length });
};

/** The core's Motion read (C++'s `motionConfigToJson` shape) as the SDK's state, or null when the bus has none. */
function motionStateOf(d: Record<string, unknown>): PanelBusMotionState {
  const num = (k: string, dflt: number): number => (typeof d[k] === 'number' && Number.isFinite(d[k]) ? (d[k] as number) : dflt);
  const one = <T extends string>(k: string, allowed: readonly T[], dflt: T): T => (typeof d[k] === 'string' && (allowed as readonly string[]).includes(d[k] as string) ? (d[k] as T) : dflt);
  return {
    engaged: true,
    amount: num('amount', 0),
    target: one('target', ['filter', 'amp', 'pan'] as const, 'filter'),
    mode: one('mode', ['lfo', 'sweep'] as const, 'lfo'),
    filter: one('filter', ['lp', 'hp', 'bp'] as const, 'lp'),
    shape: one('shape', ['sine', 'triangle', 'saw', 'square', 'random'] as const, 'sine'),
    rateQn: num('rateQn', 0.5),
    patternQn: Array.isArray(d.patternQn) ? d.patternQn.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)) : [],
    phase01: num('phase01', 0),
    baseHz: num('baseHz', 16000),
    depthOct: num('depthOct', 4),
    resonance01: num('resonance01', 0.35),
    sweepFromHz: num('sweepFromHz', 200),
    sweepToHz: num('sweepToHz', 16000),
    sweepCurve: one('sweepCurve', ['lin', 'exp'] as const, 'lin'),
  };
}

async function readBusMotion(scene: CoreScene, pluginId: string): Promise<PanelBusMotionState | null> {
  const bus = ownedBusOf(scene, pluginId, 'getPanelBusMotion');
  if (!bus || !bus.chain.some((s) => s.type === 'motion')) return null;
  const r = await facadeRead('panelBus.getMotion', { panelBusId: bus.id });
  return r.ok && isRecord(r.data) && r.data.present === true ? motionStateOf(r.data) : null;
}

/** The legacy `getPanelBusMotion` (a cheap read of the bus's Motion; never engages). */
const getPanelBusMotion: CoreHostingHandler = async (call, [sceneId]): Promise<PanelBusMotionState> => {
  const scene = readScene(sceneId, 'getPanelBusMotion');
  const now = await readBusMotion(scene, call.pluginId);
  if (now) return now;
  const { panelBusMotionStateFromBlob } = await import('./plugin-host-mixins/bus');
  return panelBusMotionStateFromBlob(undefined);
};

/**
 * The legacy `setPanelBusMotion` (merge semantics: the update over the bus's Motion as the core holds it, validated
 * and clamped by the legacy `mergeMotionBlob`), the bus engaged, the full config sent with the scene's bar and loop
 * (`panelBus.setMotion`), one undo step.
 */
const setPanelBusMotion: CoreHostingHandler = async (call, args) => {
  const [sceneId, update] = args;
  if (!isRecord(update)) throw new PluginError('VALIDATION_ERROR', 'update must be an object of motion fields');
  const scene = busScene(call, sceneId);
  const { mergeMotionBlob, MOTION_DEFAULTS } = await import('./plugin-host-mixins/bus');
  const current = await readBusMotion(scene, call.pluginId);
  const next = mergeMotionBlob(current ?? undefined, update as PanelBusMotionUpdate);
  await busStripWrite(call, 'setPanelBusMotion', args, sceneId, 'Failed to set the bus motion', (bus, s) =>
    facade(
      call,
      'panelBus.setMotion',
      {
        panelBusId: bus.id,
        amount: next.amount,
        target: next.target ?? MOTION_DEFAULTS.target,
        mode: next.mode,
        filter: next.filter,
        shape: next.shape,
        rateQn: next.rateQn,
        patternQn: next.patternQn ?? [],
        phase01: next.phase01 ?? MOTION_DEFAULTS.phase01,
        baseHz: next.baseHz ?? MOTION_DEFAULTS.baseHz,
        depthOct: next.depthOct ?? MOTION_DEFAULTS.depthOct,
        resonance01: next.resonance01 ?? MOTION_DEFAULTS.resonance01,
        sweepFromHz: next.sweepFromHz ?? MOTION_DEFAULTS.sweepFromHz,
        sweepToHz: next.sweepToHz ?? MOTION_DEFAULTS.sweepToHz,
        sweepCurve: next.sweepCurve ?? MOTION_DEFAULTS.sweepCurve,
        barQn: qnPerBar(s),
        loopLengthQn: loopQn(s),
      },
      true
    )
  );
};

// ---------------------------------------------------------------------------------------------------------------
// S-578 (doc 12 R14): a sound edit of a frozen track lifts the freeze AFTER it wrote
// ---------------------------------------------------------------------------------------------------------------

/**
 * A sound edit's handler, for a frozen track: its checks and its write run first (the handler as it is); only when it
 * changed the document is the freeze lifted (one `track.unfreezeSwap`), in the same write context, so the edit and
 * the unfreeze are one undo step. A refused edit, or one that changed nothing (the same instrument, a restore the
 * document already holds), leaves the track frozen; a lift that fails after the edit landed is logged as a warning
 * and the edit's result stands. A track that is not frozen runs the handler unchanged.
 * `keep`: slots the edit itself turned off, which the unfreeze must leave off.
 */
export interface LiftingFreezeOptions {
  /** Slots the edit itself turned off, which the unfreeze must leave off. */
  keep?: (args: readonly unknown[], track: CoreTrack) => string[];
  /**
   * Lift BEFORE the write (still one write context, one undo step): for an edit of the track's audio itself
   * (writeAudioClip), which the unfreeze swap would otherwise take out with the stem (it removes every audio clip).
   * A write refused after the lift leaves the track live (never stem + live chain).
   */
  liftFirst?: boolean;
}

export function liftingFreeze(method: string, editLabel: string, handler: CoreHostingHandler, opts: LiftingFreezeOptions = {}): CoreHostingHandler {
  const keep = opts.keep;
  return async (call, args) => {
    const trackId = typeof args[0] === 'string' ? args[0] : '';
    const doc = activeCoreDocument()?.doc;
    const before = trackId && doc ? findCoreTrack(doc.project, trackId)?.track : undefined;
    if (!before || !isCoreTrackFrozen(before)) return handler(call, args);
    // S-677 / D-527: a converted freeze that cannot be fully restored is never lifted by an edit (refused before it)
    const refusal = unrestorableEditRefusal(before, editLabel);
    if (refusal) throw new PluginError('VALIDATION_ERROR', refusal.message, { reason: 'FREEZE_UNRESTORABLE', trackId, plugins: refusal.plugins, remediation: refusal.remediation });
    return hostingWrite(call, method, args, async () => {
      if (opts.liftFirst) {
        // the audio edit replaces the track's clips: the stem must leave with the freeze first
        await liftCoreFreezeAfterEdit(trackId, editLabel);
        return handler(call, args);
      }
      const ctx = currentCoreWrite();
      const prior = ctx?.wrote === true;
      if (ctx) ctx.wrote = false;
      try {
        const r = await handler(call, args);
        if (ctx?.wrote === true) {
          // The edit landed: a failed lift is a warning (the panel keeps what it shows), never a failed edit.
          try {
            await liftCoreFreezeAfterEdit(trackId, editLabel, keep ? keep(args, before) : []);
          } catch (err: unknown) {
            console.warn(`[CoreHosting:${call.pluginId}] ${method}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        return r;
      } finally {
        if (ctx && prior) ctx.wrote = true;
      }
    });
  };
}

/** `setTrackExternalFxEnabled(track, fxIndex, false)`: that slot stays off through the unfreeze. */
function keepTurnedOff(args: readonly unknown[], track: CoreTrack): string[] {
  const [, fxIndex, enabled] = args;
  const slot = typeof fxIndex === 'number' && enabled === false ? track.chain[fxIndex] : undefined;
  return slot ? [slot.id] : [];
}

// ---------------------------------------------------------------------------------------------------------------
// duplicateTrack (the panels' Copy button)
// ---------------------------------------------------------------------------------------------------------------

/**
 * v1's name rule (plugin-host-impl.ts `resolveUniqueCopyName`): `<name>-copy`, then `-copy-2`, `-copy-3`, ... when a
 * track of the same role in the scene already has it (v1's (project, scene, role) UNIQUE index; no role: no check).
 */
function v1CopyName(scene: CoreScene, sourceName: string, role: string | null): string {
  const desired = `${sourceName}-copy`;
  if (role === null) return desired;
  const taken = new Set(scene.tracks.filter((t) => t.role === role).map((t) => t.name));
  if (!taken.has(desired)) return desired;
  for (let n = 2; n < 1000; n++) if (!taken.has(`${desired}-${n}`)) return `${desired}-${n}`;
  return `${desired}-${Date.now()}`;
}

/** What a scene data key on a track entity is: `<pluginId>/<name>` (D27), the plugin and name split at the last `/`. */
function splitDataKey(k: string): { pluginId: string; name: string } | null {
  const at = k.lastIndexOf('/');
  return at > 0 ? { pluginId: k.slice(0, at), name: k.slice(at + 1) } : null;
}

/**
 * The legacy `duplicateTrack(trackId)` (SDK: "copy MIDI + role to a new track with a different preset"; the panels'
 * Copy button, useGeneratorPanelCore `handleCopy`) on a core project, as ONE undo step (the call's plan group):
 *   1. the core's own copy, `track.copyToScene {sourceTrackId, destSceneId: its scene, newSasTrackId}`: the track's
 *      whole value with fresh ids (clip and notes, chain with every slot's state, level, pan, mute, the volume lane,
 *      meta with its soft references remapped: `app.owner`, the role, `app.plugins`), no audio clips (ADR 0006 M8: as
 *      v1, which copied MIDI only), and (D27 *Façade copies*) the track's entity data of EVERY panel: v1's
 *      `track:<src>:*` plugin_data rows of every plugin, re-keyed, with a value naming a copied uuid remapped (D23);
 *   2. one batch: `track.move` to just after the source, onto the source's bus (v1 `reserveTrackIndexAfter` and
 *      createTrack's panel bus), rename and restore ordinary audio clip placements. If it fails, the copy is taken out
 *      again (`track.remove`, same group; an uncertain outcome is resynced first) and the call fails;
 *   3. a check of (1): a source data entry the copy lacks is carried through that panel's own namespace
 *      (`track:<new>:<name>`); a hashed (non-identifier) name cannot be re-keyed and is a warning;
 *   4. the owner's row order (`panelTrackOrder`), when it lists the source: the copy right after it;
 *   5. as v1 (D-403): the default Surge XT gets a DIFFERENT preset (the panel's shufflePreset, the source's excluded);
 *      any other instrument and a sampler keep the copied sound. A shuffle that fails keeps the copied sound.
 * Declared, not copied (as v1): the Animate panel's specs are ONE scene blob (`animate`) naming its targets, not a
 * per-track key, so a copy is not added to an animation's targets. Every non-fatal skip is in `warnings` and logged.
 * Returns v1's handle (`createTrack`'s shape) plus `warnings`. The panel's track limit applies, as v1's createTrack did.
 */
const duplicateTrack: CoreHostingHandler = async (call, args): Promise<PluginTrackHandle & { warnings: string[] }> => {
  const [trackId] = args;
  const { doc, track, scene } = ownedTrack(call, trackId);
  await call.assertSceneMeter?.(scene.id);
  const max = call.maxTracks ?? DEFAULT_MAX_TRACKS;
  if (scene.tracks.filter((t) => ownerOf(t) === call.pluginId).length >= max) {
    throw new PluginError('TRACK_LIMIT_EXCEEDED', `Plugin "${call.pluginId}" has reached the maximum of ${max} tracks`, { pluginId: call.pluginId, maxTracks: max });
  }
  const wasSimulacrum = await instrumentIsSimulacrum(doc, track);
  const custom = await coreCustomInstrument(doc, track);
  const sceneScope: CorePanelDataScope = { kind: 'scene', sceneId: scene.id };
  const warnings: string[] = [];
  const warn = (w: string): void => {
    warnings.push(w);
    console.warn(`[CoreHosting:${call.pluginId}] duplicateTrack ${track.id}: ${w}`);
  };
  return hostingWrite(call, 'duplicateTrack', args, async () => {
    const asked = randomUUID();
    const r = await facade(call, 'track.copyToScene', { sourceTrackId: track.id, destSceneId: scene.id, newSasTrackId: asked }, true);
    if (!r.ok) throw coreFailure('Failed to duplicate track', r);
    const newId = isRecord(r.data) && typeof r.data.trackId === 'string' ? r.data.trackId : asked;
    const now = findCoreScene(docOrThrow().project, scene.id)?.scene ?? scene;
    const others = now.tracks.filter((t) => t.id !== newId);
    const at = others.findIndex((t) => t.id === track.id);
    const name = v1CopyName(now, track.name, track.role);
    const m = await submitCoreIntents([
      { command: 'track.move', params: { trackId: newId, sceneId: scene.id, index: at < 0 ? others.length : at + 1, busId: track.busId } },
      { command: 'track.rename', params: { trackId: newId, name } },
      ...copyAudioIntents(track, newId),
    ]);
    if (!m.ok) {
      // red team AMEND 1: no stray copy. An uncertain outcome is read back first, then the copy is taken out.
      if (maybeApplied(m)) await resyncStore();
      if (findCoreTrack(docOrThrow().project, newId)) {
        const undoCopy = await submitCoreIntents([{ command: 'track.remove', params: { trackId: newId } }]);
        if (!undoCopy.ok) {
          if (maybeApplied(undoCopy)) await resyncStore();
          console.warn(`[CoreHosting:${call.pluginId}] duplicateTrack: the copy ${newId} could not be taken out again: ${undoCopy.error ?? undoCopy.errorCode ?? 'unknown'}`);
        } else if (!undoCopy.data.caughtUp) await resyncStore();
      }
      throw coreFailure('Failed to place the duplicated track (the copy was taken out again)', m);
    }
    if (!m.data.caughtUp) await resyncStore();

    // (3) every panel's track data came with the copy (D27); carry what did not, in that panel's own namespace
    const copied = findCoreTrack(docOrThrow().project, newId)?.track;
    const port = corePanelDataPort();
    const base = dataCaller(call); // the call's actor and group: the same undo step
    for (const k of Object.keys(track.data ?? {})) {
      if (copied && k in (copied.data ?? {})) continue;
      const split = splitDataKey(k);
      if (!split || split.name.startsWith('h.')) {
        warn(`data key ${k} was not carried (a hashed name cannot be re-keyed)`);
        continue;
      }
      if (!port) {
        warn(`data key ${k} was not carried (no panel data storage)`);
        continue;
      }
      const caller: CorePanelDataCaller = { ...base, pluginId: split.pluginId };
      try {
        const v = await port.get(caller, sceneScope, `track:${track.id}:${split.name}`);
        if (v !== null && v !== undefined) await port.set(caller, sceneScope, `track:${newId}:${split.name}`, v);
      } catch (err: unknown) {
        warn(`data key ${k} was not carried (${err instanceof Error ? err.message : String(err)})`);
      }
    }

    // (4) the owner's row order: the copy right after its source (red team AMEND 3)
    const order = await getPanelData(call, sceneScope, 'panelTrackOrder');
    if (Array.isArray(order) && order.includes(track.id) && !order.includes(newId)) {
      const next = [...order];
      next.splice(next.indexOf(track.id) + 1, 0, newId);
      await putPanelData(call, sceneScope, 'panelTrackOrder', next);
    }

    // (5) Built-in Simulacrum gets a different preset on copy; external VST3s (including saved Surge XT.vst3) keep their cloned patch
    if (wasSimulacrum) {
      const sourcePreset = await getPanelData(call, sceneScope, `track:${track.id}:presetName`);
      try {
        await shufflePreset(call, [newId, typeof sourcePreset === 'string' ? [sourcePreset] : []]);
      } catch (err: unknown) {
        warn(`no new preset for the copy; it keeps the source's sound (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    console.log(`[CoreHosting:${call.pluginId}] Duplicated track ${track.id} → ${newId}`);
    return {
      id: newId,
      name,
      dbId: newId,
      ...(track.role !== null ? { role: track.role } : {}),
      instrumentPluginId: custom?.pluginId ?? null,
      instrumentName: custom ? ((await scanInstrument(custom.pluginId))?.name ?? custom.name) : null,
      warnings,
    };
  });
};

// ---------------------------------------------------------------------------------------------------------------
// applyManagedFxPreset (the host-managed safety limiter)
// ---------------------------------------------------------------------------------------------------------------

/** Built-in effect categories for fx-toggle (ADR 0006 D22 names `4bandEq` as `eq4`). */
const BUILTIN_CATEGORY: Readonly<Record<string, string>> = { eq4: 'eq', compressor: 'compressor', chorus: 'chorus', phaser: 'phaser', delay: 'delay', reverb: 'reverb' };

/**
 * S-639 B4: the legacy `applyManagedFxPreset(trackId, 'safety-limiter')` (plugin-host-mixins/track-fx.ts, through
 * fx-toggle-service `toggleFx(trackId, 'compressor', true, <Limiter / Safety>, 1.0)`) on a core project, as ONE hosting
 * write (one undo step) of existing core methods only:
 *   - the track's built-in compressor slot (`builtin: compressor`): turned on when off (`plugin.setEnabled`), as
 *     the legacy re-enable; none: `plugin.loadBuiltIn {builtInName: compressor, index}` at fx-toggle's chain order
 *     (EQ, Comp, Chorus, Phaser, Delay, Reverb: before the first built-in that comes after it, else the end);
 *   - the preset's values by parameter NAME (`plugin.listParameters`, then one `plugin.setParameter` each), as
 *     applyPresetParams sets them; a name the plugin does not list is skipped with a warning, as the legacy did.
 * Session-only, as the legacy: the core strips the legacy engine built-ins on the next open (ADR 0006 D22 *Strip on open*),
 * where the legacy stripped them on every load; the owner re-arms after adoption. The compressor's dry/wet stays at
 * 1.0 (its mix is a ratio scale, identity at 1.0). The track's freeze is not lifted (the legacy load did not either).
 */
const applyManagedFxPreset: CoreHostingHandler = async (call, args) => {
  const [trackId, intent] = args;
  const { track } = ownedTrack(call, trackId);
  if (intent !== 'safety-limiter') throw new PluginError('VALIDATION_ERROR', `Unknown managed FX intent: ${String(intent)}`);
  const { FX_PRESET_CONFIGS } = await import('../../shared/constants/fx-presets');
  const { FX_CHAIN_ORDER } = await import('../../shared/types/fx-toggle.types');
  const preset = FX_PRESET_CONFIGS.compressor.presets.find((p): boolean => p.name === 'Limiter / Safety');
  if (!preset) throw new PluginError('ENGINE_ERROR', 'Limiter / Safety preset not found');
  await hostingWrite(call, 'applyManagedFxPreset', args, async (): Promise<void> => {
    const chain = trackNow(track.id).chain;
    let index = chain.findIndex((sl) => sl.type === 'builtin' && sl.fields.builtin === 'compressor');
    if (index >= 0) {
      if (!chain[index]!.enabled) {
        const r = await facade(call, 'plugin.setEnabled', { trackId: track.id, pluginIndex: index, enabled: true }, true);
        if (!r.ok) throw coreFailure('Failed to arm safety limiter', r);
        if (!succeeded(r.data)) throw new PluginError('ENGINE_ERROR', 'Failed to arm safety limiter: the compressor could not be turned on', { trackId: track.id });
      }
    } else {
      const order = FX_CHAIN_ORDER.compressor;
      const at = chain.findIndex((sl) => {
        const cat = sl.type === 'builtin' && typeof sl.fields.builtin === 'string' ? BUILTIN_CATEGORY[sl.fields.builtin] : undefined;
        return cat !== undefined && (FX_CHAIN_ORDER as Record<string, number>)[cat]! > order;
      });
      const r = await facade(call, 'plugin.loadBuiltIn', { trackId: track.id, builtInName: 'compressor', ...(at >= 0 ? { index: at } : {}) }, true);
      if (!r.ok) throw coreFailure('Failed to arm safety limiter', r);
      index = isRecord(r.data) && typeof r.data.index === 'number' ? r.data.index : trackNow(track.id).chain.findIndex((sl) => sl.type === 'builtin' && sl.fields.builtin === 'compressor');
      if (index < 0) throw new PluginError('ENGINE_ERROR', 'Failed to arm safety limiter: the compressor is not on the track after its load', { trackId: track.id });
    }
    const listed = await facadeRead('plugin.listParameters', { trackId: track.id, pluginIndex: index });
    if (!listed.ok) throw coreFailure('Failed to arm safety limiter: its parameters could not be read', listed);
    const byName = new Map<string, number>();
    if (listed.ok && Array.isArray(listed.data)) {
      for (const p of listed.data as Array<{ name?: unknown; index?: unknown }>) {
        if (typeof p.name === 'string' && typeof p.index === 'number') byName.set(p.name, p.index);
      }
    }
    for (const [name, value] of Object.entries(preset.params)) {
      const paramIndex = byName.get(name);
      if (paramIndex === undefined) {
        console.warn(`[CoreHosting:${call.pluginId}] safety limiter: parameter "${name}" not found on the compressor`);
        continue;
      }
      // not structural: a value equal to the current one makes no intent (the core answers success), so no seq to wait for
      const r = await facade(call, 'plugin.setParameter', { trackId: track.id, pluginIndex: index, paramIndex, value }, false);
      if (!r.ok) throw coreFailure(`Failed to arm safety limiter (${name})`, r);
    }
  });
};

// ---------------------------------------------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------------------------------------------

export const CORE_HOSTING_HANDLERS: Readonly<Record<string, CoreHostingHandler>> = {
  createTrack,
  getTrackInstrument,
  setTrackInstrument: liftingFreeze('setTrackInstrument', 'change the instrument', setTrackInstrument),
  setTrackInstrumentSampler: liftingFreeze('setTrackInstrumentSampler', 'set the instrument sampler', setTrackInstrumentSampler),
  setTrackDrumKit: liftingFreeze('setTrackDrumKit', 'set the drum kit', setTrackDrumKit),
  getTrackSound,
  getPluginState,
  setPluginState: liftingFreeze('setPluginState', 'apply a preset', setPluginState),
  getRawPluginState,
  setRawPluginState: liftingFreeze('setRawPluginState', 'apply a preset', setRawPluginState),
  persistTrackPresetState,
  // S-639 B3
  applySurgeFxpPreset: liftingFreeze('applySurgeFxpPreset', 'apply a preset', applySurgeFxpPreset),
  awaitStateApplied,
  loadSynthPlugin: liftingFreeze('loadSynthPlugin', 'load a plugin', loadSynthPlugin),
  removePlugin: liftingFreeze('removePlugin', 'remove a plugin', removePlugin),
  setTrackRole: liftingFreeze('setTrackRole', 'set the track role', setTrackRole),
  shufflePreset: liftingFreeze('shufflePreset', 'shuffle the preset', shufflePreset),
  getGenerationContext,
  getTrackExternalFx,
  loadTrackExternalFx: liftingFreeze('loadTrackExternalFx', 'add an external FX', loadTrackExternalFx),
  removeTrackExternalFx: liftingFreeze('removeTrackExternalFx', 'remove an external FX', removeTrackExternalFx),
  setTrackExternalFxEnabled: liftingFreeze('setTrackExternalFxEnabled', 'toggle an external FX', setTrackExternalFxEnabled, { keep: keepTurnedOff }),
  moveTrackExternalFx: liftingFreeze('moveTrackExternalFx', 'reorder external FX', moveTrackExternalFx),
  // S-647: the core refuses a frozen dest (TRACK_FROZEN, CF6), so no freeze is lifted around it
  copyTrackFxFrom,
  // the panels' Copy button: the core's track.copyToScene, placed and renamed as v1, one undo step
  duplicateTrack,
  // S-639 B4: the host-managed safety limiter (a legacy-engine built-in compressor), session-only as the legacy
  applyManagedFxPreset,
  auditionNote,
  // S-572 (S-557): the panel bus's effects
  loadPanelBusFx,
  removePanelBusFx,
  setPanelBusFxEnabled,
  movePanelBusFx,
  // S-573 (D-475): the bus strip (fader, M, S, disengage, Duck, Motion)
  setPanelBusVolume,
  setPanelBusMute,
  setPanelBusSolo,
  disengagePanelBus,
  getPanelBusSidechain,
  setPanelBusSidechain,
  getPanelBusMotion,
  setPanelBusMotion,
};

/**
 * S-577: the write path and the checks of this module, for the sample and audio track handlers
 * (core-sample-tracks.ts): one host call is one write context (`hostingWrite`), a façade method runs in it
 * (`facade`), a new track is taken out again by its undo-able `track.remove` (`takeOutNewTrack`), and a create
 * reserves its place against the panel's limit (`reserveCreate`, shared with createTrack's count).
 */
export const coreHostingKit = {
  hostingWrite,
  facade,
  facadeRead,
  succeeded,
  coreFailure,
  maybeApplied,
  resyncStore,
  ownedTrack,
  ownerOf,
  docOrThrow,
  panelBusIdOf,
  takeOutNewTrack,
  assertWritable,
  /** The panel's tracks in the scene plus its creates in flight must stay under its limit; returns the release. */
  reserveCreate(call: CoreHostingCall, scene: CoreScene): () => void {
    const max = call.maxTracks ?? DEFAULT_MAX_TRACKS;
    const owned = scene.tracks.filter((t) => ownerOf(t) === call.pluginId).length;
    const pending = pendingCreates.get(call.pluginId) ?? 0;
    if (owned + pending >= max) {
      throw new PluginError('TRACK_LIMIT_EXCEEDED', `Plugin "${call.pluginId}" has reached the maximum of ${max} tracks`, { pluginId: call.pluginId, maxTracks: max });
    }
    pendingCreates.set(call.pluginId, pending + 1);
    return (): void => {
      const n = (pendingCreates.get(call.pluginId) ?? 1) - 1;
      if (n > 0) pendingCreates.set(call.pluginId, n);
      else pendingCreates.delete(call.pluginId);
    };
  },
} as const;

/** Test helper: the tracks of the document a panel owns (by `app.owner`). */
export function _ownedCoreTrackIdsForTests(pluginId: string): string[] {
  const doc = activeCoreDocument()?.doc;
  return doc ? coreTracks(doc.project).map(({ track }) => track).filter((t) => ownerOf(t) === pluginId).map((t) => t.id) : [];
}
