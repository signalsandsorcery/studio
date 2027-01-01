/**
 * IPC Plugin Host Dispatcher
 *
 * Handles renderer → main PluginHost proxy calls.
 * Each call is dispatched to the correct PluginHostImpl by pluginId.
 */

import { assertCoreOperationCurrent } from './services/core-operation-guard';
import { randomUUID } from 'crypto';
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { PluginRegistry } from './services/plugin-registry';
import { PluginHostImpl } from './services/plugin-host-impl';
import type { UnsubscribeFn } from '../shared/types/plugin-sdk.types';
import { gateHostMethod, assertHostSceneAfterWait, projectKindKey } from './services/project-write-gate';
import { encodePluginErrorForIpc, PLUGIN_ERROR_IPC_KEY } from '../shared/plugin-error-ipc';
import { PluginError } from '../shared/types/plugin-sdk.types';
import { isLegacyDatabaseRetiredError } from '../music-engine/legacy-db-retirement';
import { pluginHostIntentHandler } from './services/user-intent';
import { HOST_METHOD_TOOL_MAP } from './tools/plugin-host-coverage-ledger';
import { isCoreProjectOpen, isCoreProjectOpening } from './services/core-project-state';
import { coreAppDataSendWaiting } from './services/core-app-data';
import { coreGestureGroup, type CoreFaderKind, coreQuietMeterAnswer, dispatchCoreHostMethod, projectChangedError, type CoreHostCall } from './services/core-host-methods';
import { coalesceFaderTick, endFaderDrag } from './services/core-fader-coalescer';
import { pageWrite } from './services/page-writes';
import { pageUndoStep } from './services/core-write-context';
import { getCurrentExecuteContext } from './services/execute-context';
import { classifyHostMethodForCore } from './services/plugin-host-core-classification';
import { generationStopped, runGeneration, stopGenerations } from './services/generations';
import { onHostCapabilitiesChanged } from './services/host-capabilities';
import { wirePanelBusStreamWindow } from './services/panel-bus-level-stream';
import { PanelNotActiveError } from './services/panel-not-active';

/** S-497 r2 (red team S2): one log line per (plugin, method, code) per this many ms. */
const HOST_FAILURE_LOG_INTERVAL_MS = 10_000;
const lastHostFailureLog = new Map<string, number>();
function shouldLogHostFailure(key: string): boolean {
  const now = Date.now();
  const last = lastHostFailureLog.get(key);
  if (last !== undefined && now - last < HOST_FAILURE_LOG_INTERVAL_MS) return false;
  if (lastHostFailureLog.size > 1000) lastHostFailureLog.clear();
  lastHostFailureLog.set(key, now);
  return true;
}

/** r3 (R7): a meter read while a core project is being opened (none adopted yet): its quiet answer, else undefined. */
function coreMeterWhileOpening(method: string): unknown {
  if (isCoreProjectOpen() || !isCoreProjectOpening()) return undefined;
  return coreQuietMeterAnswer(method);
}

/** S-497 r2 (red team S7): the fader methods whose ticks are coalesced on a core project, and their gesture kind. */
const CORE_FADER_METHODS: ReadonlyMap<string, CoreFaderKind> = new Map<string, CoreFaderKind>([
  ['setTrackVolume', 'vol'],
  ['setTrackPan', 'pan'],
  // The panel bus: its first argument is the scene. Without this a drag of these left one Undo step per tick.
  ['setPanelBusVolume', 'bus'],
  ['setPanelBusSidechain', 'duck'],
  ['setPanelBusMotion', 'motion'],
]);

/** What a panel stores of the musician's work as it goes, sliders aside; short writes, which Undo waits for (page-writes.ts). */
const STORING_METHODS: ReadonlySet<string> = new Set([
  'writeMidiClip', 'clearMidi', 'setSceneData', 'deleteSceneData', 'setProjectData', 'setAudioOffsetSamples', 'setTrackVolumeAutomation', 'setAnimation',
]);

type HostInvoke = (event: IpcMainInvokeEvent, pluginId: string, method: string, args: unknown[], activeSceneId?: string | null, undoStep?: unknown) => Promise<unknown>;
/** Runs a panel's call; the musician's next Undo waits for one that stores something. */
const noted = (invoke: HostInvoke): HostInvoke => (event, pluginId, method, ...rest) => {
  const answer = invoke(event, pluginId, method, ...rest);
  return CORE_FADER_METHODS.has(method) || STORING_METHODS.has(method) ? pageWrite(answer) : answer;
};

/**
 * What names one slider beyond its method and first argument, or null when the call is no slider tick. A Duck tick is
 * its amount for one preset, source and length, so choosing another preset is its own step; a Motion tick changes the
 * amount and nothing else.
 */
function sliderOf(method: string, args: unknown[]): string | null {
  if (method === 'setPanelBusSidechain') return JSON.stringify(args.slice(2));
  if (method === 'setPanelBusMotion') {
    const update = args[1];
    return typeof update === 'object' && update !== null && Object.keys(update).join() === 'amount' ? '' : null;
  }
  return '';
}

/** S-390: the PluginHost methods the coverage ledger classifies as mutating — a panel calling one is a user mutation. */
const MUTATING_HOST_METHODS: ReadonlySet<string> = new Set(
  Object.entries(HOST_METHOD_TOOL_MAP)
    .filter(([, mapping]) => mapping.kind === 'mutating')
    .map(([method]) => method)
);
export function isMutatingHostMethod(method: string): boolean {
  return MUTATING_HOST_METHODS.has(method);
}

