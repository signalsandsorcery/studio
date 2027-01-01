import { readCoreMusicalContextFor } from './core-musical-context';
/**
 * S-497 (L5 slice S5, doc 12 §2.4, §2.6, §5.2 S5, §8/§8.1; r2 after mgmt's red team 2026-11-06): the panel host's
 * methods on a project of the engine core.
 *
 * `pluginHost:invoke` (and `invokePluginHostMethod`) run one of these INSTEAD of the host's legacy body when a core
 * project is open and the method is classified `route` (plugin-host-core-classification.ts). The arguments and the
 * return shapes are the SDK's, so a panel cannot tell the kinds apart; a failure is the SDK's PluginError.
 *
 *   - The project a call STARTED on (`projectRef`, taken when the invoke entered) must still be the open one when the
 *     handler runs, and again before a write is handed on; otherwise the call is refused
 *     `PROJECT_CHANGED_WHILE_WAITING` and nothing is written (red team S1: a re-identified copy shares scene and track
 *     uuids, so an id check alone would pass).
 *   - Reads come from the S3 document store (`activeCoreDocument`). They never read project rows from the music DB
 *     or the legacy engine lists.
 *   - Track writes go through the registry's S4 core tools (`ToolRegistry.execute`), so a panel and an agent take
 *     the same path: one intent per call, the C-9 actor `plugin:<id>` (or the agent's, inside a gateway `ui.*`
 *     command), read-your-writes, the IntentLog record and its core seqs, the domain events. Fader ticks are
 *     coalesced upstream (core-fader-coalescer.ts) and carry one D26 gesture token per drag.
 *   - Meters (`getTrackLevels`, `getPanelBusLevels`) answer quietly: the core's meters when it answers, else silence
 *     (-120 dB); never a refusal and never a log line per poll (red team S2).
 *   - Panel data goes to the S6 port (`core-panel-data-port.ts`): `entity.putData`, never a batch member, never with
 *     `baseSeq`, refused up front during a close barrier (`isCoreProjectClosing()`) and on a read-only document.
 *     Each write is a user intent in the IntentLog (riding an agent's `ui.*` command when there is one) and hands S6
 *     the actor, the group and the project ref. With no port registered, reads answer "nothing stored" and writes
 *     are refused (red team S3).
 *
 * Ownership on core projects (mgmt ruling on red team S4): a panel owns the tracks whose `meta['app.owner']` is its
 * plugin id. A panel's `createTrack` (core-plugin-hosting.ts) names it in the track's insert (and the core stamps a
 * `plugin:<id>` actor's inserts, S-544); panels may READ any track of the document but write none they do not own.
 *
 * Plugin hosting (instruments, sampler sounds, plugin state, presets, track effects, the generation context) is
 * core-plugin-hosting.ts: its handlers join this table.
 */

import { CORE_RECORDING_CLIP_HOST_HANDLERS } from './core-recording-clip-clear';
import { CORE_RECORDING_HOST_HANDLERS, CORE_STORE_RECORDING_HOST_HANDLERS } from './core-recording-host';
import { storeRecordingLab } from './store-recording-lab';
import { randomUUID } from 'crypto';
import {
  PluginError,
  type ArrangementOutline,
  type ComposeSceneOptions,
  type ComposeSceneResult,
  type MidiWriteResult,
  type PanelBusLevels,
  type PanelBusState,
  type PluginErrorCode,
  type PluginSceneInfo,
  type PluginSynthInfo,
  type PluginTrackHandle,
  type PluginTrackInfo,
  type PluginTrackLevel,
  type ReadMidiResult,
  type SongLyrics,
} from '../../shared/types/plugin-sdk.types';
import type { Actor } from '../../shared/types/actor';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import { dbToSlider } from '../../shared/utils/volume-conversion';
import { canAnythingSound, noteObservedLevels, takeQuietProbe } from '../../audio-engine/sound-activity';
import { activeCoreDocument, peekCoreDocumentStore } from './core-document-runtime';
import {
  TICKS_PER_QUARTER,
  coreScenes,
  coreTracks,
  findCoreScene,
  findCoreTrack,
  type CoreDocument,
  type CoreScene,
  type CoreSlot,
  type CoreTrack,
} from './core-document';
import { getCurrentCoreProject, isCoreProjectClosing, isCoreProjectOpenOrOpening } from './core-project-state';
import { PROJECT_CLOSING, coreGroupToken, readOnlyRefusal, type CoreWriteFailure } from './core-intents';
import { coreWriteContextFor, currentCoreWrite } from './core-write-context';
import { getCurrentExecuteContext, getCurrentUserIntent } from './execute-context';
import { coreSceneFor } from './core-musical-context';
import { classifyHostMethodForCore, coreHostUnsupportedError } from './plugin-host-core-classification';
import { corePanelDataPort, type CorePanelDataCaller, type CorePanelDataPort, type CorePanelDataScope } from './core-panel-data-port';
import { CORE_SAMPLE_HANDLERS } from './core-sample-tracks';
import { CORE_VOCAL_RENDER_HANDLERS } from './core-vocal-render';
import { CORE_TRACK_ONSET_HANDLERS } from './core-track-onsets';
import { CORE_STEMS_HOST_HANDLERS } from './core-stems';
import { CORE_AUDIO_CLIP_HANDLERS } from './core-audio-clip-edit';
import { CORE_ANIMATE_HANDLERS } from './core-animate';
import { CORE_BUS_DUCK_HANDLERS } from './core-bus-duck-refresh';
import { CORE_EXPORT_HOST_HANDLERS } from './core-export-host';
import { CORE_DECK_HOST_HANDLERS } from './core-deck-host';
import { CORE_PARAM_HOST_HANDLERS } from './core-plugin-params';
import { CORE_ALT_GROUP_HOST_HANDLERS } from './core-alt-group-host';
import { coreAltMembership } from './core-alt-groups';
import { coreWaiting, readCoreAltGroups } from './core-alt-rotation';
import { CORE_TRACK_IMPORT_HOST_HANDLERS, coreTrackImportKind } from './core-track-import';
import { trackSoundNotice } from './core-plugin-host';
import { coreFirstScanEndedWithin, coreFirstScanPhase } from './core-first-scan';
import { CORE_HOSTING_HANDLERS, FIRST_SCAN_NAME_WAIT_MS, coreCustomInstrument, corePluginRecords, coreSlotSoundIdentity, coreTrackRole } from './core-plugin-hosting';

export { coreHostUnsupportedError };

/** The meta key that names a track's owning panel on core projects (`app.<name>`, ADR 0006 D23). */
export const CORE_OWNER_META_KEY = 'app.owner';

/** The SDK's meter floor (`PluginTrackLevel.peakDb`: "floored at -120"): what silence reads as. */
export const SILENT_DB = -120;

/** Who called, for which project. */
export interface CoreHostCall {
  pluginId: string;
  activeSceneId: string | null;
  /** The core project (`core:<path>`) the invoke started on: the handler refuses when another one is open now. */
  projectRef: string;
  /** A fader drag's D26 gesture token (minted per drag by core-fader-coalescer.ts). */
  gesture?: string;
  /** The host's own meter gate (core-aware since r2): the legacy panel contract for content writes. */
  assertSceneMeter?: (sceneId: string | null) => Promise<void>;
  /** The panel's track limit (the host's `maxTracks`), for createTrack (core-plugin-hosting.ts). */
  maxTracks?: number;
  /** The panel's content type (the host's `generatorType`), for setTrackRole's layer family. */
  generatorType?: string;
  /** S-592: the host's manifest capability check (Animate's `crossTrackAutomation`, S-631 `requiresSurgeXT`); absent: refused. */
  assertCapability?: (name: 'crossTrackAutomation' | 'requiresSurgeXT') => void;
  /** Recording reads retain the recorder plugin's audioCapture manifest check. */
  assertAudioCapture?: () => void;
}

export type CoreHostHandler = (call: CoreHostCall, args: readonly unknown[]) => Promise<unknown>;

// ---------------------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------------------

function notLoaded(): PluginError {
  return new PluginError('NO_PROJECT', 'The project document is not loaded yet.', { reason: 'NOT_LOADED' });
}

/** The refusal of a call whose project is no longer the open one (red team S1). */
export function projectChangedError(what: string): PluginError {
  return new PluginError('NO_PROJECT', `The project changed while ${what} waited; nothing was written`, {
    reason: 'PROJECT_CHANGED_WHILE_WAITING',
    retryable: false,
  });
}

function assertSameProject(call: CoreHostCall, what: string): void {
  if (getCurrentCoreProject()?.id !== call.projectRef) throw projectChangedError(what);
}