/** Track active event subscriptions for cleanup */
const activeSubscriptions = new Map<string, UnsubscribeFn>();

/**
 * Renderer subscribers per `${pluginId}:${eventName}`. Main keeps ONE
 * forwarder per key (every renderer subscriber listens on the same channel),
 * so an unsubscribe may only tear the forwarder down when the LAST subscriber
 * leaves. Keyed removal on the first unsubscribe silently deafened every
 * other subscriber of that plugin+event — e.g. panel-core's onEngineReady
 * re-adoption going quiet when a sibling component unmounted (S-019).
 */
const subscriberCounts = new Map<string, number>();

/** Last scene ID dispatched to notifySceneChanged — ensures one notification per change */
let lastNotifiedSceneId: string | null | undefined = undefined;

/**
 * Methods on PluginHost that return a Promise and can be invoked via IPC.
 * Synchronous methods (getActiveSceneId, getDataDirectory, settings.*) need special handling.
 */
/** Host methods answered synchronously (exported for the core skill host's Proxy, S-639 B6). */
export const SYNC_METHODS: ReadonlySet<string> = new Set(['getActiveSceneId', 'getDataDirectory', 'getCliPaths']);
const VOID_EVENT_METHODS = new Set(['showToast', 'setProgress', 'setStatusMessage', 'logMetric']);

function getHostForPlugin(pluginId: string): PluginHostImpl {
  const registry = PluginRegistry.getInstance();
  const reg = registry.get(pluginId);
  if (!reg || !reg.host) {
    throw new PanelNotActiveError(pluginId);
  }
  return reg.host as PluginHostImpl;
}