/** A core write refusal as the SDK's error (the core's code kept in `details`). */
function writeFailureError(what: string, f: CoreWriteFailure): PluginError {
  const code: PluginErrorCode =
    f.errorCode === PROJECT_CLOSING || f.errorCode === 'NO_PROJECT' || f.errorCode === 'PROJECT_CHANGED_WHILE_WAITING'
      ? 'NO_PROJECT'
      : f.errorCode === 'UNCERTAIN' || f.errorCode === 'RPC_TIMEOUT'
        ? 'TIMEOUT'
        : 'ENGINE_ERROR';
  return new PluginError(code, `${what}: ${f.error}`, { reason: f.errorCode, retryable: f.retryable });
}

/** A registry refusal (an S4 core tool's envelope) as the SDK's error. */
function toolFailureError(tool: string, r: OperationResult): PluginError {
  const error = r.error ?? 'failed';
  const code: PluginErrorCode =
    error === 'track_not_found'
      ? 'TRACK_NOT_FOUND'
      : error === 'Invalid MIDI notes'
        ? 'INVALID_MIDI'
        : error === 'project_not_loaded' || error === 'no_project_bound' || error === 'project_closing' || error === 'PROJECT_CHANGED_WHILE_WAITING'
          ? 'NO_PROJECT'
          : error === 'unsupported_in_core_project'
            ? 'NOT_IMPLEMENTED'
            : error === 'write_fate_unknown' || error === 'rpc_timeout'
              ? 'TIMEOUT'
              : r.remediation?.category === 'validation_failed'
                ? 'VALIDATION_ERROR'
                : 'ENGINE_ERROR';
  return new PluginError(code, r.message || error, {
    reason: error,
    tool,
    ...(r.remediation?.retryable !== undefined ? { retryable: r.remediation.retryable } : {}),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The document, scenes, ownership
// ---------------------------------------------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function docOrThrow(): CoreDocument {
  const a = activeCoreDocument();
  if (!a) throw notLoaded();
  return a.doc;
}

/** The panel that owns a core track (its `app.owner` meta), or null. */
export function coreTrackOwner(track: CoreTrack): string | null {
  const v = track.meta[CORE_OWNER_META_KEY];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** Any track of the document (panels may read every track, mgmt ruling on red team S4), or TRACK_NOT_FOUND. */
function readableTrack(trackId: unknown): { doc: CoreDocument; track: CoreTrack; scene: CoreScene } {
  const doc = docOrThrow();
  const id = typeof trackId === 'string' ? trackId : '';
  const place = id ? findCoreTrack(doc.project, id) : null;
  if (!place) throw new PluginError('TRACK_NOT_FOUND', `Track not found: ${id}`, { trackId: id });
  return { doc, track: place.track, scene: place.scene };
}

export const NOT_OWNED_REASON =
  'on projects made with the new engine a panel changes only the tracks it owns; tracks it did not create (another ' +
  "panel's, or made outside the panels) stay read-only to it";

/** A track the panel owns. One that is gone (deleted while the panel generated for it) is not called another's. */
function ownedTrack(call: CoreHostCall, trackId: unknown): { doc: CoreDocument; track: CoreTrack; scene: CoreScene } {
  const doc = docOrThrow();
  const id = typeof trackId === 'string' ? trackId : '';
  const place = id ? findCoreTrack(doc.project, id) : null;
  if (!place) throw new PluginError('TRACK_NOT_FOUND', 'The track is not in the project any more.', { trackId: id });
  if (coreTrackOwner(place.track) !== call.pluginId) {
    throw new PluginError('NOT_OWNED', `Plugin "${call.pluginId}" does not own track "${id}": ${NOT_OWNED_REASON}`, {
      pluginId: call.pluginId,
      trackId: id,
      reason: 'NOT_OWNED',
    });
  }
  return { doc, track: place.track, scene: place.scene };
}

function slotName(s: CoreSlot): string {
  const f = s.fields;
  for (const k of ['name', 'identifier', 'builtin']) {
    const v = f[k];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return s.type;
}

function slotType(s: CoreSlot): string {
  if (s.type !== 'external') return 'Internal';
  const format = typeof s.fields.format === 'string' ? s.fields.format.toLowerCase() : '';
  return format === 'au' || format === 'audiounit' ? 'AudioUnit' : format === 'vst3' ? 'VST3' : format.toUpperCase() || 'VST3';
}

/**
 * The chain as the legacy getTrackPlugins lists it. S-572: a slot the app loaded is named by its `app.plugins` record
 * (the picker's name: "Surge XT", "Replika"); the document holds only the VST3 class id there, which names nothing.
 */
function chainInfo(track: CoreTrack): PluginSynthInfo[] {
  const records = corePluginRecords(track);
  return track.chain.map((s: CoreSlot, index: number): PluginSynthInfo => ({ index, name: records.get(s.id)?.name ?? slotName(s), type: slotType(s), enabled: s.enabled }));
}

async function handle(track: CoreTrack): Promise<PluginTrackHandle> {
  // The track's instrument when it is not the default: the legacy handle's `instrumentPluginId` / `instrumentName`
  // (the SDK panel reads them for its picker label and its missing-instrument check). #619: from the app's record, or
  // for a track converted from v1 (no record) the slot's own identity, so a Diva track never shows as Surge XT.
  const doc = activeCoreDocument()?.doc;
  const custom = doc ? await coreCustomInstrument(doc, track) : null;
  return {
    id: track.id,
    name: track.name,
    // Doc 12 §2.4 "Ids": on core projects the track's id, its engine id and its row id are one value.
    dbId: track.id,
    ...(coreTrackRole(track) ? { role: coreTrackRole(track) as string } : {}),
    ...(custom ? { instrumentPluginId: custom.pluginId, instrumentName: custom.name } : {}),
    // S-639 B7: the legacy handle's alt-group fields, from the document (the typed pair, core-alt-groups.ts); absent when not grouped
    ...altFields(track),
  };
}

function altFields(track: CoreTrack): { altGroupId?: string; altGroupOrder?: number } {
  const a = coreAltMembership(track);
  return a ? { altGroupId: a.groupId, altGroupOrder: a.order } : {};
}

/** The panel's tracks in the call's scene (legacy: the active scene's; cross-scene tracks are not listed). */
async function ownedInScene(call: CoreHostCall): Promise<PluginTrackHandle[]> {
  const doc = docOrThrow();
  const scene = coreSceneFor(doc, call.activeSceneId);
  if (!scene) return [];
  return Promise.all(scene.tracks.filter((t: CoreTrack) => coreTrackOwner(t) === call.pluginId).map(handle));
}

function sceneIdArg(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** N2: a toggle takes a boolean; anything else is refused, never read as "off". */
function boolArg(method: string, name: string, v: unknown): boolean {
  if (typeof v !== 'boolean') throw new PluginError('VALIDATION_ERROR', `${method}: ${name} must be true or false`, { reason: 'NOT_A_BOOLEAN' });
  return v;
}

// ---------------------------------------------------------------------------------------------------------------
// The registry door (S4's core tools)
// ---------------------------------------------------------------------------------------------------------------

/** The panel's actor: the person at the panel (`plugin:<id>` on the core's wire). */
export function corePanelActor(pluginId: string): Actor {
  return { participantId: `plugin:${pluginId}`, kind: 'human', surface: 'plugin', verified: true };
}

/** The sliders whose drag is one Undo step: a track's volume and pan, a panel bus's volume, Duck and Motion amounts. */
export type CoreFaderKind = 'vol' | 'pan' | 'bus' | 'duck' | 'motion';

/** A fader drag's gesture token: `ui:<kind>:<track or scene id>:<drag>`, one per drag (the coalescer counts drags). */
export function coreGestureGroup(kind: CoreFaderKind, id: string, drag: number): string | undefined {
  return coreGroupToken(`ui:${kind}:${id}:${drag.toString(36)}`) ?? undefined;
}

/** The only door from a core host handler to the registry (the guard test reads every `runTool(call, '<tool>'`). */
async function runTool(call: CoreHostCall, tool: string, params: Record<string, unknown>): Promise<OperationResult> {
  assertSameProject(call, tool);
  const { ToolRegistry } = await import('./tool-registry');
  // Inside a gateway `ui.*` command the call nests in the command's intent and keeps its actor (the agent's).
  const inherits = getCurrentExecuteContext() !== undefined;
  const r = await ToolRegistry.getInstance().execute(tool, params, {
    ...(inherits ? {} : { actor: corePanelActor(call.pluginId) }),
    ...(call.gesture !== undefined ? { coreGroup: call.gesture } : {}),
  });
  if (!r.success) throw toolFailureError(tool, r);
  return r;
}

// ---------------------------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------------------------

const getProjectId: CoreHostHandler = async () => getCurrentCoreProject()?.id ?? null;

const getSceneList: CoreHostHandler = async () => {
  const doc = activeCoreDocument()?.doc;
  if (!doc) return [];
  // The legacy list is the engine's: the scene's uuid is its `name` there (scene-service.ts names the folder by it).
  return coreScenes(doc.project).map(({ scene }): PluginSceneInfo => ({ id: scene.id, name: scene.id, isMuted: scene.muted }));
};

const getSceneName: CoreHostHandler = async (_call, [sceneId]) => {
  const doc = activeCoreDocument()?.doc;
  const id = sceneIdArg(sceneId);
  if (!doc || !id) return null;
  return findCoreScene(doc.project, id)?.scene.name ?? null;
};

const getSceneKey: CoreHostHandler = async (_call, [sceneId]) => {
  const doc = activeCoreDocument()?.doc;
  const id = sceneIdArg(sceneId);
  if (!doc || !id) return null;
  const key = findCoreScene(doc.project, id)?.scene.key ?? null;
  return key ? { key: key.tonic, mode: key.mode || 'major' } : null;
};

const getMusicalContext: CoreHostHandler = async (call) => {
  const ctx = await readCoreMusicalContextFor(call.activeSceneId);
  if (!ctx) throw notLoaded();
  return ctx;
};

/** S-649 (ADR 0006 D34(d)): the scene data key of a panel's own row order (v1's `panelTrackOrder` plugin_data key). */
export const PANEL_TRACK_ORDER_KEY = 'panelTrackOrder';

/**
 * The panel's tracks in the active scene, in its saved row order (S-649): ids the saved order lists come first, in
 * its order; the rest keep the document's order at the end (v1's stable sort, plugin-host-impl.ts getPluginTracks).
 */
const getPluginTracks: CoreHostHandler = async (call) => {
  if (!activeCoreDocument()) return [];
  const handles = await ownedInScene(call);
  const port = corePanelDataPort();
  const sceneId = call.activeSceneId;
  if (!port || !sceneId || handles.length < 2) return handles;
  let saved: unknown = null;
  try {
    saved = await port.get(dataCaller(call), { kind: 'scene', sceneId }, PANEL_TRACK_ORDER_KEY);
  } catch {
    return handles; // no saved order readable: the document's order
  }
  if (!Array.isArray(saved)) return handles;
  const rank = new Map<string, number>();
  saved.forEach((id: unknown, i: number) => {
    if (typeof id === 'string' && !rank.has(id)) rank.set(id, i);
  });
  const rankOf = (h: PluginTrackHandle): number => rank.get(h.dbId) ?? Number.MAX_SAFE_INTEGER;
  return [...handles].sort((a, b) => rankOf(a) - rankOf(b));
};

/**
 * S-649 (ADR 0006 D34(d), Q3): `reorderTracks(orderedTrackIds)` stores the panel's row order for the ACTIVE scene as
 * the scene's `<pluginId>/panelTrackOrder` (core track ids, top to bottom), `undo: false` (the undo ledger's
 * bookkeeping class: v1 never undid a row drag). No active scene: nothing to store (v1's no-op).
 */
const reorderTracks: CoreHostHandler = async (call, args) => {
  const [ordered] = args;
  if (!Array.isArray(ordered) || ordered.some((x) => typeof x !== 'string')) {
    throw new PluginError('VALIDATION_ERROR', 'reorderTracks: orderedTrackIds must be an array of track ids', { reason: 'NOT_AN_ID_LIST' });
  }
  if (!call.activeSceneId) return;
  const scope = sceneScope('reorderTracks', call.activeSceneId);
  const ids = [...(ordered as string[])];
  await dataWrite(call, 'reorderTracks', args, (port, caller) => port.set(caller, scope, PANEL_TRACK_ORDER_KEY, ids));
};

const adoptSceneTracks: CoreHostHandler = async (call) => {
  if (!call.activeSceneId) {
    throw new PluginError('NO_ACTIVE_SCENE', 'No active scene selected. Select a scene before creating tracks.', { pluginId: call.pluginId });
  }
  // Nothing to adopt: the document records ownership (`app.owner`), so the panel's tracks are simply read.
  return ownedInScene(call);
};

const getTrackInfo: CoreHostHandler = async (_call, [trackId]): Promise<PluginTrackInfo> => {
  const { track, scene } = readableTrack(trackId);
  let hasMidi = false;
  const store = peekCoreDocumentStore();
  if (store) {
    const clips = await store.getClips([track.clipId]);
    hasMidi = clips.ok && (clips.data[0]?.notes.length ?? 0) > 0;
  }
  const waiting = coreAltMembership(track) ? coreWaiting(await readCoreAltGroups(scene.id)).get(track.id) : undefined;
  const soundNotice = trackSoundNotice(track);
  return {
    ...(await handle(track)),
    muted: track.muted,
    soloed: track.soloed,
    ...(waiting === undefined ? {} : { waiting }),
    ...(soundNotice ? { soundNotice } : {}),
    volume: dbToSlider(track.levelDb),
    pan: track.pan,
    plugins: chainInfo(track),
    hasMidi,
    hasAudio: track.audioClips.length > 0,
  };
};

async function readTrackPlugins(trackId: unknown): Promise<PluginSynthInfo[]> {
  const { doc, track } = readableTrack(trackId);
  const slots = chainInfo(track);
  const identities = await Promise.all(track.chain.map((slot) => coreSlotSoundIdentity(doc, track, slot)));
  return slots.map((slot, index) => ({ ...slot, ...identities[index] }));
}

const getTrackPlugins: CoreHostHandler = async (call, [trackId]) => {
  const scanPending = coreFirstScanPhase() !== 'settled';
  const slots = await readTrackPlugins(trackId);
  if (!scanPending
    || slots.some((slot) => slot.role === 'instrument')
    || !slots.some((slot) => slot.enabled && slot.role === 'unknown')) return slots;

  // Converted slots can have a class ID before Studio has the catalogue role.
  // Let the armed scan finish without starting a new scan or guessing the role.
  const ready = await coreFirstScanEndedWithin(FIRST_SCAN_NAME_WAIT_MS);
  assertSameProject(call, 'getTrackPlugins');
  return ready ? readTrackPlugins(trackId) : slots;
};

const isAnySoloActive: CoreHostHandler = async () => {
  const doc = activeCoreDocument()?.doc;
  if (!doc) return false;
  return coreTracks(doc.project).some(({ track }) => track.soloed);
};

const readMidiNotes: CoreHostHandler = async (_call, [trackId]): Promise<ReadMidiResult> => {
  const { track, scene, doc } = readableTrack(trackId);
  const store = peekCoreDocumentStore();
  if (!store) return { clips: [] };
  // Legacy: a failed read is `{clips: []}`, so the caller never has to try/catch.
  const r = await store.getClips([track.clipId]);
  if (!r.ok) return { clips: [] };
  const notes = r.data[0]?.notes ?? [];
  if (notes.length === 0) return { clips: [] };
  const qnPerBar = (4 * scene.meter.num) / scene.meter.den;
  const endTime = (scene.lengthBars * qnPerBar * 60) / doc.project.tempo;
  return {
    clips: [
      {
        startTime: 0,
        endTime,
        notes: [...notes]
          .sort((a, b) => a.start - b.start || a.pitch - b.pitch)
          .map((n) => ({ pitch: n.pitch, startBeat: n.start / TICKS_PER_QUARTER, durationBeats: n.dur / TICKS_PER_QUARTER, velocity: n.vel, channel: 0 })),
      },
    ],
  };
};

/**
 * J2 (S-871): the cross-panel read of another track's part (v1 `readImportableTrackMidi`: any panel's MIDI track,
 * not ownership-gated), the document's notes in readMidiNotes' shape. An unknown track or an audio track has no MIDI
 * to read: `{clips: []}`, never a refusal (v1's contract; the caller never try/catches).
 */
const readImportableTrackMidi: CoreHostHandler = async (call, [trackId]): Promise<ReadMidiResult> => {
  const doc = activeCoreDocument()?.doc;
  const id = typeof trackId === 'string' ? trackId : '';
  const place = doc && id ? findCoreTrack(doc.project, id) : null;
  if (!place || coreTrackImportKind(place.track) !== 'midi') return { clips: [] };
  return readMidiNotes(call, [id]) as Promise<ReadMidiResult>;
};

// ---------------------------------------------------------------------------------------------------------------
// J2 (S-871): the panels' Import button and composeScene, through the registry's core tools
// ---------------------------------------------------------------------------------------------------------------

/**
 * v1's importTrack: the `import_track_from_scene` tool into the ACTIVE scene, owned by the calling panel (its core
 * body: core-track-import-handlers.ts, one undo step, v1's gate). Returns v1's handle.
 */
const importTrack: CoreHostHandler = async (call, [opts]): Promise<PluginTrackHandle> => {
  if (!call.activeSceneId) {
    throw new PluginError('NO_ACTIVE_SCENE', 'No active scene selected. Select a scene before importing a track.', { pluginId: call.pluginId });
  }
  const o = isRecord(opts) ? opts : {};
  const sourceSceneId = typeof o.sourceSceneId === 'string' ? o.sourceSceneId : '';
  const sourceTrackId = typeof o.sourceTrackId === 'string' ? o.sourceTrackId : '';
  if (!sourceSceneId || !sourceTrackId) {
    throw new PluginError('VALIDATION_ERROR', 'importTrack: sourceSceneId and sourceTrackId are required', { reason: 'MISSING_SOURCE' });
  }
  const r = await runTool(call, 'import_track_from_scene', { sourceSceneId, trackId: sourceTrackId, destSceneId: call.activeSceneId, pluginId: call.pluginId });
  const c = r.changes ?? {};
  return {
    id: String(c.trackId ?? ''),
    dbId: String(c.trackDbId ?? c.trackId ?? ''),
    name: String(c.displayName ?? ''),
    ...(typeof c.role === 'string' && c.role ? { role: c.role } : {}),
  };
};

/** How long composeScene waits for one track's MIDI job (v1's bulk add generated them concurrently, unbounded). */
const COMPOSE_JOB_WAIT_MS = 300_000;

/**
 * v1's composeScene on core: the bulk add's arrangement plan (bulk-add-service.ts `planBulkAddTracks`, the same LLM
 * prompt), then per planned track the registry's core `dsl_track_create` in the ACTIVE scene (the panel its role names
 * makes it), its prompt as that panel's `track:<id>:prompt`, and `dsl_generate_midi` over the scene's length (the
 * jobs run concurrently, as v1's did); the result once every job settled. The compose_scene tool's core body
 * (core-composition-handlers.ts) is the agent's version of the same steps for a NEW scene. Not ported: v1's
 * per-track progress events (`onComposeProgress`); no panel calls composeScene today.
 */
const composeScene: CoreHostHandler = async (call, [options]): Promise<ComposeSceneResult> => {
  const sceneId = call.activeSceneId;
  if (!sceneId) throw new PluginError('NO_ACTIVE_SCENE', 'No active scene selected. Select a scene before composing.', { pluginId: call.pluginId });
  const o: Partial<ComposeSceneOptions> = isRecord(options) ? (options as Partial<ComposeSceneOptions>) : {};
  const prompt = typeof o.contractPrompt === 'string' ? o.contractPrompt.trim() : '';
  if (!prompt) throw new PluginError('VALIDATION_ERROR', 'composeScene: contractPrompt is required', { reason: 'MISSING_PROMPT' });
  const ctx = await readCoreMusicalContextFor(sceneId);
  if (!ctx) throw notLoaded();
  const scene = findCoreScene(docOrThrow().project, sceneId)?.scene;
  if (!scene) throw new PluginError('NO_ACTIVE_SCENE', `The active scene ${sceneId} is not in the open project`, { pluginId: call.pluginId });
  const { planBulkAddTracks } = await import('./bulk-add-service');
  let plans: Array<{ role: string; description: string }>;
  try {
    plans = await planBulkAddTracks({ contractPrompt: prompt, genre: typeof o.genre === 'string' ? o.genre : ctx.genre ?? null, bpm: ctx.bpm });
  } catch (err: unknown) {
    return { success: false, tracksCreated: 0, error: `Failed to plan the arrangement: ${err instanceof Error ? err.message : String(err)}` };
  }
  const errors: string[] = [];
  const jobs: Array<{ role: string; jobId: string }> = [];
  let created = 0;
  for (const plan of plans) {
    let trackId = '';
    let owner = '';
    try {
      const made = await runTool(call, 'dsl_track_create', { role: plan.role, sceneId });
      trackId = typeof made.changes?.trackId === 'string' ? made.changes.trackId : '';
      owner = typeof made.changes?.panel === 'string' ? made.changes.panel : '';
      if (!trackId) throw new Error('the new engine did not name the track it made');
      created++;
    } catch (err: unknown) {
      errors.push(`${plan.role}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (owner) {
      try {
        await dataWrite({ ...call, pluginId: owner }, 'composeScene', [], (port, caller) => port.set(caller, { kind: 'scene', sceneId }, `track:${trackId}:prompt`, plan.description));
      } catch (err: unknown) {
        console.warn(`[CoreHost:${call.pluginId}] composeScene: the prompt of ${trackId} was not stored: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    try {
      const gen = await runTool(call, 'dsl_generate_midi', { trackGuid: trackId, description: plan.description, bars: Math.min(32, Math.max(1, scene.lengthBars)) });
      const jobId = typeof gen.changes?.jobId === 'string' ? gen.changes.jobId : '';
      if (jobId) jobs.push({ role: plan.role, jobId });
    } catch (err: unknown) {
      errors.push(`${plan.role}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (jobs.length > 0) {
    const { JobManager } = await import('./job-manager');
    const jm = JobManager.getInstance();
    await Promise.all(
      jobs.map(async ({ role, jobId }) => {
        try {
          const st = await jm.waitForCompletion(jobId, COMPOSE_JOB_WAIT_MS);
          if (st.status !== 'completed') errors.push(`${role}: ${st.error ?? st.status}`);
        } catch (err: unknown) {
          errors.push(`${role}: ${err instanceof Error ? err.message : String(err)}`);
        }
      })
    );
  }
  const success = created > 0 && errors.length === 0;
  return { success, tracksCreated: created, ...(success ? {} : { error: errors.join('; ') || 'Composition failed' }) };
};

// ---------------------------------------------------------------------------------------------------------------
// Meters (quiet: never a refusal, never a log line per poll)
// ---------------------------------------------------------------------------------------------------------------

/** The engine surface the meters read (the shared engine's `audio.getAllMeterLevels`, served by the core). */
export interface CoreMeterEngine {
  getAllTrackLevels(): Promise<BridgeResult<{ tracks: Array<{ trackId: string; peakDb: number; clipped: boolean }> }>>;
  /** S-502: `panelBus.getLevels {panelBusId}` (the bus's id on core projects). */
  getPanelBusLevels?(panelBusId: string): Promise<BridgeResult<PanelBusLevels>>;
}

let meterEngineOverride: (() => Promise<CoreMeterEngine>) | null = null;

/** Test seam: the engine the meters read (null: the shared engine). */
export function _setCoreMeterEngineForTests(get: (() => Promise<CoreMeterEngine>) | null): void {
  meterEngineOverride = get;
}

async function meterEngine(): Promise<CoreMeterEngine> {
  if (meterEngineOverride) return meterEngineOverride();
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  return getSharedEngine();
}

const getTrackLevels: CoreHostHandler = async (call): Promise<PluginTrackLevel[]> => {
  const doc = activeCoreDocument()?.doc;
  if (!doc) return [];
  const owned = coreTracks(doc.project).map(({ track }) => track).filter((t) => coreTrackOwner(t) === call.pluginId);
  if (owned.length === 0) return [];
  // r3 (R2): the S-238 quiet gate, the legacy rule (host-services.ts getTrackLevels): nothing can sound → no engine
  // read, except one shared safety-net probe a second.
  if (!canAnythingSound() && !takeQuietProbe()) return [];
  const silent = (): PluginTrackLevel[] => owned.map((t) => ({ trackId: t.id, peakDb: SILENT_DB, clipped: false }));
  try {
    const r = await (await meterEngine()).getAllTrackLevels();
    if (!r.ok || !r.data || !Array.isArray(r.data.tracks)) return silent();
    noteObservedLevels(r.data.tracks);
    const byId = new Map(r.data.tracks.map((t) => [t.trackId, t]));
    return owned.map((t): PluginTrackLevel => {
      const m = byId.get(t.id);
      return m && typeof m.peakDb === 'number' && Number.isFinite(m.peakDb)
        ? { trackId: t.id, peakDb: Math.max(SILENT_DB, m.peakDb), clipped: m.clipped === true }
        : { trackId: t.id, peakDb: SILENT_DB, clipped: false };
    });
  } catch {
    return silent();
  }
};

/** r3 (R7): a meter read's quiet answer while a core project opens (never a refusal), or undefined for other methods. */
export function coreQuietMeterAnswer(method: string): PluginTrackLevel[] | PanelBusLevels | undefined {
  if (method === 'getTrackLevels') return [];
  if (method === 'getPanelBusLevels') return { leftDb: SILENT_DB, rightDb: SILENT_DB, clipped: false };
  return undefined;
}

/**
 * S-502: the panel's bus (r2 B1: `corePanelBusOf`, by ownership); the core serves its meter (`panelBus.getLevels
 * {panelBusId: <bus id>}`). Quiet as the track meters: no bus, an ambiguous one, nothing that can sound, or any
 * failure reads silence; never a refusal, never a log line per poll.
 */
const getPanelBusLevels: CoreHostHandler = async (call, [sceneId]): Promise<PanelBusLevels> => {
  const silent: PanelBusLevels = { leftDb: SILENT_DB, rightDb: SILENT_DB, clipped: false };
  const doc = activeCoreDocument()?.doc;
  const id = sceneIdArg(sceneId);
  const scene = doc && id ? findCoreScene(doc.project, id)?.scene : undefined;
  const bus = scene ? corePanelBusOf(scene, call.pluginId).bus : null;
  if (!bus) return silent;
  if (!canAnythingSound() && !takeQuietProbe()) return silent;
  try {
    const engine = await meterEngine();
    if (!engine.getPanelBusLevels) return silent;
    const r = await engine.getPanelBusLevels(bus.id);
    const d = r.ok ? r.data : undefined;
    if (!d || typeof d.leftDb !== 'number' || typeof d.rightDb !== 'number' || !Number.isFinite(d.leftDb) || !Number.isFinite(d.rightDb)) return silent;
    return { leftDb: Math.max(SILENT_DB, d.leftDb), rightDb: Math.max(SILENT_DB, d.rightDb), clipped: d.clipped === true };
  } catch {
    return silent;
  }
};

// ---------------------------------------------------------------------------------------------------------------
// Track writes (the registry's S4 core tools)
// ---------------------------------------------------------------------------------------------------------------

const setTrackMute: CoreHostHandler = async (call, [trackId, muted]) => {
  const { track } = ownedTrack(call, trackId);
  await runTool(call, 'dsl_track_mute', { trackId: track.id, mute: boolArg('setTrackMute', 'muted', muted) });
};

const setTrackSolo: CoreHostHandler = async (call, [trackId, solo]) => {
  const { track } = ownedTrack(call, trackId);
  await runTool(call, 'dsl_track_solo', { trackId: track.id, solo: boolArg('setTrackSolo', 'solo', solo) });
};

const setTrackVolume: CoreHostHandler = async (call, [trackId, volume]) => {
  const { track } = ownedTrack(call, trackId);
  await runTool(call, 'dsl_track_volume', { trackId: track.id, volume });
};

const setTrackPan: CoreHostHandler = async (call, [trackId, pan]) => {
  const { track } = ownedTrack(call, trackId);
  await runTool(call, 'dsl_track_pan', { trackId: track.id, pan });
};

const setTrackName: CoreHostHandler = async (call, [trackId, name]) => {
  const { track } = ownedTrack(call, trackId);
  await runTool(call, 'dsl_track_rename', { trackId: track.id, name });
};

/** N6: the panel's `track:<id>:*` scene data stays behind on core projects; S6 owns its cleanup. */
const deleteTrack: CoreHostHandler = async (call, [trackId]) => {
  const { track } = ownedTrack(call, trackId);
  await runTool(call, 'dsl_track_delete', { trackId: track.id });
};

interface PanelNote {
  pitch: number;
  startBeat: number;
  durationBeats: number;
  velocity: number;
  channel: number;
}

function clampInt(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.round(v)));
}

/**
 * The legacy panel contract of `writeMidiClip` (mgmt ruling on red team S6), not `midi_write_notes`' strict tool
 * contract: pitch and velocity are rounded and clamped (pitch 0-127, velocity 1-127, default 96; channel 0-15), a
 * negative start starts at 0, a note with no length or a non-number field is dropped, and the clip is the scene: a
 * note that starts at or past the scene's end is dropped and one that ends past it is cut at the end (the core's
 * clip always spans its scene).
 */
export function normalisePanelNotes(raw: readonly unknown[], sceneBeats: number): { notes: PanelNote[]; dropped: number; trimmed: number } {
  const notes: PanelNote[] = [];
  let dropped = 0;
  let trimmed = 0;
  for (const r of raw) {
    if (!isRecord(r)) {
      dropped++;
      continue;
    }
    const { pitch, startBeat, durationBeats, velocity, channel } = r;
    if (
      typeof pitch !== 'number' || !Number.isFinite(pitch) ||
      typeof startBeat !== 'number' || !Number.isFinite(startBeat) ||
      typeof durationBeats !== 'number' || !Number.isFinite(durationBeats)
    ) {
      dropped++;
      continue;
    }
    const start = Math.max(0, startBeat);
    let end = startBeat + durationBeats;
    if (durationBeats <= 0 || end <= start || start >= sceneBeats) {
      dropped++;
      continue;
    }
    if (end > sceneBeats) {
      end = sceneBeats;
      trimmed++;
    }
    notes.push({
      pitch: clampInt(pitch, 0, 127),
      startBeat: start,
      durationBeats: end - start,
      velocity: typeof velocity === 'number' && Number.isFinite(velocity) ? clampInt(velocity, 1, 127) : 96,
      channel: typeof channel === 'number' && Number.isFinite(channel) ? clampInt(channel, 0, 15) : 0,
    });
  }
  return { notes, dropped, trimmed };
}

const writeMidiClip: CoreHostHandler = async (call, [trackId, clip]): Promise<MidiWriteResult> => {
  const { track, scene } = ownedTrack(call, trackId);
  // The legacy meter gate (core-aware: the scene's meter in the document), before the notes are judged.
  await call.assertSceneMeter?.(scene.id);
  if (!isRecord(clip) || !Array.isArray(clip.notes) || clip.notes.length === 0) throw new PluginError('INVALID_MIDI', 'Cannot write empty MIDI clip');
  const sceneBeats = (scene.lengthBars * 4 * scene.meter.num) / scene.meter.den;
  const { notes, dropped, trimmed } = normalisePanelNotes(clip.notes, sceneBeats);
  if (notes.length === 0) {
    throw new PluginError('INVALID_MIDI', `None of the ${clip.notes.length} notes falls inside the ${scene.lengthBars}-bar scene; nothing was written`, { dropped });
  }
  if (dropped > 0 || trimmed > 0) {
    console.warn(`[CoreHost:${call.pluginId}] writeMidiClip: ${dropped} note(s) dropped and ${trimmed} cut at the end of the ${scene.lengthBars}-bar scene`);
  }
  const r = await runTool(call, 'midi_write_notes', { track: track.id, notes, bars: scene.lengthBars });
  const changes = isRecord(r.changes) ? r.changes : {};
  return {
    notesInserted: typeof changes.notesWritten === 'number' ? changes.notesWritten : notes.length,
    bars: scene.lengthBars,
  };
};

const clearMidi: CoreHostHandler = async (call, [trackId]) => {
  const { track } = ownedTrack(call, trackId);
  await runTool(call, 'midi_write_notes', { track: track.id, notes: [] });
};

// ---------------------------------------------------------------------------------------------------------------
// Panel data (the S6 port)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Who a data call is from (red team S8): inside a registry call or a gateway `ui.*` command, that call's actor and
 * D26 group (the agent's, its plan step); otherwise the panel. Always with the project the call started on.
 */
function dataCaller(call: CoreHostCall): CorePanelDataCaller {
  const inCall = currentCoreWrite();
  if (inCall) return { pluginId: call.pluginId, actor: inCall.actor, ...(inCall.group !== undefined ? { group: inCall.group } : {}), projectRef: call.projectRef };
  const exec = getCurrentExecuteContext();
  const ctx = coreWriteContextFor(exec?.actor ?? corePanelActor(call.pluginId), exec?.intentId ?? randomUUID(), call.gesture);
  return { pluginId: call.pluginId, actor: ctx.actor, ...(ctx.group !== undefined ? { group: ctx.group } : {}), projectRef: call.projectRef };
}

/** A scene scope the document holds; a scene of another (closed) project is refused, nothing is read or written. */
function sceneScope(method: string, sceneId: unknown): CorePanelDataScope {
  const doc = docOrThrow();
  const id = sceneIdArg(sceneId);
  if (!id || !findCoreScene(doc.project, id)) {
    throw new PluginError('VALIDATION_ERROR', `${method}: scene "${id}" is not in the open project`, { reason: 'SCENE_NOT_IN_PROJECT', sceneId: id });
  }
  return { kind: 'scene', sceneId: id };
}

/**
 * Trial 1 round 2: a READ of a scene the open document does not hold answers "nothing stored" (null), never a
 * refusal: at a switch to a core project the panels re-read once with the outgoing project's scene before the
 * renderer catches up (Steve's trial, output.log ~1447-1455: nine `getAllSceneData(dec57979…)` refusals), and red
 * team S3's ruling is that only writes refuse. A missing or empty id is still refused; writes keep `sceneScope`.
 */
function readSceneScope(method: string, sceneId: unknown): CorePanelDataScope | null {
  const doc = docOrThrow();
  const id = sceneIdArg(sceneId);
  if (!id) throw new PluginError('VALIDATION_ERROR', `${method}: scene "${id}" is not in the open project`, { reason: 'SCENE_NOT_IN_PROJECT', sceneId: id });
  return findCoreScene(doc.project, id) ? { kind: 'scene', sceneId: id } : null;
}

/** Doc 12 §8.1 (mgmt ruling N-1): no data write joins a close; a read-only document takes none. */
function assertDataWritable(method: string): void {
  if (isCoreProjectClosing()) {
    throw new PluginError('NO_PROJECT', `${method}: the project is closing; nothing was written`, { reason: PROJECT_CLOSING, retryable: false });
  }
  const ro = readOnlyRefusal<unknown>();
  if (ro && !ro.ok) throw writeFailureError(method, ro);
}

function keyArg(method: string, key: unknown): string {
  if (typeof key !== 'string' || key.length === 0) throw new PluginError('VALIDATION_ERROR', `${method}: key must be a non-empty string`);
  return key;
}

/**
 * One data write: refused up front (closing, read-only, no port), then handed to S6 inside a user intent (its
 * IntentLog record; it rides an agent's `ui.*` command or registry call when there is one). The project ref and
 * the barrier are checked again right before the port is called.
 */
async function dataWrite(
  call: CoreHostCall,
  method: string,
  args: readonly unknown[],
  run: (port: CorePanelDataPort, caller: CorePanelDataCaller) => Promise<void>
): Promise<void> {
  assertDataWritable(method);
  const port = corePanelDataPort();
  if (!port) throw coreHostUnsupportedError(call.pluginId, method, 'panel data on these projects arrives with S6');
  const go = async (): Promise<void> => {
    assertSameProject(call, method);
    assertDataWritable(method);
    await run(port, dataCaller(call));
  };
  // Inside a registry call, a gateway `ui.*` command or another user intent the write rides that intent.
  if (getCurrentExecuteContext() !== undefined || getCurrentUserIntent() !== undefined) return go();
  // Otherwise it is its own intent, recorded for the core project like the registry's core writes (S-487 NB1).
  const { IntentLog } = await import('./intent-log');
  const log = IntentLog.getInstance();
  const h = log.begin({ projectId: call.projectRef, actor: corePanelActor(call.pluginId), tool: `pluginHost:${call.pluginId}.${method}`, params: { args }, status: 'pending' });
  try {
    await go();
    log.end(h, { status: 'applied', eventTypes: [] });
  } catch (err: unknown) {
    log.end(h, { status: 'failed', error: err instanceof Error ? err.message : String(err), eventTypes: [] });
    throw err;
  }
}

const getSceneData: CoreHostHandler = async (call, [sceneId, key]) => {
  const scope = readSceneScope('getSceneData', sceneId);
  const k = keyArg('getSceneData', key);
  if (!scope) return null;
  // Red team S3 (mgmt ruling): with no S6 storage yet a read answers "nothing stored"; only writes refuse.
  const port = corePanelDataPort();
  if (!port) return null;
  return (await port.get(dataCaller(call), scope, k)) ?? null;
};

const getAllSceneData: CoreHostHandler = async (call, [sceneId]) => {
  const scope = readSceneScope('getAllSceneData', sceneId);
  if (!scope) return {};
  const port = corePanelDataPort();
  if (!port) return {};
  return port.getAll(dataCaller(call), scope);
};

const getProjectData: CoreHostHandler = async (call, [key]) => {
  docOrThrow();
  const k = keyArg('getProjectData', key);
  const port = corePanelDataPort();
  if (!port) return null;
  return (await port.get(dataCaller(call), { kind: 'project' }, k)) ?? null;
};

const setSceneData: CoreHostHandler = async (call, args) => {
  const [sceneId, key, value] = args;
  const scope = sceneScope('setSceneData', sceneId);
  const k = keyArg('setSceneData', key);
  await dataWrite(call, 'setSceneData', args, (port, caller) => port.set(caller, scope, k, value));
};

const deleteSceneData: CoreHostHandler = async (call, args) => {
  const [sceneId, key] = args;
  const scope = sceneScope('deleteSceneData', sceneId);
  const k = keyArg('deleteSceneData', key);
  await dataWrite(call, 'deleteSceneData', args, (port, caller) => port.delete(caller, scope, k));
};

const setProjectData: CoreHostHandler = async (call, args) => {
  const [key, value] = args;
  docOrThrow();
  const k = keyArg('setProjectData', key);
  await dataWrite(call, 'setProjectData', args, (port, caller) => port.set(caller, { kind: 'project' }, k, value));
};

// ---------------------------------------------------------------------------------------------------------------
// S-502 (S7): the arrangement outline, the panel's bus state, the song lyrics
// ---------------------------------------------------------------------------------------------------------------

/**
 * The song order (SDK 3.23.0) of a core project: the arrangement from the core, the catalog the core uses, the
 * sections' roles from the song lyric side file. No arrangement → null, as the legacy host answers.
 */
const getArrangementOutline: CoreHostHandler = async (call): Promise<ArrangementOutline | null> => {
  const { readCoreArrangement } = await import('./core-arrangement-doc');
  const a = await readCoreArrangement();
  if (!a.ok) {
    if (a.absence === 'unreadable') throw new PluginError('ENGINE_ERROR', `getArrangementOutline: ${a.error}`, { reason: a.errorCode, retryable: true });
    return null;
  }
  assertSameProject(call, 'getArrangementOutline');
  const { readCoreSongLyrics } = await import('./core-song-lyrics');
  const lyrics = await readCoreSongLyrics(a.data.arrangementId);
  const { outlineFromSummary } = await import('./arranger/arrangement-outline');
  // A lyric read failure leaves the roles out (they are never guessed), never the outline.
  return outlineFromSummary(a.data.doc, a.data.summary, lyrics.ok ? lyrics.data.doc : null);
};

/**
 * r2 (B1, mgmt ruling): a panel's bus in a scene of a core project is the bus that the scene's tracks OWNED by the
 * panel (`meta['app.owner'] === pluginId`, S5's ownership) route to. No owned track on a bus: none. Owned tracks on
 * more than one distinct bus: ambiguous (never guessed). The bus's `generatorType` (`midi`, `audio`, ...) names no
 * panel and is never read.
 */
export function corePanelBusOf(scene: CoreScene, pluginId: string): { bus: CoreScene['buses'][number] | null; ambiguous: boolean } {
  const ids = new Set(scene.tracks.filter((t: CoreTrack) => coreTrackOwner(t) === pluginId && t.busId !== null).map((t: CoreTrack) => t.busId as string));
  if (ids.size > 1) return { bus: null, ambiguous: true };
  const [only] = [...ids];
  return { bus: only !== undefined ? scene.buses.find((b) => b.id === only) ?? null : null, ambiguous: false };
}

/**
 * #618: the core keys its `panelBusLevels` stream by each bus's OWN id (`{buses: [{panelBusId: <bus id>, ...}]}`,
 * sas-engine-core levels.rs), not by the legacy marker `bus:<pluginId>:<sceneId>` the legacy host re-keys by. This
 * panel's buses on a core project, bus id → scene id, by the same ownership rule as getPanelBusLevels
 * (`corePanelBusOf`: an ambiguous scene has none). Null when no core project is open or opening (the legacy keying
 * applies); empty while its document is not loaded yet.
 */
export function corePanelBusScenesOf(pluginId: string): ReadonlyMap<string, string> | null {
  if (!isCoreProjectOpenOrOpening()) return null;
  const out = new Map<string, string>();
  const doc = activeCoreDocument()?.doc;
  if (!doc) return out;
  for (const { scene } of coreScenes(doc.project)) {
    const { bus } = corePanelBusOf(scene, pluginId);
    if (bus) out.set(bus.id, scene.id);
  }
  return out;
}

/**
 * Reading never creates a bus (`engaged: false`). S-572: its effects are listed (core-plugin-hosting.ts
 * `corePanelBusFx`: every slot but the hidden ducker and motion filter, by raw chain index); a listing that fails
 * answers no effects rather than failing the read (a panel reads this at mount).
 */
const getPanelBusState: CoreHostHandler = async (call, [sceneId]): Promise<PanelBusState> => {
  const doc = docOrThrow();
  const id = sceneIdArg(sceneId);
  const scene = id ? findCoreScene(doc.project, id)?.scene : undefined;
  const found = scene ? corePanelBusOf(scene, call.pluginId) : { bus: null, ambiguous: false };
  if (found.ambiguous) {
    throw new PluginError('VALIDATION_ERROR', `getPanelBusState: the panel's tracks in scene "${id}" route to more than one bus`, { reason: 'PANEL_BUS_AMBIGUOUS', sceneId: id });
  }
  if (!found.bus) return { engaged: false, volume: 0, muted: false, soloed: false, fx: [] };
  let fx: PanelBusState['fx'] = [];
  if (found.bus.chain.length > 0) {
    try {
      const { corePanelBusFx } = await import('./core-plugin-hosting');
      fx = await corePanelBusFx(found.bus);
    } catch (err: unknown) {
      console.warn(`[CoreHost:${call.pluginId}] getPanelBusState: the bus effects could not be listed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { engaged: true, volume: found.bus.levelDb, muted: found.bus.muted, soloed: found.bus.soloed, fx };
};

/*
 * S-573: the bus's sidechain and motion reads (and writes) are the core's now (core-plugin-hosting.ts (6):
 * `panelBus.getSidechain` / `getMotion`); they replace Trial 1 r3's "never touched" answers.
 */

// ---------------------------------------------------------------------------------------------------------------
// S-536: plugin editor windows (core-plugin-editors.ts; the core serves the C++ editor wire)
// ---------------------------------------------------------------------------------------------------------------

/** The legacy host's failure of a window that did not open: ENGINE_ERROR (plugin-host-mixins/instrument.ts, track-fx.ts). */
function editorError(message: string, reason: string, name?: string): PluginError {
  return new PluginError('ENGINE_ERROR', message, { reason, ...(name !== undefined ? { plugin: name } : {}) });
}

/**
 * A track whose plugin windows this panel may open: one it owns (the legacy `assertOwned`). mgmt legacy check S4: the
 * refusal says why in a window's words: another panel owns the track, or no panel does (a converted or imported
 * package, a track an agent made), where the agent tools (`instrument_open_editor`, `fx_open_editor`) open it.
 */
function editorTrack(call: CoreHostCall, trackId: unknown): CoreTrack {
  const doc = docOrThrow();
  const id = typeof trackId === 'string' ? trackId : '';
  const place = id ? findCoreTrack(doc.project, id) : null;
  if (!place) throw new PluginError('NOT_OWNED', `Plugin "${call.pluginId}" does not own track "${id}"`, { pluginId: call.pluginId, trackId: id, reason: 'EDITOR_NOT_OWNED' });
  const owner = coreTrackOwner(place.track);
  if (owner === call.pluginId) return place.track;
  const why =
    owner !== null
      ? `this track belongs to another panel (${owner})`
      : 'no panel owns this track (it was made outside the panels), so its windows open from the agent or the CLI (instrument_open_editor, fx_open_editor)';
  throw new PluginError('NOT_OWNED', `Plugin "${call.pluginId}" can't open the plugin windows of "${place.track.name}": ${why}`, {
    pluginId: call.pluginId,
    trackId: id,
    reason: 'EDITOR_NOT_OWNED',
    ...(owner !== null ? { owner } : {}),
  });
}

/** The legacy `showInstrumentEditor`: an owned track's instrument window, with the C++ app's guard rule. */
const showInstrumentEditor: CoreHostHandler = async (call, [trackId]) => {
  const track = editorTrack(call, trackId);
  const { openCoreInstrumentEditor } = await import('./core-plugin-editors');
  const r = await openCoreInstrumentEditor(track);
  if (r.ok) return;
  if (r.code === 'NO_INSTRUMENT') throw new PluginError('PLUGIN_NOT_FOUND', 'No instrument plugin found on track', { trackId: track.id });
  // The first plugin is an effect, or nothing tells what it is: no instrument window (never the effect's, guarded).
  if (r.code === 'NOT_INSTRUMENT' || r.code === 'UNKNOWN_KIND') {
    throw new PluginError('PLUGIN_NOT_FOUND', r.error, { trackId: track.id, reason: r.code, ...(r.name !== undefined ? { plugin: r.name } : {}) });
  }
  throw editorError(`Failed to show editor: ${r.error}`, r.code, r.name);
};

/** The legacy `hideInstrumentEditor`: closes the owned track's instrument window; nothing for a track with none. */
const hideInstrumentEditor: CoreHostHandler = async (call, [trackId]) => {
  const track = editorTrack(call, trackId);
  const { closeCoreInstrumentEditor } = await import('./core-plugin-editors');
  await closeCoreInstrumentEditor(track);
};

/** The legacy `showTrackExternalFxEditor`: an owned track's external effect at its chain index. */
const showTrackExternalFxEditor: CoreHostHandler = async (call, [trackId, fxIndex]) => {
  const track = editorTrack(call, trackId);
  const { openCoreTrackFxEditor } = await import('./core-plugin-editors');
  const r = await openCoreTrackFxEditor(track, typeof fxIndex === 'number' ? fxIndex : Number.NaN);
  if (!r.ok) throw editorError(r.error, r.code, r.name);
};

/**
 * The legacy `showPanelBusFxEditor`: the panel's bus in the ACTIVE scene (legacy `panelBusAssertScene`), by
 * ownership (`corePanelBusOf`). Opening a window never engages a bus (S-572: loadPanelBusFx does), so a panel with no
 * bus there is told so.
 */
const showPanelBusFxEditor: CoreHostHandler = async (call, [sceneId, fxIndex]) => {
  const doc = docOrThrow();
  const id = sceneIdArg(sceneId);
  if (!call.activeSceneId) throw new PluginError('NO_ACTIVE_SCENE', 'No active scene selected.', { pluginId: call.pluginId });
  if (id !== call.activeSceneId) {
    throw new PluginError('NO_ACTIVE_SCENE', `Panel bus operations are scoped to the active scene (got ${id}, active ${call.activeSceneId})`);
  }
  const scene = findCoreScene(doc.project, id)?.scene;
  const found = scene ? corePanelBusOf(scene, call.pluginId) : { bus: null, ambiguous: false };
  if (found.ambiguous) {
    throw new PluginError('VALIDATION_ERROR', `showPanelBusFxEditor: the panel's tracks in scene "${id}" route to more than one bus`, { reason: 'PANEL_BUS_AMBIGUOUS', sceneId: id });
  }
  if (!found.bus) {
    // S4: "no bus" only when the scene has none; otherwise none of its buses is this panel's (by its own tracks).
    if (!scene || scene.buses.length === 0) throw editorError('Failed to open bus FX editor: the panel has no bus in this scene', 'NO_BUS');
    throw new PluginError('NOT_OWNED', `Failed to open bus FX editor: none of the buses in this scene belongs to this panel (none of its own tracks route to one)`, {
      pluginId: call.pluginId,
      sceneId: id,
      reason: 'BUS_NOT_OWNED',
    });
  }
  const { openCoreBusFxEditor } = await import('./core-plugin-editors');
  const r = await openCoreBusFxEditor(found.bus, typeof fxIndex === 'number' ? fxIndex : Number.NaN);
  if (!r.ok) throw editorError(`Failed to open bus FX editor: ${r.error}`, r.code, r.name);
};

const getSongLyrics: CoreHostHandler = async (call): Promise<SongLyrics | null> => {
  const { coreProjectArrangementId } = await import('./core-arrangement-doc');
  const which = coreProjectArrangementId();
  if (!which.ok) return null;
  const { readCoreSongLyrics } = await import('./core-song-lyrics');
  const r = await readCoreSongLyrics(which.arrangementId);
  assertSameProject(call, 'getSongLyrics');
  // Legacy: a failed read is null (the panel shows nothing written), never a throw.
  return r.ok ? r.data.doc : null;
};

/** The SDK's song lyric refusals (plugin-host-mixins/song-lyrics.ts `songLyricsReplyToPluginResult`), from a tool's. */
const LYRIC_WRITE_FAILURES: ReadonlySet<string> = new Set([
  'no-arrangement',
  'unknown-section',
  'invalid-patch',
  'too-long',
  'same-as-lines',
  'same-as-unknown',
  'same-as-other-scene',
  'same-as-cycle',
  'not-owned',
]);

/** A lyric write through the registry tool, as this plugin (the tool checks ownership first, no chorus rule). */
async function writeLyricsAsPlugin(call: CoreHostCall, write: () => Promise<OperationResult>): Promise<void> {
  const { runAsSongLyricsPluginWriter } = await import('./arranger/song-lyrics-service');
  try {
    await runAsSongLyricsPluginWriter({ pluginId: call.pluginId, projectId: call.projectRef }, write);
  } catch (err: unknown) {
    if (!(err instanceof PluginError)) throw err;
    const reason = typeof err.details?.reason === 'string' ? err.details.reason : undefined;
    if (reason === 'no_change') return;
    if (reason !== undefined && LYRIC_WRITE_FAILURES.has(reason)) {
      throw new PluginError(reason === 'not-owned' ? 'NOT_OWNED' : 'VALIDATION_ERROR', err.message, { reason });
    }
    throw err;
  }
}

const setSectionLyrics: CoreHostHandler = async (call, [instanceId, patch]) => {
  await writeLyricsAsPlugin(call, () => runTool(call, 'lyrics_set_section', { instanceId, patch }));
};

const setSongDescription: CoreHostHandler = async (call, [description]) => {
  await writeLyricsAsPlugin(call, () => runTool(call, 'lyrics_set_description', { description }));
};

// ---------------------------------------------------------------------------------------------------------------
// S-578: track freeze (core-track-freeze.ts: one render, ONE track.freezeSwap / track.unfreezeSwap, the record in
// the document; nothing in the music DB)
// ---------------------------------------------------------------------------------------------------------------

/** A freeze failure as the SDK's error (the legacy mixin's: ENGINE_ERROR with the service's words). */
async function freezeCall<R>(fn: () => Promise<R>): Promise<R> {
  try {
    return await fn();
  } catch (err: unknown) {
    if (err instanceof PluginError) throw err;
    throw new PluginError('ENGINE_ERROR', err instanceof Error ? err.message : String(err));
  }
}

async function emitFreezeEvent(
  type: 'track:frozen' | 'track:unfrozen',
  payload: { trackId: string; rendered?: boolean },
  actor: Actor | undefined
): Promise<void> {
  try {
    const [{ DomainEventBus }, { makeDomainEvent }, { runUserIntent, userEventOptions }] = await Promise.all([
      import('./domain-event-bus'),
      import('../../shared/types/domain-events'),
      import('./user-intent'),
    ]);
    // A freeze is a user action: the emit rides the enclosing intent (pluginHost:invoke's, a tool's or a ui.* command's)
    // and only opens its own, as the panel's actor, when there is none (the core-project-session emitSwitched pattern).
    await runUserIntent(
      type,
      { trackId: payload.trackId },
      () => {
        DomainEventBus.getInstance().emit(
          type === 'track:frozen'
            ? makeDomainEvent('track:frozen', { trackId: payload.trackId, rendered: payload.rendered === true }, userEventOptions())
            : makeDomainEvent('track:unfrozen', { trackId: payload.trackId }, userEventOptions())
        );
      },
      actor ? { actor } : undefined
    );
  } catch {
    /* observers are best-effort */
  }
}

/** The panel's actor, unless the call rides a gateway command (which keeps the agent's). */
function freezeActor(call: CoreHostCall): Actor | undefined {
  return getCurrentExecuteContext() !== undefined ? undefined : corePanelActor(call.pluginId);
}

const getTrackFreezeState: CoreHostHandler = async (call, [trackId]) => {
  const { track } = ownedTrack(call, trackId);
  const { coreTrackFreezeState } = await import('./core-track-freeze');
  return freezeCall(() => coreTrackFreezeState(track.id));
};

const freezeTrack: CoreHostHandler = async (call, [trackId, options]) => {
  const { track } = ownedTrack(call, trackId);
  assertSameProject(call, 'freezeTrack');
  const force = isRecord(options) && options.force === true;
  const [{ freezeTrackByEngineId }, { inFreezeWrite }] = await Promise.all([import('./track-freeze-service'), import('./core-track-freeze')]);
  const { state, rendered, warnings } = await freezeCall(() => inFreezeWrite(() => freezeTrackByEngineId(track.id, { force }), freezeActor(call)));
  await emitFreezeEvent('track:frozen', { trackId: track.id, rendered }, freezeActor(call));
  // The state has no place for what the render named: the musician is told in a toast.
  if (warnings && warnings.length > 0) {
    const [{ toast }, { warningWords }] = await Promise.all([import('../toast-helper'), import('./core-scene-export')]);
    toast.warning('Track frozen', warningWords(warnings), 12_000);
  }
  return state;
};

const unfreezeTrack: CoreHostHandler = async (call, [trackId]) => {
  const { track } = ownedTrack(call, trackId);
  assertSameProject(call, 'unfreezeTrack');
  const [{ unfreezeTrackByEngineId }, { inFreezeWrite }] = await Promise.all([import('./track-freeze-service'), import('./core-track-freeze')]);
  const state = await freezeCall(() => inFreezeWrite(() => unfreezeTrackByEngineId(track.id), freezeActor(call)));
  await emitFreezeEvent('track:unfrozen', { trackId: track.id }, freezeActor(call));
  return state;
};

// ---------------------------------------------------------------------------------------------------------------
// The table and the dispatch
// ---------------------------------------------------------------------------------------------------------------

export const CORE_HOST_HANDLERS: Readonly<Record<string, CoreHostHandler>> = {
  getProjectId,
  getSceneList,
  getSceneName,
  getSceneKey,
  getMusicalContext,
  getPluginTracks,
  reorderTracks,
  adoptSceneTracks,
  getTrackInfo,
  getTrackPlugins,
  isAnySoloActive,
  getTrackLevels,
  getPanelBusLevels,
  setTrackMute,
  setTrackSolo,
  setTrackVolume,
  setTrackPan,
  setTrackName,
  deleteTrack,
  readMidiNotes,
  // J2 (S-871): the panels' import readers and Import button, and composeScene (core-track-import.ts for the lists)
  readImportableTrackMidi,
  importTrack,
  composeScene,
  ...CORE_TRACK_IMPORT_HOST_HANDLERS,
  writeMidiClip,
  clearMidi,
  getSceneData,
  setSceneData,
  deleteSceneData,
  getAllSceneData,
  getProjectData,
  setProjectData,
  getArrangementOutline,
  getPanelBusState,
  getSongLyrics,
  setSectionLyrics,
  setSongDescription,
  showInstrumentEditor,
  hideInstrumentEditor,
  showTrackExternalFxEditor,
  showPanelBusFxEditor,
  // S-578: track freeze
  getTrackFreezeState,
  freezeTrack,
  unfreezeTrack,
  // Plugin hosting (core-plugin-hosting.ts); its call is this module's (CoreHostCall carries every field it reads).
  ...CORE_HOSTING_HANDLERS,
  // S-577: sample tracks, audio clips and the preview (core-sample-tracks.ts)
  ...CORE_SAMPLE_HANDLERS,
  // J9 (S-871): the text2voice panel's vocal line render (core-vocal-render.ts: the same render, a machine-level folder)
  ...CORE_VOCAL_RENDER_HANDLERS,
  // J8 (S-871): a track's onsets over the core bounce (core-track-onsets.ts)
  ...CORE_TRACK_ONSET_HANDLERS,
  // J7 (S-871): the stems panel's texture (Lyria, machine-level files) and split (the splitter, one undo step) (core-stems.ts)
  ...CORE_STEMS_HOST_HANDLERS,
  // S-637: the audio-clip edits (offset, cue points, raw file, trim window and commit, replace; core-audio-clip-edit.ts)
  ...CORE_AUDIO_CLIP_HANDLERS,
  // S-592: the Animate panel (core-animate.ts: the core's Motion, Ducker and volume lane; the specs in the document)
  ...CORE_ANIMATE_HANDLERS,
  ...CORE_BUS_DUCK_HANDLERS,
  // S-638 (D-499): a track's bounce, the panel's MIDI bundle and a track's volume lane (core-export-host.ts)
  ...CORE_EXPORT_HOST_HANDLERS,
  // S-642 (D-499): a panel's deck Play / Stop (the buttons' paths, deck B included) and the transport read (core-deck-host.ts)
  ...CORE_DECK_HOST_HANDLERS,
  // S-631 (D-497): setSynthParameters over the core's parameter wire (core-plugin-params.ts)
  ...CORE_PARAM_HOST_HANDLERS,
  // S-639 B7 (D-499): the transient pins of the document's alt groups (the typed pair); S-600's
  // getAltGroupPinStates (the empty map) is now the pins themselves; S-740: a panel's grouping and removal are served
  // (core-alt-group-host.ts)
  ...CORE_ALT_GROUP_HOST_HANDLERS,
  ...CORE_RECORDING_HOST_HANDLERS,
  ...CORE_RECORDING_CLIP_HOST_HANDLERS,
};

/**
 * Run a host method on the open core project: its core handler (`route`), or null when its legacy body runs as it
 * is (`as-is`). An `unsupported` method throws the refusal (the write gate refuses it before this; this is the
 * backstop for callers that skip the gate). A call whose project is no longer the open one is refused.
 */
export function dispatchCoreHostMethod(call: CoreHostCall, method: string, args: readonly unknown[]): Promise<unknown> | null {
  const cls = classifyHostMethodForCore(method);
  if (cls.core === 'as-is') return null;
  if (cls.core === 'unsupported') return Promise.reject(coreHostUnsupportedError(call.pluginId, method));
  const handler = CORE_HOST_HANDLERS[method] ?? (storeRecordingLab() ? CORE_STORE_RECORDING_HOST_HANDLERS[method] : undefined);
  if (!handler) return Promise.reject(coreHostUnsupportedError(call.pluginId, method, 'its core handler is missing'));
  if (getCurrentCoreProject()?.id !== call.projectRef) return Promise.reject(projectChangedError(method));
  return handler(call, args);
}