/** S-639 B2b: a loaded panel's track limit (its manifest's `maxTracks`), or undefined when the panel is not loaded. */
export function panelMaxTracks(pluginId: string): number | undefined {
  try {
    const host = getHostForPlugin(pluginId);
    return typeof host._maxTracksPerPlugin === 'function' ? host._maxTracksPerPlugin() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * S-639 B2b re-review: a panel's meter gate for a scene (its createTrack gate): the loaded panel's own
 * `_assertSceneMeterSupported`; a panel that is not loaded is judged by its registered manifest's
 * `supportedTimeSignatures` (none: the 4/4 default) against the core scene's meter, with the same refusal.
 */
export async function assertPanelSceneMeter(pluginId: string, sceneId: string): Promise<void> {
  const reg = PluginRegistry.getInstance().get(pluginId);
  const host = reg?.host as PluginHostImpl | undefined;
  if (host && typeof host._assertSceneMeterSupported === 'function') {
    await host._assertSceneMeterSupported(sceneId);
    return;
  }
  const { coreSceneMeter } = await import('./services/core-musical-context');
  const meter = coreSceneMeter(sceneId);
  if (meter === null) return; // not in the document: the caller's scene check owns it
  const { DEFAULT_TIME_SIGNATURE, manifestSupportsMeter } = await import('../shared/utils/time-signature');
  const declared = (reg?.manifest as { supportedTimeSignatures?: string[] | '*' } | undefined)?.supportedTimeSignatures;
  if (!manifestSupportsMeter(declared, meter)) {
    const list = declared === undefined ? [DEFAULT_TIME_SIGNATURE] : declared;
    throw new PluginError(
      'TIME_SIGNATURE_UNSUPPORTED',
      `Plugin "${pluginId}" supports ${list === '*' ? 'all meters' : list.join(', ')} but this scene is in ${meter}. ` +
        `Content can be added in a supported scene, or the plugin's manifest can declare supportedTimeSignatures to opt in.`,
      { pluginId, sceneId, timeSignature: meter, supportedTimeSignatures: list }
    );
  }
}

/**
 * Per-pluginId invoke chain. By default, each `pluginHost:invoke` queues
 * behind the previous call to the same plugin so the prelude
 * (`_setActiveSceneId`, `notifySceneChanged` dispatch, lazy project bind)
 * AND the user method body run serialized — concurrent same-plugin calls
 * can't see the host's `_activeSceneId` flip underneath them. Different
 * plugins still run concurrently.
 *
 * Without this, two near-simultaneous calls reading `this._activeSceneId`
 * (e.g. an `adoptSceneTracks` for the current scene racing with an
 * `adoptSceneTracks` for the old scene from a stale renderer effect)
 * clobber each other's `ownedTrackIds`. The bug shows up as tracks from
 * one scene appearing in another scene's panel.
 *
 * Methods in {@link UNLOCKED_METHODS} bypass the user-body portion of the
 * lock — they hold the lock only for the prelude and then run unlocked.
 * Those methods must NOT read or write any per-call host state
 * (`_activeSceneId`, `_projectId`, `ownedTrackIds`, etc.); see the set
 * definition for the reasoning per method.
 */
const pluginInvokeChains = new Map<string, Promise<unknown>>();

/**
 * Methods that bypass the user-body lock. They still serialize their
 * prelude with the rest of the queue, but their bodies run concurrently
 * with other in-flight methods on the same plugin. ONLY add a method
 * here if it does not touch shared host state.
 *
 * - `generateWithLLM` (`plugin-host-impl.ts:2884`): pure LLM proxy via
 *   `LLMService.getInstance().generate(...)`. No host state read/write.
 *   Slow (network round-trip) — gating "+ Add" behind it was the
 *   user-visible UX bug that motivated this allow-list.
 * - `generateWithLLMTools` (`plugin-host-impl.ts:2945`): same shape as
 *   `generateWithLLM`, also a pure LLM proxy.
 * - `classifyPresetCategory`: short LLM call, also stateless.
 * - `composeScene` (`plugin-host-impl.ts:2697`): ~60s body — N sequential
 *   LLM MIDI generations via `executeBulkAdd`. Reads `_activeSceneId`
 *   ONCE at entry via `assertActiveScene()` and threads the captured
 *   sceneId through the rest of the body, so per-call host state is
 *   snapshot-stable. Without unlocking, the synth panel's per-track
 *   reload (`SynthGeneratorPanel.tsx` `loadTracks(true)` →
 *   `adoptSceneTracks`/`getPluginTracks`) queued behind `composeScene`
 *   and didn't drain until composition finished — so the per-track
 *   loading bars all cleared at once at the end instead of disappearing
 *   one-by-one as each track's MIDI completed.
 */
const UNLOCKED_METHODS = new Set([
  'generateWithLLM',
  'generateWithLLMTools',
  'classifyPresetCategory',
  'composeScene',
  // Full plugin directory re-walk (20-60s) — state-independent; must not hold
  // the per-plugin lock or the FX picker's "Rescan" freezes the panel.
  'rescanAvailableFx',
  // Legacy 15 Hz strip-meter poll (pre-2.70 SDK fallback). Read-only map
  // hit + engine read — taking the per-plugin lock queued every meter tick
  // behind long calls like generateWithLLM (2026-08-14 finding).
  'getPanelBusLevels',
  // Browser OAuth dance (SDK 3.7.0) — minutes-long by design (user signs in
  // externally). State-independent: reads only plugin secrets + the
  // oauth2-service flow registry, never _activeSceneId/ownedTrackIds. Holding
  // the per-plugin lock would freeze search/preview/Add for the whole login.
  'oauth2Authorize',
  // Large-file fetch to the plugin data dir (original-quality samples run
  // tens of MB). State-independent: capability gate + fetch + write only.
  'downloadFile',
  // S-395 (SDK 3.23.0): text from a user-pasted link — a consent prompt (up to
  // 120 s) plus a fetch (up to 20 s). State-independent: reads only the
  // manifest capabilities and the plugin id, never _activeSceneId /
  // _projectId / ownedTrackIds. Holding the per-plugin lock would freeze the
  // panel behind the prompt.
  'fetchUrlText',
  // NOT here: readTrackOnsets (S-411). A cold read is a bounce, so it queues
  // with the plugin's other heavy calls (exportTrackAudio) — mgmt's ruling.
]);

/**
 * S-221 (D-094): reads that touch NO per-call host state (`_activeSceneId`, `_projectId` — what the
 * prelude sets) and never write. They skip the plugin's chain entirely: no prelude, no queueing.
 * (An UNLOCKED method still waits for its prelude behind every earlier call — S-219 measured the
 * instrument panel's ~5.5k library-scan reads, its solo checks and its meters waiting 3–23 s behind
 * one adoptSceneTracks.)
 *
 * - `readTextFile` / `listAudioFiles` (`plugin-host-mixins/instrument.ts`): pure fs reads of a path
 *   the caller gives; no `this` state at all.
 * - `isAnySoloActive` (`plugin-host-impl.ts`): one engine track-list read.
 * - `getTrackLevels` (`plugin-host-mixins/host-services.ts`): one engine meter read, filtered by the
 *   ownership set in one synchronous pass; never writes. A read in the middle of an adoption is one
 *   meter frame missing the newest rows — the next poll has them.
 *
 * NOT here (they read the active scene via panelBusAssertScene, and getPanelBusState may write the
 * blob and realize routing): getPanelBusState / getPanelBusSidechain / getPanelBusMotion.
 */
export const LOCK_FREE_METHODS: ReadonlySet<string> = new Set([
  'readTextFile',
  'listAudioFiles',
  'isAnySoloActive',
  'getTrackLevels',
  // S-223 / 2B: the instrument pack scan (instrument-library-scan.ts) — a root in, a scan out.
  'scanInstrumentLibrary',
  // S-238 (10-04): the ❄ badge probe — a read of the PERSISTED freeze state (track_freezes rows; a
  // freeze in progress writes its row at the end, so a read sees before or after, never half). It
  // queued ~2 s per row behind each panel's adoption at project load.
  'getTrackFreezeState',
]);

let lastUndoStep: string | undefined;

/**
 * A panel's setting is answered before it is sent, and one that was just saved waits half a second for its turn. Sent
 * within the next step it would cut that one in two, and one Undo would take back only the end of it.
 */
async function endLastUndoStep(step: string | undefined): Promise<void> {
  if (step === undefined || step === lastUndoStep) return;
  lastUndoStep = step;
  if (isCoreProjectOpen()) await coreAppDataSendWaiting();
}

/** What asks the AI service for something: it can be stopped while it runs (generations.ts). */
const GENERATING_METHODS: ReadonlySet<string> = new Set(['generateWithLLM', 'generateWithLLMTools', 'generateAudioTexture']);

/**
 * Wall-clock floor (ms) for logging a `pluginHost:invoke`.
 *
 * Generation is a long chain of individually-small host calls (a 5-voice
 * ensemble runs ~35-40 of them: clip writes, role/mute, per-voice
 * `shufflePreset`, scene-data writes), and every one of them queues on the
 * per-plugin chain AND on the engine's single message thread. Logging
 * only the slow ones turns "generation feels slow" into an attributable
 * breakdown without reintroducing per-call spam.
 */
const SLOW_INVOKE_MS = 750;

function logSlowInvoke(pluginId: string, method: string, durationMs: number): void {
  if (durationMs < SLOW_INVOKE_MS) return;
  console.log('[PluginHostIPC] slow invoke', {
    plugin: pluginId,
    method,
    duration_ms: durationMs,
    // Unlocked methods overlap; the rest queue behind their plugin's chain,
    // so a slow one here may be wait time rather than work time.
    serialized: !UNLOCKED_METHODS.has(method) && !LOCK_FREE_METHODS.has(method),
  });
}

function withPluginLock<T>(pluginId: string, fn: () => Promise<T>): Promise<T> {
  const previous = pluginInvokeChains.get(pluginId) ?? Promise.resolve();
  // Swallow `previous`'s rejection inside the chain so a single failing
  // call doesn't poison every queued call behind it. The cleanup runs
  // inside the same promise so we don't leak an extra `.finally` chain
  // that would surface a rejection as `unhandledRejection`.
  const next: Promise<T> = previous.catch(() => undefined).then(async () => {
    try {
      return await fn();
    } finally {
      if (pluginInvokeChains.get(pluginId) === next) {
        pluginInvokeChains.delete(pluginId);
      }
    }
  });
  pluginInvokeChains.set(pluginId, next);
  return next;
}

/**
 * S-238 item 4(ii) (10-04): a panel asks `adoptSceneTracks` several times in a row at project load
 * (3–6× per plugin on 10-04), each a full adoption queued on the plugin's chain. An ask for the same
 * plugin, scene and args JOINS one that is still waiting — but only while that one is the last thing
 * queued (nothing asked in between) and has not started: it then starts after both asks were made, so
 * its answer is as fresh as either would have been. A running adoption is never joined (it may have
 * read the tracks before the newest change).
 */
const waitingAdoptions = new Map<string, WaitingAdoption>();

/**
 * S-254 (S-256 §2): a waiting adoption's target can move. An ask for ANOTHER scene (same args) while one
 * waits — the panels' A→B→A→B after a switch — retargets it instead of queuing one more: only the
 * latest scene runs, and every asker gets that answer. Only between renderer asks (a string scene on
 * both): a system caller that leaves the scene untouched (undefined) never retargets or is retargeted.
 */
interface WaitingAdoption {
  key: string | null;
  /** S-497 r2: the project kind key the asks started on (a join never crosses projects). */
  kindAtStart: string;
  promise: Promise<unknown>;
  activeSceneId: string | null | undefined;
  args: unknown[];
  argsKey: string | null;
}

function adoptionKey(activeSceneId: string | null | undefined, args: unknown[], kindAtStart: string): string | null {
  try {
    return `${kindAtStart}\u0000${String(activeSceneId)}\u0000${JSON.stringify(args ?? [])}`;
  } catch {
    return null; // args that don't serialize: never joined
  }
}

function argsKeyOf(args: unknown[]): string | null {
  try {
    return JSON.stringify(args ?? []);
  } catch {
    return null;
  }
}

function invokeAdoptionCoalesced(pluginId: string, args: unknown[], activeSceneId: string | null | undefined, kindAtStart: string): Promise<unknown> {
  const key = adoptionKey(activeSceneId, args, kindAtStart);
  const waiting = waitingAdoptions.get(pluginId);
  if (waiting && pluginInvokeChains.get(pluginId) === waiting.promise) {
    if (key !== null && waiting.key === key) {
      console.log(`[PluginHostIPC] adoptSceneTracks (${pluginId}, scene ${String(activeSceneId)}): joined the one already waiting`);
      return waiting.promise;
    }
    const argsKey = argsKeyOf(args);
    if (
      typeof activeSceneId === 'string' &&
      typeof waiting.activeSceneId === 'string' &&
      argsKey !== null &&
      argsKey === waiting.argsKey &&
      waiting.kindAtStart === kindAtStart
    ) {
      console.log(
        `[PluginHostIPC] adoptSceneTracks (${pluginId}): the waiting adoption for scene ${waiting.activeSceneId} now adopts ${activeSceneId} (latest target)`
      );
      waiting.activeSceneId = activeSceneId;
      waiting.key = adoptionKey(activeSceneId, args, kindAtStart);
      return waiting.promise;
    }
  }
  const entry: WaitingAdoption = { key, kindAtStart, promise: Promise.resolve(), activeSceneId, args, argsKey: argsKeyOf(args) };
  entry.promise = withPluginLock(pluginId, async () => {
    // Started: from here a new ask queues its own run (and can't move this one's target).
    if (waitingAdoptions.get(pluginId) === entry) waitingAdoptions.delete(pluginId);
    const host = await runPrelude(pluginId, entry.activeSceneId);
    return dispatchHostMethod(host, pluginId, 'adoptSceneTracks', entry.args, entry.kindAtStart);
  });
  waitingAdoptions.set(pluginId, entry);
  return entry.promise;
}

async function runPrelude(
  pluginId: string,
  activeSceneId: string | null | undefined
): Promise<PluginHostImpl> {
  const host = getHostForPlugin(pluginId);

  // Sync scene ID from renderer on every call
  if (activeSceneId !== undefined) {
    host._setActiveSceneId(activeSceneId);

    // Notify all active plugins' onSceneChanged() lifecycle hook (once per distinct change)
    if (activeSceneId !== lastNotifiedSceneId) {
      lastNotifiedSceneId = activeSceneId;
      PluginRegistry.getInstance().notifySceneChanged(activeSceneId).catch((err: unknown) => {
        console.warn('[PluginHostIPC] notifySceneChanged error:', err);
      });
    }
  }

  // Lazy-bind project: if no dataService yet, resolve from projectBindingService.
  // S-372: resolveBoundProject() answers in the bind window too (the DB's bound row before main's cache
  // is set, as binding:getState reports it) — a panel's first reads after a restart (getPanelBusState /
  // Sidechain / Motion) failed NO_ACTIVE_SCENE "No project is bound" there.
  try {
    const { projectBindingService } = await import('../music-engine/services/project-binding-service');
    const currentProject = projectBindingService.resolveBoundProject();
    if (currentProject?.id) {
      host._setProjectId(currentProject.id);
    }
  } catch {
    // projectBindingService not ready yet — dataService stays null
  }

  return host;
}

/**
 * S-497 (L5 S5): on a core project a `route` method runs its core handler (reads: the document store; writes:
 * intents) instead of the host's legacy body; an `as-is` method runs its body unchanged.
 *
 * r2 (red team S1): `kindAtStart` is the project kind key (`legacy` or the core project's id) taken when the invoke
 * ENTERED, before the gate and the plugin's chain. A call that dispatches after the open project changed (it queued
 * behind the plugin's earlier calls while another project opened) is refused and never runs. With no core project
 * ever open the key is always `legacy`, so this is `dispatchUserMethod`, exactly (the legacy pin). `drag` is a
 * coalesced fader's drag number (its D26 gesture); `step` is the undo step the page named, which goes before it.
 */
function dispatchHostMethod(host: PluginHostImpl, pluginId: string, method: string, args: unknown[], kindAtStart: string, drag?: number, step?: string): unknown {
  const dispatch = (): unknown => dispatchOnce(host, pluginId, method, args, kindAtStart, drag, step);
  if (!GENERATING_METHODS.has(method)) return dispatch();
  const { generationId, trackId } = (args[1] ?? {}) as { generationId?: unknown; trackId?: unknown };
  return runGeneration({
    id: typeof generationId === 'string' ? generationId : randomUUID(), pluginId, method,
    ...(typeof trackId === 'string' ? { trackId } : {}),
  }, async () => dispatch());
}

/** What the host answers when no project is open, in each of its wordings. A refusal with a reason of its own keeps it. */
function askedWithoutProject(error: unknown): boolean {
  if (isLegacyDatabaseRetiredError(error)) return true;
  const { code, message = '', details } = (error ?? {}) as { code?: unknown; message?: string; details?: { reason?: unknown } };
  if (details?.reason !== undefined) return false;
  return code === 'NO_PROJECT' || message.startsWith('NO_PROJECT') || (code === 'NO_ACTIVE_SCENE' && message.startsWith('No project is bound'));
}

function dispatchOnce(host: PluginHostImpl, pluginId: string, method: string, args: unknown[], kindAtStart: string, drag?: number, step?: string): unknown {
  assertCoreOperationCurrent();
  // An `as-is` method touches no project data (plugin-host-core-classification.ts), so it runs whichever project is open.
  if (projectKindKey() !== kindAtStart && classifyHostMethodForCore(method).core !== 'as-is') {
    return Promise.reject(projectChangedError(`${pluginId}.${method}`));
  }
  if (isCoreProjectOpen()) {
    const activeSceneId = typeof host.getActiveSceneId === 'function' ? host.getActiveSceneId() : null;
    const fader = CORE_FADER_METHODS.get(method);
    const gesture = step !== undefined ? step : fader !== undefined && drag !== undefined && typeof args[0] === 'string' ? coreGestureGroup(fader, args[0], drag) : undefined;
    const call: CoreHostCall = {
      pluginId,
      activeSceneId,
      projectRef: kindAtStart,
      ...(gesture !== undefined ? { gesture } : {}),
      ...(typeof host._maxTracksPerPlugin === 'function' ? { maxTracks: host._maxTracksPerPlugin() } : {}),
      ...(typeof host._generatorTypeOf === 'function' ? { generatorType: host._generatorTypeOf() } : {}),
      ...(typeof host._assertCapability === 'function' ? {
        assertCapability: (name: 'crossTrackAutomation' | 'requiresSurgeXT'): void => host._assertCapability(name),
        assertAudioCapture: (): void => host._assertCapability('audioCapture'),
      } : {}),
      assertSceneMeter: (sceneId: string | null): Promise<void> =>
        typeof host._assertSceneMeterSupported === 'function' ? host._assertSceneMeterSupported(sceneId) : Promise.resolve(),
    };
    const routed = dispatchCoreHostMethod(call, method, args);
    if (routed !== null) return routed;
  }
  return dispatchUserMethod(host, method, args);
}

/**
 * S-497 r2 (red team S7): on a core project a fader tick joins its lane (core-fader-coalescer.ts): only the latest
 * value per ~30 ms is sent, on the plugin's chain, with the drag's gesture. Null when the call is not a fader tick
 * on a core project (it then takes its usual path).
 */
function coreFaderKey(pluginId: string, method: string, args: unknown[]): string | null {
  if (!isCoreProjectOpen() || !CORE_FADER_METHODS.has(method) || typeof args[0] !== 'string') return null;
  const slider = sliderOf(method, args);
  if (slider === null) return null;
  return `${pluginId}\u0000${method}\u0000${args[0]}${slider === '' ? '' : `\u0000${slider}`}`;
}

function coalescedFaderTick(pluginId: string, method: string, args: unknown[], activeSceneId: string | null | undefined, kindAtStart: string, undoStep?: string): Promise<unknown> | null {
  const fader = coreFaderKey(pluginId, method, args);
  if (fader === null) return null;
  // r3 (R1): the caller context names the lane (an agent's ui.* command vs the person at the panel).
  const context = getCurrentExecuteContext()?.intentId ?? 'panel';
  return coalesceFaderTick(fader, context, args, (latest: unknown[], drag: number, step?: string): Promise<unknown> =>
    withPluginLock(pluginId, async () => {
      const host = await runPrelude(pluginId, activeSceneId);
      return dispatchHostMethod(host, pluginId, method, latest, kindAtStart, drag, step);
    }), undoStep
  );
}

function dispatchUserMethod(
  host: PluginHostImpl,
  method: string,
  args: unknown[]
): unknown {
  // Handle settings sub-methods
  if (method === 'settings.get') {
    return host.settings.get(args[0] as string, args[1]);
  }
  if (method === 'settings.set') {
    host.settings.set(args[0] as string, args[1]);
    return undefined;
  }
  if (method === 'settings.getAll') {
    return host.settings.getAll();
  }

  // Handle synchronous methods
  if (SYNC_METHODS.has(method)) {
    const fn = (host as unknown as Record<string, (...a: unknown[]) => unknown>)[method];
    if (typeof fn !== 'function') {
      throw new Error(`Unknown PluginHost method: ${method}`);
    }
    return fn.call(host, ...args);
  }

  // Handle void/fire-and-forget methods
  if (VOID_EVENT_METHODS.has(method)) {
    const fn = (host as unknown as Record<string, (...a: unknown[]) => unknown>)[method];
    if (typeof fn !== 'function') {
      throw new Error(`Unknown PluginHost method: ${method}`);
    }
    fn.call(host, ...args);
    return undefined;
  }

  // Handle async methods
  const fn = (host as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method];
  if (typeof fn !== 'function') {
    throw new Error(`Unknown PluginHost method: ${method}`);
  }
  return fn.call(host, ...args);
}

/**
 * Invoke a PluginHost method through the SAME per-plugin serialized chain +
 * prelude the renderer IPC path uses. This is the agent-tool entry point
 * (bus-tools.ts and future panel-parity tools): agents and panels never race
 * each other's host calls, and both surfaces execute the identical host
 * methods — the UI/agent-parity rule enforced at the callsite level.
 */
export async function invokePluginHostMethod(
  pluginId: string,
  method: string,
  args: unknown[],
  // `undefined` (unlike null) leaves the host's active scene untouched — the
  // runPrelude contract. System callers acting on a BACKGROUND scene (e.g.
  // sidechain-refresh-service) pass undefined so they never repoint the
  // panel's scene context or fire onSceneChanged.
  activeSceneId: string | null | undefined,
  // S-639 B6 red team M1: `unlockedSlowMethods` gives the renderer handler's lock rule (LOCK_FREE_METHODS: no
  // prelude, no chain; UNLOCKED_METHODS: only the prelude on the chain), so a panel skill's 10-30 s generateWithLLM
  // does not hold the panel's chain. Absent: every method on the chain, exactly as before.
  opts?: { unlockedSlowMethods?: boolean }
): Promise<unknown> {
  // S-497 r2: the project the call started on (red team S1).
  const kindAtStart = projectKindKey();
  // r3 (R7): meter reads while a core project opens answer silence.
  const quiet = coreMeterWhileOpening(method);
  if (quiet !== undefined) return quiet;
  // S-242: a project write waits out an in-flight project transition (before the plugin's chain, so it holds
  // nothing up while it waits).
  if ((await gateHostMethod(pluginId, method)) && typeof activeSceneId === 'string') {
    await assertHostSceneAfterWait(method, activeSceneId, `${pluginId}.${method}`);
  }
  // r3 (R4): the agent/system door is a programmatic set, never a drag tick: it is sent as it is (its own undo step)
  // and ends the fader's current drag, so the panel's next tick starts a new gesture.
  const fader = coreFaderKey(pluginId, method, args);
  if (fader !== null) endFaderDrag(fader);
  if (opts?.unlockedSlowMethods === true && LOCK_FREE_METHODS.has(method)) {
    assertCoreOperationCurrent();
    return dispatchHostMethod(getHostForPlugin(pluginId), pluginId, method, args, kindAtStart);
  }
  if (opts?.unlockedSlowMethods === true && UNLOCKED_METHODS.has(method)) {
    const host = await withPluginLock(pluginId, async () => {
      assertCoreOperationCurrent();
      return runPrelude(pluginId, activeSceneId);
    });
    assertCoreOperationCurrent();
    return dispatchHostMethod(host, pluginId, method, args, kindAtStart);
  }
  return withPluginLock(pluginId, async () => {
    assertCoreOperationCurrent();
    const host = await runPrelude(pluginId, activeSceneId);
    return dispatchHostMethod(host, pluginId, method, args, kindAtStart);
  });
}

/**
 * Register IPC handlers for the PluginHost proxy.
 * Call once during app startup.
 */
export function registerPluginHostHandlers(getMainWindow: () => BrowserWindow | null): void {
  // S-522: the host capability snapshot follows every change of the bound project.
  void import('./services/host-capabilities').then((m) => m.installHostCapabilityTriggers()).catch((err: unknown) => {
    console.warn('[PluginHostIPC] host capability triggers not installed:', err instanceof Error ? err.message : err);
  });
  // ─── Method invocation ────────────────────────────────────────────
  // S-390: the panel's mutating host methods (the PluginHost coverage ledger's) each open a user intent.
  ipcMain.handle(
    'pluginHost:invoke',
    // r3 (R5): on a core project a fader tick opens no user intent of its own: a superseded value was never sent, so
    // only the coalesced send is recorded (by the registry, under the core project's ref).
    pluginHostIntentHandler((m: string): boolean => isMutatingHostMethod(m) && !(isCoreProjectOpen() && CORE_FADER_METHODS.has(m)), noted(async (_event, pluginId, method, args, activeSceneId, undoStep) => {
      const startedAt = Date.now();
      // S-497 r2: the project the call started on (red team S1).
      const kindAtStart = projectKindKey();
      // r3 (R7): meter reads while a core project opens answer silence, never a refusal.
      const quiet = coreMeterWhileOpening(method);
      if (quiet !== undefined) return quiet;
      // The step the page named for this call; one of another shape is refused before anything runs.
      const step = pageUndoStep(undoStep);
      try {
        // S-242: a project write waits out an in-flight project transition (open / create / bind), then runs
        // against the project it left bound — never in the outgoing one. Reads go straight through.
        if ((await gateHostMethod(pluginId, method)) && typeof activeSceneId === 'string') {
          await assertHostSceneAfterWait(method, activeSceneId, `${pluginId}.${method}`);
        }
        if (LOCK_FREE_METHODS.has(method)) {
          // S-221: no prelude, no chain — it never waits behind (or holds up) this plugin's calls.
          return await dispatchHostMethod(getHostForPlugin(pluginId), pluginId, method, args, kindAtStart);
        }
        if (UNLOCKED_METHODS.has(method)) {
          // Slow, state-independent method: serialize only its prelude so
          // its body can overlap with other in-flight methods on the same
          // plugin. This is what keeps "+ Add" from queuing behind a long
          // generateWithLLM call.
          const host = await withPluginLock(pluginId, () => runPrelude(pluginId, activeSceneId));
          return await dispatchHostMethod(host, pluginId, method, args, kindAtStart);
        }

        if (method === 'adoptSceneTracks') {
          return await invokeAdoptionCoalesced(pluginId, args, activeSceneId, kindAtStart);
        }
        const fader = coalescedFaderTick(pluginId, method, args, activeSceneId, kindAtStart, step);
        if (fader) return await fader;
        // Default path: prelude + user method body both serialized so the
        // host's `_activeSceneId` cannot be mutated by a sibling call while
        // this method's body reads it (e.g. inside `adoptSceneTracks`).
        return await withPluginLock(pluginId, async () => {
          await endLastUndoStep(step);
          const host = await runPrelude(pluginId, activeSceneId);
          return dispatchHostMethod(host, pluginId, method, args, kindAtStart, undefined, step);
        });
      } catch (error: unknown) {
        // S-349: Electron passes only an Error's message across invoke, so a PluginError's code and details
        // never reached the plugin. A PluginError is answered as an envelope the renderer host turns back into
        // the SDK's PluginError; anything else rejects as before.
        // A panel that asks once more while its project closes is told so, and nothing went wrong that a log should hold.
        const closed = !isCoreProjectOpen() && askedWithoutProject(error);
        const envelope = encodePluginErrorForIpc(closed ? new PluginError('NO_PROJECT', 'No project is open.') : error);
        if (!envelope) throw error;
        if (closed) return envelope;
        const { code, message } = envelope[PLUGIN_ERROR_IPC_KEY];
        // S-497 r2 (red team S2), r3 (R6): on a core project a refusal repeated for the same (plugin, method, code,
        // track) is logged once per 10 s, not per poll; on legacy projects every failure is logged as before.
        const track = typeof args?.[0] === 'string' ? args[0] : '';
        if (!isCoreProjectOpen() || shouldLogHostFailure(`${pluginId}\u0000${method}\u0000${code}\u0000${track}`)) {
          console.warn(`[PluginHost] ${pluginId}.${method} failed: ${code}: ${message}`);
        }
        // Trial 1 r3: a refused panel-bus knob on a core project says so once (rate-limited), instead of nothing.
        if (isCoreProjectOpen() && code === 'NOT_IMPLEMENTED') {
          const { coreUnsupportedToastFor } = await import('./services/core-unsupported-toast');
          const t = coreUnsupportedToastFor(method);
          if (t) void import('./toast-helper').then(({ showToast }) => showToast(t)).catch(() => undefined);
        }
        return envelope;
      } finally {
        logSlowInvoke(pluginId, method, Date.now() - startedAt);
      }
    }))
  );

  // A panel stopped waiting for what it generates: the request to the AI service is cut off too.
  ipcMain.handle('pluginHost:stopGeneration', (_event, pluginId: string, generationId: string): boolean =>
    stopGenerations((one) => one.id === generationId && one.pluginId === pluginId, (one) => generationStopped('Generating was stopped.', 'STOPPED', one.trackId)).length > 0);

  // ─── Event subscription ───────────────────────────────────────────
  ipcMain.handle(
    'pluginHost:subscribe',
    async (_event, pluginId: string, eventName: string): Promise<void> => {
      const subKey = `${pluginId}:${eventName}`;

      // Clean up existing subscription. Nothing below may wait: an unsubscribe that arrived meanwhile would be lost.
      const existing = activeSubscriptions.get(subKey);
      if (existing) {
        existing();
        activeSubscriptions.delete(subKey);
      }

      const host = getHostForPlugin(pluginId);
      const channel = `pluginHost:event:${pluginId}:${eventName}`;
      const mainWindow = getMainWindow();

      if (!mainWindow) return;

      let unsub: UnsubscribeFn;

      if (eventName === 'trackStateChange') {
        unsub = host.onTrackStateChange((trackId, state) => {
          try {
            mainWindow.webContents.send(channel, trackId, state);
          } catch {
            // Window may have been destroyed
          }
        });
      } else if (eventName === 'transportEvent') {
        unsub = host.onTransportEvent((event) => {
          try {
            mainWindow.webContents.send(channel, event);
          } catch {
            // Window may have been destroyed
          }
        });
      } else if (eventName === 'sceneChange') {
        unsub = host.onSceneChange((sceneId) => {
          try {
            mainWindow.webContents.send(channel, sceneId);
          } catch {
            // Window may have been destroyed
          }
        });
      } else if (eventName === 'deckBoundary') {
        unsub = host.onDeckBoundary((event) => {
          try {
            mainWindow.webContents.send(channel, event);
          } catch {
            // Window may have been destroyed
          }
        });
      } else if (eventName === 'composeProgress') {
        console.log(`[PluginHostIPC] Subscribing to composeProgress for ${pluginId}, channel=${channel}`);
        unsub = host.onComposeProgress((event) => {
          try {
            console.log(`[PluginHostIPC] Sending composeProgress: phase=${event.phase}, placeholders=${event.placeholders?.length ?? 'none'}`);
            mainWindow.webContents.send(channel, event);
          } catch {
            // Window may have been destroyed
          }
        });
      } else if (eventName === 'songLyricsChanged') {
        // S-406 (SDK 3.24.0): the song lyric document after any writer; (null) after a switch to a project without one.
        unsub = host.onSongLyricsChanged((doc, change) => {
          try {
            mainWindow.webContents.send(channel, doc, change);
          } catch {
            // Window may have been destroyed
          }
        });
      } else if (eventName === 'engineReady') {
        unsub = host.onEngineReady(() => {
          try {
            mainWindow.webContents.send(channel);
          } catch {
            // Window may have been destroyed
          }
        });
      } else if (eventName === 'recordingChunkFinalized') {
        unsub = host.onRecordingChunkFinalized((event) => {
          try {
            mainWindow.webContents.send(channel, event);
          } catch {
            // Window may have been destroyed
          }
        });
      } else if (eventName === 'recordingEnded') {
        unsub = host.onRecordingEnded((event) => {
          try {
            mainWindow.webContents.send(channel, event);
          } catch {
            // Window may have been destroyed
          }
        });
      } else if (eventName === 'panelBusLevels') {
        // Engine-pushed strip meter stream (replaces the 15 Hz
        // getPanelBusLevels poll). Subscribing acquires one refcount on the
        // engine-side producer; wire the window so hide/minimize pauses it.
        wirePanelBusStreamWindow(mainWindow);
        unsub = host.onPanelBusLevels((updates) => {
          try {
            mainWindow.webContents.send(channel, updates);
          } catch {
            // Window may have been destroyed
          }
        });
      } else if (eventName === 'hostCapabilitiesChanged') {
        // S-522 (SDK 3.26.0): the capability snapshot after a change of the bound project (open, close, switch, a
        // core project opening or adopted).
        unsub = onHostCapabilitiesChanged((caps) => {
          try {
            mainWindow.webContents.send(channel, caps);
          } catch {
            // Window may have been destroyed
          }
        });
      } else {
        console.warn(`[PluginHostIPC] Unknown event: ${eventName}`);
        return;
      }

      activeSubscriptions.set(subKey, unsub);
      subscriberCounts.set(subKey, (subscriberCounts.get(subKey) ?? 0) + 1);
    }
  );

  // ─── Event unsubscription ────────────────────────────────────────
  ipcMain.handle(
    'pluginHost:unsubscribe',
    async (_event, pluginId: string, eventName: string): Promise<void> => {
      const subKey = `${pluginId}:${eventName}`;
      const remaining = (subscriberCounts.get(subKey) ?? 0) - 1;
      if (remaining > 0) {
        // Other renderer subscribers still listen on this channel.
        subscriberCounts.set(subKey, remaining);
        return;
      }
      subscriberCounts.delete(subKey);
      const unsub = activeSubscriptions.get(subKey);
      if (unsub) {
        unsub();
        activeSubscriptions.delete(subKey);
      }
    }
  );

  console.log('[PluginHostIPC] Handlers registered');
}

/**
 * Clean up all active subscriptions.
 * Call during app shutdown.
 */
export function cleanupPluginHostSubscriptions(): void {
  for (const [key, unsub] of activeSubscriptions) {
    unsub();
    activeSubscriptions.delete(key);
  }
  subscriberCounts.clear();
  lastNotifiedSceneId = undefined;
}
