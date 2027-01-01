import { smokeEnabled } from './packaged-smoke-lifecycle';
/**
 * S-700 (dev-only trial guards, plan S-699 and its red team): an isolated app copy opens a converted album song on the
 * engine core and must not instantiate, wake or rewrite anything it was not asked to. Each switch is inert unless its
 * env var is set and IGNORED in a packaged app (trial-dev-gate.ts). A
 * process with no Electron app object (a worker thread, a plain Node process, a test without the mock) counts as
 * packaged, so every guard is OFF there.
 *
 *  1. `SAS_TRIAL_NO_CORE_PLUGIN_SCAN=1`: the app never sends `plugin.scan` to the engine core. Every sender is covered:
 *     the first scan armed after the first core open (engine-client.ts `startCoreFirstScan`: never armed), the
 *     background `rescan: true` after a failed `plugin.load` (engine-mixins/plugin.ts: never started), and the scan
 *     cache and rack tools (through `scanPlugins`, the ONE `plugin.scan` sender: it answers `[]`). One log line per
 *     suppressed scan. The same switch is the "trial core mode" of the track pool: it is never built on the core
 *     (track-pool-service.ts; boot line {@link TRIAL_POOL_SKIPPED_LINE}).
 *  2. `SAS_TRIAL_CORE_METHOD_ALLOW`: an ALLOWLIST. ANY non-empty value turns it on (`1`, and also `0`; a comma list
 *     names extra methods to allow). While it is on, every request (to the core, an unknown or an unnoted port alike;
 *     S-880 P10b removed the C++ engine's pass-through) that {@link classifyCoreMethod} does not allow is refused client-side, before it is written (engine-client-core.ts
 *     `sendRequestUnmarked`, the ONE path every request takes, the checkpoint sender too), with the typed code
 *     `TRIAL_METHOD_REFUSED` and one log line. S-701: the three fresh-socket writers (the start handshake and the
 *     Diagnostics sender, the fresh ping, the graceful-shutdown stop) ask the same verdict before they open a socket
 *     (fresh-socket-gate.ts); a refused handshake read is a start refusal, never retried. Unknown (future) methods are refused. An extra can never allow a
 *     hard-denied method ({@link isHardDenied}), `intent.submit` or `track.unfreezeSwap` (narrow rules below).
 *     - `SAS_TRIAL_CORE_UNFREEZE_ALLOW=<track uuid>`: `track.unfreezeSwap` is allowed ONCE, for that `trackId` only,
 *       with `keepDisabled` absent or `[]` and any `meta` touching `app.freeze` only.
 *     - `intent.submit`: only when EVERY intent is a track `meta.patch` of `app.freeze`; at most ONE `app.freeze`-set
 *       request (the first-open re-base, core-track-freeze.ts rebaseOnce) per app run, and the named uuid's
 *       `app.freeze` remove at most once.
 *     A one-time allowance (the unfreeze, the re-base, the remove) is reserved when allowed and spent only when the
 *     request was written to the socket; a request never written (socket down, write error) releases it.
 *     The verdict of every core method is in docs/trial-core-method-allowlist.md (generated from this file by its test,
 *     against the core's method list at sas-engine-core l2-package 47ec4151: 683ea085's plus S-674B's `altGroups.getState`
 *     / `altGroups.setPinned` and S-705's `intent.history`). S-733: `altGroups.getState` is a default read (it reads
 *     control's rotation pointers, pins and the document's groups: no write, no wake, alt_rotation.rs `serve`);
 *     `altGroups.setPinned` (a session-only rotor pin, not an intent) stays refused, edit mode included (mgmt's ruling
 *     on #69). P4a (S-871, D-679): `intent.history` is a default read (S-723's deny lifted for this read only: control
 *     reads its own two stacks, no write, no wake, no file I/O; intent_history.rs); `intent.undo` / `intent.redo` stay
 *     hard-denied.
 *  3. S-704 (plan S-699 rev 6, §13.3 as amended by §15.4): EDIT MODE, `SAS_TRIAL_CORE_EDIT_ALLOW=mix` together with
 *     `SAS_TRIAL_CORE_EDIT_PACKAGE=<absolute path of the listening copy>`. Valid only while the allowlist (2) is on;
 *     ignored in a packaged app; one boot line. It adds, and only adds, {@link EDIT_MODE_RULES}:
 *     - `intent.submit` of `mix.setLevel` / `setPan` / `setMute` / `setSolo` (a lone intent, or an `intent.batch` of
 *       only those), each with exactly its keys, finite in range (level -60..+6 dB, pan -1..1), on a strip of the OPEN
 *       document (a resolver the request writer passes in: core-document-runtime): a track, a bus or a scene; pan on a
 *       track only; mute and solo on a track or a bus only (no scene mute, a scene has no solo); no `derived` write;
 *     - `panelBus.setVolume` / `setMute` / `setSolo` on an EXISTING bus of the open document (`panelBus.create`,
 *       `routeTrack` and `destroy` stay refused: a panel with no bus fails harmlessly);
 *     - `scene.setLevelStreaming` / `panelBus.setLevelStreaming` (session meters only; S-703);
 *     - `project.open` only on the edit package; `project.save` / `project.close` only while the package this guard
 *       let open is open (the ONE place edit mode admits hard-denied names: {@link EDIT_MODE_HARD_DENY_OVERRIDES}).
 *     `mix.setVolumeAutomation`, every other `mix.*`, `intent.undo` / `intent.redo` (rev 6 option (d): the core's one
 *     shared undo stack can reach the convert steps and folded plugin captures) and every other hard denial stay
 *     refused. Each accepted mix reply's `seq` is recorded ({@link trialEditAcceptedMixSeqs}), the groundwork of a
 *     later `intent.history` rule; it allows nothing today.
 *
 *  4. S-711: RENDER MODE, `SAS_TRIAL_CORE_RENDER_ALLOW=arrangement` together with `SAS_TRIAL_RENDER_OUT=<absolute
 *     scratch folder>`, so a converted song's ARRANGEMENT can be heard in the listening copy. Valid only while edit mode
 *     (3) is on; ignored in a packaged app; one boot line. It adds, and only adds, {@link RENDER_MODE_RULES}:
 *     - `scene.renderOnly` only as a layer stem registration (`register {kind: 'stem', ...}`, the stem recipe's options)
 *       of a scene and track of the open document, only while the edit package is open (the stem lands in ITS
 *       `arrangement/media.json` and `stems/`), and only when the core's render cache folder (noted by the engine
 *       manager, {@link noteTrialCoreRenderCacheDir}) resolves under the scratch root;
 *     - `arrangement.play` / `stop` / `setPosition` / `setLoopRange` / `setRenderLock` / `setLevelStreaming` (exact
 *       keys; play and loop only while the edit package is open), the reads being on the default allowlist already;
 *     - `arrangement.renderStart` only when every output's folder resolves under the scratch root (realpath at send,
 *       not in the package, D-452 by string and identity, no existing link or folder at the path), `renderStatus`, and
 *       `renderCancel` of a job it let start.
 *     Every other `arrangement.*` (the writes, undo / redo, the bus FX) stays refused and cannot be added by an extra;
 *     plugin state and parameter sets stay hard-denied.
 *     r2 (the S-711 red team):
 *     - an output's folder must be the scratch root itself (real path AND dev:ino, compared at every send) or a folder
 *       this guard made under it ({@link trialMakeRenderFolder}), so a folder swapped in after the check is not written;
 *     - a render's size is bounded: tailSeconds 0..30, start / end finite and >= 0, at most 64 outputs, and at least
 *       20 GiB free on the scratch root's volume (statfs) for a render or a stem render;
 *     - the export tool checks its folder app-side BEFORE the stems phase and again before it makes the folder
 *       ({@link trialRenderFolderRefusal}); with the allowlist on and render mode off every export is refused, before
 *       any filesystem effect;
 *     - a stem render instantiates FRESH instances of the track's enabled External slots (core render_job.rs
 *       prepare_fresh_all): refused unless `SAS_TRIAL_RENDER_EXTERNALS=1` names that as this run's choice.
 *     A production core's LivePathGuard does NOT refuse the album or the app-data trees (the red team's reading of
 *     sas_guard): for a trial render this app guard is the ONLY line between a render and those folders.
 *
 * Which core methods wake a dormant (frozen) track (sas-engine-core l2-package 683ea085; "wake" =
 * `live_chains::materialize`, live_chains.rs:2211-2228, which hosts the track's disabled Externals for WOKEN_FOR =
 * 10 min):
 *   - `track.materializeChain`: control.rs:4222-4235 calls `live_chains::materialize` directly.
 *   - `plugin.listParameters`, `plugin.getParameter`, `plugin.setParameter` on an External row (control.rs:4045-4058 →
 *     ext_params.rs; a dormant owner is materialized once per request, ext_params.rs:135-144 and :476-483, also while
 *     playing; `setParameter` on Dry/Wet (index < 2) is answered from the model, ext_params.rs:274-277). The app's
 *     caller: core-plugin-params.ts ("a dormant (frozen) track is woken by the core first").
 * Methods that host a dormant track's Externals as a side effect of enabling them (A1: only DISABLED Externals sleep,
 * live_chains.rs:1195-1198; dormant_tests.rs:144-160):
 *   - `plugin.setEnabled` (plugins.rs:585), `track.setSoundChainEnabled` (plugins.rs:615), `slot.setEnabled`.
 *   - `track.unfreezeSwap` (freeze.rs:279-281: re-enables the slots and clears `dormant`): wakes by design (the plan's
 *     one named unfreeze).
 * Methods that do NOT wake (all refused here anyway): `plugin.showEditor` / `plugin.hasEditor` (plugins.rs:1369),
 * `plugin.setWarm` (plugins.rs:1313-1349), `plugin.getState` / `plugin.getRawState` (ext_plugins.rs:1209-1238, the
 * stored blob), renders (render_job.rs: enabled Externals only). `project.open` / `project.load` do not wake (the woken
 * set is session-only, live_chains.rs:373-374), nor does play/transport (play.rs). Not traced: `intent.undo` of a
 * freezeSwap (refused).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isPackagedApp, NO_PLUGIN_SCAN_FLAG, noPluginScanAsked, oneSwitch } from './trial-dev-gate';

export const TRIAL_NO_CORE_PLUGIN_SCAN_ENV = 'SAS_TRIAL_NO_CORE_PLUGIN_SCAN';
export const TRIAL_CORE_METHOD_ALLOW_ENV = 'SAS_TRIAL_CORE_METHOD_ALLOW';
export const TRIAL_CORE_UNFREEZE_ALLOW_ENV = 'SAS_TRIAL_CORE_UNFREEZE_ALLOW';
export const TRIAL_CORE_EDIT_ALLOW_ENV = 'SAS_TRIAL_CORE_EDIT_ALLOW';
export const TRIAL_CORE_EDIT_PACKAGE_ENV = 'SAS_TRIAL_CORE_EDIT_PACKAGE';
export const TRIAL_CORE_RENDER_ALLOW_ENV = 'SAS_TRIAL_CORE_RENDER_ALLOW';
export const TRIAL_RENDER_OUT_ENV = 'SAS_TRIAL_RENDER_OUT';
export const TRIAL_RENDER_EXTERNALS_ENV = 'SAS_TRIAL_RENDER_EXTERNALS';

/** The typed refusal of a core method off the trial allowlist (guard 2). */
export const TRIAL_METHOD_REFUSED = 'TRIAL_METHOD_REFUSED';

/** The boot line a trial driver asserts on (the pool was not built on the core). */
export const TRIAL_POOL_SKIPPED_LINE = `[TrackPool] ${TRIAL_NO_CORE_PLUGIN_SCAN_ENV}=1: pool init skipped on the engine core (a trial run)`;

/** The freeze record's meta key (core-track-freeze.ts CORE_FREEZE_META_KEY; kept literal so this module stays leaf). */
export const TRIAL_FREEZE_META_KEY = 'app.freeze';

/** The core methods that wake a dormant track directly (see the header for evidence). */
export const CORE_DORMANT_WAKE_METHODS: readonly string[] = Object.freeze([
  'track.materializeChain',
  'plugin.listParameters',
  'plugin.getParameter',
  'plugin.setParameter',
]);

/** The core methods that host a dormant track's Externals when they enable them (see the header). */
export const CORE_ENABLE_WAKE_METHODS: readonly string[] = Object.freeze([
  'plugin.setEnabled',
  'track.setSoundChainEnabled',
  'slot.setEnabled',
]);

const WAKES = 'wakes a dormant track (live_chains::materialize)';
const ENABLE_WAKES = 'enabling hosts a dormant track\'s Externals (A1)';
const LOADS = 'instantiates or replaces a plugin';
const RENDERS = 'a freeze, render or bounce job';
const PLUGIN_STATE = 'sets plugin state or parameters';
const EDITOR = 'opens or probes a plugin editor';
const DEVICE = 'changes an audio device or output routing';
const PROJECT = 'loads, creates, saves, closes or renames a project';
const HISTORY = 'moves the undo history';

/** Refused under the allowlist whatever the extras say, with why (plus {@link HARD_DENIED_NAMESPACES}). */
export const HARD_DENIED: ReadonlyMap<string, string> = new Map<string, string>([
  ['plugin.load', LOADS],
  ['plugin.loadBuiltIn', LOADS],
  ['plugin.loadToneGenerator', LOADS],
  ['plugin.loadFxpPreset', LOADS],
  ['plugin.remove', `${LOADS} (the app's replace is remove + load)`],
  ['plugin.move', `${LOADS} (chain order)`],
  ['panelBus.loadFx', LOADS],
  ['panelBus.removeFx', LOADS],
  ['panelBus.reorderFx', LOADS],
  ['masterMonitor.loadFx', LOADS],
  ['masterMonitor.removeFx', LOADS],
  ['masterMonitor.moveFx', LOADS],
  ['sampler.setSingleSound', LOADS],
  ['sampler.setMultiZone', LOADS],
  ['track.copyFxFrom', `${LOADS} (copies a chain)`],
  ['track.copyToScene', `${LOADS} (copies a chain)`],
  ['scene.duplicate', `${LOADS} (copies chains)`],
  ['deck.cloneScene', `${LOADS} (copies chains)`],
  ['deck.cloneTransition', `${LOADS} (copies chains)`],
  ['scene.getOrCreate', 'creates a scene (the track pool\'s __pool)'],
  ['plugin.listParameters', WAKES],
  ['plugin.getParameter', WAKES],
  ['plugin.setParameter', WAKES],
  ['track.materializeChain', WAKES],
  ['plugin.setEnabled', ENABLE_WAKES],
  ['track.setSoundChainEnabled', ENABLE_WAKES],
  ['slot.setEnabled', ENABLE_WAKES],
  ['track.setDormant', 'changes a track\'s dormancy'],
  ['plugin.setState', PLUGIN_STATE],
  ['plugin.setRawState', PLUGIN_STATE],
  ['plugin.setStateRef', PLUGIN_STATE],
  ['plugin.setParameterAutomation', PLUGIN_STATE],
  ['plugin.setMotion', PLUGIN_STATE],
  ['plugin.setSidechain', PLUGIN_STATE],
  ['plugin.setCurrentProgram', PLUGIN_STATE],
  ['plugin.setWarm', 'pre-instantiates a plugin (warm)'],
  ['plugin.getState', 'reads a plugin\'s state (excluded by the red team)'],
  ['plugin.getRawState', 'reads a plugin\'s state (excluded by the red team)'],
  ['plugin.getStateDigests', 'reads plugin state digests (excluded by the red team)'],
  ['plugin.getCurrentProgram', 'needs a live instance (programs)'],
  ['plugin.getNumPrograms', 'needs a live instance (programs)'],
  ['plugin.getProgramName', 'needs a live instance (programs)'],
  ['plugin.debugState', 'probes a plugin instance'],
  ['panelBus.setFxParam', PLUGIN_STATE],
  ['panelBus.setFxState', PLUGIN_STATE],
  ['panelBus.setFxEnabled', PLUGIN_STATE],
  ['panelBus.setMotion', PLUGIN_STATE],
  ['panelBus.setSidechain', PLUGIN_STATE],
  ['arrangement.setBusFxParam', PLUGIN_STATE],
  ['arrangement.setBusFxState', PLUGIN_STATE],
  ['arrangement.setBusFxEnabled', PLUGIN_STATE],
  ['masterMonitor.setFxState', PLUGIN_STATE],
  ['masterMonitor.setFxEnabled', PLUGIN_STATE],
  ['plugin.showEditor', EDITOR],
  ['plugin.hideEditor', EDITOR],
  ['plugin.hasEditor', EDITOR],
  ['plugin.closeAllEditors', EDITOR],
  ['arrangement.showBusFxEditor', EDITOR],
  ['arrangement.hideBusFxEditor', EDITOR],
  ['masterMonitor.showFxEditor', EDITOR],
  ['panelBus.showFxEditor', EDITOR],
  ['plugin.scan', 'the plugin scan (guard 1)'],
  ['plugin.cancelScan', 'the plugin scan (guard 1)'],
  ['track.freezeSwap', RENDERS],
  ['scene.renderOnly', RENDERS],
  ['scene.renderCancel', RENDERS],
  ['scene.renderBasis', RENDERS],
  ['arrangement.render', RENDERS],
  ['arrangement.renderStart', RENDERS],
  ['arrangement.renderCancel', RENDERS],
  ['jobs.cancel', RENDERS],
  ['audio.useSystemDefaultDevice', `${DEVICE} (core play.rs:2706,2792)`],
  ['audio.setOutputDevice', DEVICE],
  ['audio.setInputDevice', DEVICE],
  ['audio.updateDeviceForAllDecks', DEVICE],
  ['audio.applyRoutingConfig', DEVICE],
  ['audio.testTone', DEVICE],
  ['deck.setOutputDevice', DEVICE],
  ['deck.setChannelPair', DEVICE],
  ['track.setOutputDevice', DEVICE],
  ['clipLauncher.setOutputChannelPair', DEVICE],
  ['performanceDeck.setOutputChannels', DEVICE],
  ['preview.setOutputChannels', DEVICE],
  ['masterMonitor.setMonitorChannels', DEVICE],
  ['project.load', PROJECT],
  ['project.loadAsync', PROJECT],
  ['project.new', PROJECT],
  ['project.save', PROJECT],
  ['project.saveAs', PROJECT],
  ['project.saveAsCancel', PROJECT],
  ['project.close', PROJECT],
  ['project.rename', PROJECT],
  ['project.emptyTrash', PROJECT],
  ['intent.undo', HISTORY],
  ['intent.redo', HISTORY],
  ['arrangement.undo', HISTORY],
  ['arrangement.redo', HISTORY],
  ['arrangement.undoRemoteBatch', HISTORY],
]);

/** Whole namespaces refused whatever the extras say (every bounce, render and recording method). */
export const HARD_DENIED_NAMESPACES: ReadonlyMap<string, string> = new Map<string, string>([
  ['bounce', RENDERS],
  ['render', RENDERS],
  ['recording', 'recording'],
]);

/** The hard deny's reason, or null. */
export function isHardDenied(method: string): string | null {
  return HARD_DENIED.get(method) ?? HARD_DENIED_NAMESPACES.get(method.split('.')[0] ?? '') ?? null;
}

const QUERY = 'read-only query';

/**
 * The default allowlist, by name (the core's methods at 47ec4151; anything not here, including a future method, is
 * refused): the read-only queries, liveness, the open and its reads, transport, scene and deck selection, stops.
 */
export const EXPLICIT_ALLOW: ReadonlyMap<string, string> = new Map<string, string>([
  ...([
    // S-733: the core's alt-group rotation state (control's pointers, pins and holds; no write, no wake)
    'altGroups.getState',
    'arrangement.getBusFxState', 'arrangement.getDoc', 'arrangement.getLevels', 'arrangement.getPosition', 'arrangement.getState',
    'audio.getAllMeterLevels', 'audio.getChannelLevels', 'audio.getCurrentDevice', 'audio.getCurrentInputDevice',
    'audio.getDeviceCapabilities', 'audio.getEngineSampleRate', 'audio.getInputGain', 'audio.getInputLevel', 'audio.getMeterLevel',
    'audio.getRecordingLatencyOffset', 'audio.listDevices', 'audio.listInputDevices',
    'clipLauncher.getAllStates', 'clipLauncher.getQuantisation', 'clipLauncher.getState', 'clipLauncher.isEnabled',
    'data.get', 'deck.getMeterLevel', 'deck.getPhase', 'deck.getState', 'deck.getTrackDeck', 'deck.list',
    'engine.getCommandQueueDepth', 'engine.getPerformanceMetrics', 'entity.getCache', 'entity.getData',
    'goals.get', 'goals.info', 'jobs.list', 'journal.get',
    // S-731: the song's action log, read only (uncatalogued; `system.methods` lists it).
    'actions.get', 'actions.info',
    'masterMonitor.getFxState', 'masterMonitor.getLevels', 'masterMonitor.getStatus', 'masterMonitor.listFx',
    'midi.getTrackNotes', 'panelBus.getFxState', 'panelBus.getLevels', 'panelBus.getMotion', 'panelBus.getSidechain', 'panelBus.list',
    'panelBus.listFx', 'performanceDeck.getCurrentSceneId', 'performanceDeck.getMusicalPosition', 'performanceDeck.getQueuedLoopInfo',
    'performanceDeck.getState', 'plugin.getBlacklist', 'plugin.getMotion', 'plugin.getParameterAutomation', 'plugin.getSidechain',
    'plugin.getUnsupported', 'plugin.list', 'pluginData.get', 'pluginData.list', 'preview.getState', 'project.info',
    'scene.getLevels', 'scene.getLoopRanges', 'scene.getVolume', 'scene.info', 'scene.list', 'track.info', 'track.list',
    'transport.getBPM', 'transport.getPosition', 'transport.getState', 'transport.getStateLive', 'transport.isGraphReady',
    'transport.isLooping', 'transport.isPlaying',
  ].map((m): [string, string] => [m, QUERY])),
  ['ping', 'liveness'],
  ['system.ping', 'liveness'],
  ['system.version', 'liveness'],
  ['system.methods', 'read-only (the served set)'],
  ['system.logInfo', 'read-only (the log folder and levels; Diagnostics bundle)'],
  ['project.open', 'the open itself'],
  ['project.snapshot', 'the open reads the document'],
  ['project.clips', 'read-only (notes; core SERVED_DURING_SAVE_AS, control.rs:372-394)'],
  ['intent.log', 'read-only (core SERVED_DURING_SAVE_AS, control.rs:372-394)'],
  ['intent.history', 'read-only (P4a: control reads its own undo/redo stacks; no write, no wake, no I/O, intent_history.rs)'],
  ['transport.play', 'transport'],
  ['transport.stop', 'transport'],
  ['transport.setPosition', 'transport (locate)'],
  ['transport.prepare', 'transport (play\'s graph; play.rs has no wake)'],
  ['scene.activate', 'scene selection'],
  ['deck.assignScene', 'deck selection'],
  ['deck.play', 'transport (deck)'],
  ['deck.stop', 'transport (deck)'],
  ['deck.stopAll', 'transport (deck)'],
  ['clipLauncher.stopAll', 'transport (stop)'],
  ['clipLauncher.stopDeck', 'transport (stop)'],
  ['performanceDeck.stop', 'transport (stop)'],
  ['performanceDeck.stopAndReset', 'transport (stop; the rule engine stops loop-b before a play)'],
  ['midi.panic', 'transport (stop)'],
]);

export interface TrialAllowConfig {
  /** Extra methods allowed by the env list (never a hard-denied or narrow-rule method). */
  extras: ReadonlySet<string>;
  /** The one track `track.unfreezeSwap` may unfreeze, once. */
  unfreezeTrackId: string | null;
  /** S-704: edit mode (guard 3), or absent / null when off. */
  edit?: TrialEditConfig | null;
  /** S-711: render mode (guard 4, only with edit mode), or absent / null when off. */
  render?: TrialRenderConfig | null;
}

/** S-711: render mode's config (guard 4). */
export interface TrialRenderConfig {
  mode: 'arrangement';
  /** The scratch root as given (normalised) and its real path at boot (normalised); outputs go under the real one. */
  outPath: string;
  outReal: string;
  /** The scratch root's stat identity (`dev:ino`) at boot, compared at every send (absent: no stat, so refuse). */
  outId?: string;
  /** `SAS_TRIAL_RENDER_EXTERNALS=1`: stem renders of tracks with enabled External slots are allowed (they host fresh instances). */
  externals?: boolean;
}

/** S-704: edit mode's config (guard 3). */
export interface TrialEditConfig {
  mode: 'mix';
  /** The edit package as given, and its real path when it resolves (normalised: absolute, no trailing separator). */
  packagePaths: ReadonlySet<string>;
  /** The edit package as given (normalised); its real path is compared at SEND time. */
  packagePath?: string;
  /** D-452: folders no package of edit mode may be under (the REAL home's live S&S data and the album), normalised. */
  protectedRoots?: readonly string[];
  /**
   * D-452 (red team MED-1, firmlinks): the stat identity (`dev:ino`) of each D-452 root that exists, taken at boot. A
   * path whose real path or ANY ancestor has one of these identities is under a root, whatever its string says
   * (`/System/Volumes/Data/Users/<u>/...` is the same folder as `/Users/<u>/...`, and realpath keeps the alias).
   */
  protectedIds?: ReadonlySet<string>;
}

/** A stat identity of a path (`dev:ino`); throws as fs.statSync does (`code` ENOENT when the path does not exist). */
export type TrialStatId = (p: string) => string;

/** The macOS data-volume firmlink prefix (the same folders as `/`, under another string). */
export const MACOS_DATA_VOLUME = '/System/Volumes/Data';

function errCode(err: unknown): string | undefined {
  return err !== null && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string' ? (err as { code: string }).code : undefined;
}

/**
 * D-452 at boot: the identity of each root that exists. A root that does not exist (ENOENT, ENOTDIR) is skipped; any
 * other stat error throws (the caller keeps edit mode off). Stat only: nothing inside a root is opened, read or listed.
 */
export function trialProtectedRootIds(roots: readonly string[], statId: TrialStatId): Set<string> {
  const ids = new Set<string>();
  for (const r of roots) {
    try {
      ids.add(statId(r));
    } catch (err: unknown) {
      const code = errCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      throw err;
    }
  }
  return ids;
}

/**
 * D-452: the first of `p` and its ancestors up to `/` whose stat identity is a root's, or null. `skipMissing` (boot,
 * for a package not created yet) skips a level that does not exist; any other stat error throws (fail closed). Stat
 * only.
 */
export function trialUnderProtectedId(p: string, ids: ReadonlySet<string>, statId: TrialStatId, skipMissing: boolean): string | null {
  if (ids.size === 0) return null;
  let cur = path.resolve(p);
  for (;;) {
    try {
      if (ids.has(statId(cur))) return cur;
    } catch (err: unknown) {
      const code = errCode(err);
      if (!(skipMissing && (code === 'ENOENT' || code === 'ENOTDIR'))) throw err;
    }
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

/** What a strip uuid is in the OPEN document (or null: not a strip of it). */
export type TrialStripKind = 'track' | 'bus' | 'scene';

/** What edit mode reads at the send: the open document's strips, and the package this guard let open. */
export interface TrialEditContext {
  stripKind(id: string): TrialStripKind | null;
  /** The normalised path of the package this run's guard saw opened (and not closed since), or null. */
  openPath: string | null;
  /** The real path of a path at send time (fs.realpathSync), or null when it throws; absent = nothing resolves (refuse). */
  realpath?: (p: string) => string | null;
  /** The stat identity at send (D-452 MED-1); absent while the config holds root ids = refuse (fail closed). */
  statId?: TrialStatId;
  /** S-711: the engine core's render cache folder this app passed it (null / absent: unknown, renders refused). */
  renderCacheDir?: string | null;
  /** S-711: the render job ids this guard let start (renderCancel names only these). */
  renderJobs?: ReadonlySet<string>;
  /** S-711: what is at a path now, without following a link (lstat): absent = unknown (refuse). */
  lstatKind?: (p: string) => 'missing' | 'file' | 'other';
  /** S-711 r2: the render folders this guard made (real path -> dev:ino); an output's folder is the root or one of these. */
  renderFolders?: ReadonlyMap<string, string>;
  /** S-711 r2: free bytes of the volume holding a path (statfs), or null; absent = unknown (refuse). */
  freeBytes?: (p: string) => number | null;
  /**
   * S-711 r2/r3: how many ENABLED External slots the track has in the scene named (the open document), or null when the
   * track is not in that scene (or there is no document): refused either way.
   */
  enabledExternals?: (sceneId: string, trackId: string) => number | null;
}

/**
 * D-452: the live S&S data and the album under the REAL home (os.userInfo().homedir, never $HOME, which a trial points
 * at a scratch folder). Path strings only: nothing under them is ever read.
 */
export function trialProtectedRoots(realHome: string): string[] {
  const roots = [
    normalizeTrialPackagePath(path.join(realHome, 'Library', 'Application Support', 'signals-and-sorcery')),
    normalizeTrialPackagePath(path.join(realHome, 'Desktop', 'SignalsAndSorcery-Album')),
  ];
  // the firmlink string forms too (a cheap extra layer; the stat identity is the real check)
  return [...roots, ...roots.filter((r) => !r.startsWith(`${MACOS_DATA_VOLUME}/`)).map((r) => `${MACOS_DATA_VOLUME}${r}`)];
}

/** Pure: is a normalised path one of the roots or under one (compared case-insensitively: refuse more, never less)? */
export function underTrialProtectedRoot(p: string, roots: readonly string[]): string | null {
  const lp = p.toLowerCase();
  for (const r of roots) {
    const lr = r.toLowerCase();
    if (lp === lr || lp.startsWith(`${lr}/`) || lp.startsWith(`${lr}\\`)) return r;
  }
  return null;
}

/** Pure: does a path carry a `.` or `..` segment (refused before any normalising)? */
export function hasDotSegment(p: string): boolean {
  return p.split(/[\\/]+/).some((seg) => seg === '.' || seg === '..');
}

/** The one-time allowances of a run. */
export type TrialAllowance = 'unfreeze' | 'rebase' | 'freezeRemove';

/** Which allowances are reserved (in flight) or spent: either one counts as used. */
export type TrialAllowanceState = ReadonlyMap<TrialAllowance, 'reserved' | 'spent'>;

export type TrialVerdict = {
  allow: boolean;
  reason: string;
  uses?: TrialAllowance[];
  /**
   * S-704: an edit-mode request whose reply the gate records (a mix write's seq; the open or close of the package);
   * S-711: `render`, a render job this guard let start (its jobId).
   */
  edit?: 'mix' | 'open' | 'close' | 'render';
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** A plain JSON object (its prototype is Object's or null): no array, class instance or boxed value. */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!isRecord(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function used(state: TrialAllowanceState, a: TrialAllowance): boolean {
  return state.has(a);
}

/** Pure: a meta block (unfreezeSwap's `meta`, a patch's set/remove) touches `app.freeze` only. */
function onlyFreezeKey(set: unknown, remove: unknown): string | null {
  const keys = [...(isRecord(set) ? Object.keys(set) : []), ...(Array.isArray(remove) ? remove.map(String) : [])];
  const other = keys.filter((k) => k !== TRIAL_FREEZE_META_KEY);
  return other.length > 0 ? `meta key ${other.join(', ')} is not ${TRIAL_FREEZE_META_KEY}` : null;
}

/**
 * Pure: one intent of the re-base: a track `meta.patch` that sets `app.freeze` only (`'set'`), or the named unfreeze's
 * own `app.freeze` remove for that track (`'remove'`); else the refusal.
 */
export function rebaseIntentKind(intent: unknown, unfreezeTrackId: string | null): { kind: 'set' | 'remove' } | { refused: string } {
  if (!isRecord(intent)) return { refused: 'not an intent' };
  if (intent.command !== 'meta.patch') return { refused: `${String(intent.command)} is not a meta patch` };
  const p = intent.params;
  if (!isRecord(p) || !isRecord(p.target)) return { refused: 'a meta patch without a target' };
  if (p.target.kind !== 'track' || typeof p.target.id !== 'string') return { refused: `a meta patch of a ${String(p.target.kind)}, not a track` };
  const other = onlyFreezeKey(p.set, p.remove);
  if (other) return { refused: other };
  const set = isRecord(p.set) ? Object.keys(p.set) : [];
  const remove = Array.isArray(p.remove) ? p.remove : [];
  if (set.length === 0 && remove.length === 0) return { refused: 'an empty meta patch' };
  if (remove.length === 0) return { kind: 'set' };
  if (set.length > 0) return { refused: `${TRIAL_FREEZE_META_KEY} both set and removed` };
  if (unfreezeTrackId === null || p.target.id !== unfreezeTrackId) return { refused: `an ${TRIAL_FREEZE_META_KEY} remove off the named unfreeze's track` };
  return { kind: 'remove' };
}

/**
 * Pure: `intent.submit` is allowed only as the re-base: every intent (a lone one or an `intent.batch`'s) passes
 * {@link rebaseIntentKind}; a request with any set spends the ONE re-base of the run, one with the named remove spends
 * the ONE remove.
 */
export function rebaseSubmitVerdict(params: Record<string, unknown>, unfreezeTrackId: string | null, state: TrialAllowanceState = new Map()): TrialVerdict {
  const intents = params.command === 'intent.batch'
    ? (isRecord(params.params) && Array.isArray(params.params.intents) ? params.params.intents : null)
    : [{ command: params.command, params: params.params }];
  if (!intents || intents.length === 0) return { allow: false, reason: 'intent.submit: an empty or malformed batch' };
  const uses = new Set<TrialAllowance>();
  for (const [i, m] of intents.entries()) {
    const k = rebaseIntentKind(m, unfreezeTrackId);
    if ('refused' in k) return { allow: false, reason: `intent.submit: intent ${i}: ${k.refused} (only the ${TRIAL_FREEZE_META_KEY} re-base is allowed)` };
    uses.add(k.kind === 'set' ? 'rebase' : 'freezeRemove');
  }
  if (uses.has('rebase') && used(state, 'rebase')) return { allow: false, reason: `intent.submit: the one ${TRIAL_FREEZE_META_KEY} re-base of this run was already sent` };
  if (uses.has('freezeRemove') && used(state, 'freezeRemove')) return { allow: false, reason: `intent.submit: the named ${TRIAL_FREEZE_META_KEY} remove was already sent` };
  return { allow: true, reason: `intent.submit: the ${TRIAL_FREEZE_META_KEY} re-base`, uses: [...uses] };
}

/** Pure: the named unfreeze's verdict. */
export function unfreezeVerdict(params: Record<string, unknown>, unfreezeTrackId: string | null, state: TrialAllowanceState = new Map()): TrialVerdict {
  if (unfreezeTrackId === null) return { allow: false, reason: `no ${TRIAL_CORE_UNFREEZE_ALLOW_ENV} named` };
  if (params.trackId !== unfreezeTrackId) return { allow: false, reason: `not the track ${TRIAL_CORE_UNFREEZE_ALLOW_ENV} names` };
  if (params.keepDisabled !== undefined && !(Array.isArray(params.keepDisabled) && params.keepDisabled.length === 0)) {
    return { allow: false, reason: 'keepDisabled must be absent or []' };
  }
  if (params.meta !== undefined) {
    if (!isRecord(params.meta)) return { allow: false, reason: 'a malformed meta' };
    const other = onlyFreezeKey(params.meta.set, params.meta.remove);
    if (other) return { allow: false, reason: other };
    const extraKeys = Object.keys(params.meta).filter((k) => k !== 'set' && k !== 'remove');
    if (extraKeys.length > 0) return { allow: false, reason: `meta carries ${extraKeys.join(', ')}` };
  }
  if (used(state, 'unfreeze')) return { allow: false, reason: 'the named unfreeze was already sent (once only)' };
  return { allow: true, reason: 'the one named unfreeze', uses: ['unfreeze'] };
}

// ---------- guard 3: edit mode (S-704) ----------

/** The level bounds of a mix write (the core's `mix.setLevel` clamp; core-tool-handlers.ts uses the same). */
export const TRIAL_EDIT_LEVEL_MIN_DB = -60;
export const TRIAL_EDIT_LEVEL_MAX_DB = 6;

/** The four mix commands edit mode admits, with their exact parameter keys, value rule and strip kinds. */
const MIX_COMMANDS: ReadonlyMap<string, { key: string; kinds: readonly TrialStripKind[]; value: 'level' | 'pan' | 'bool' }> = new Map([
  ['mix.setLevel', { key: 'levelDb', kinds: ['track', 'bus', 'scene'] as const, value: 'level' as const }],
  ['mix.setPan', { key: 'pan', kinds: ['track'] as const, value: 'pan' as const }],
  ['mix.setMute', { key: 'muted', kinds: ['track', 'bus'] as const, value: 'bool' as const }],
  ['mix.setSolo', { key: 'soloed', kinds: ['track', 'bus'] as const, value: 'bool' as const }],
]);

/** The panel bus strip writes edit mode admits, with their exact value key and rule (plus the `actor` / `group` envelope). */
const BUS_STRIP_METHODS: ReadonlyMap<string, { key: string; value: 'level' | 'bool' }> = new Map([
  ['panelBus.setVolume', { key: 'volumeDb', value: 'level' as const }],
  ['panelBus.setMute', { key: 'muted', value: 'bool' as const }],
  ['panelBus.setSolo', { key: 'solo', value: 'bool' as const }],
]);

/** The session meter streams edit mode admits (core levels.rs: stream flags only; S-703). */
const LEVEL_STREAMING_METHODS: ReadonlySet<string> = new Set(['scene.setLevelStreaming', 'panelBus.setLevelStreaming']);

/** The only hard-denied names edit mode admits, under the package path rule (everything else hard-denied stays so). */
export const EDIT_MODE_HARD_DENY_OVERRIDES: ReadonlySet<string> = new Set(['project.save', 'project.close']);

/** Every method whose verdict edit mode changes, with its rule (the method table's edit column). */
export const EDIT_MODE_RULES: ReadonlyMap<string, string> = new Map<string, string>([
  ['intent.submit', 'also mix.setLevel / setPan / setMute / setSolo: a lone intent or an intent.batch of only those, exact keys, finite levelDb -60..+6 / pan -1..1 / boolean muted, soloed, a strip of the open document (pan: a track; mute, solo: a track or bus; level: a track, bus or scene), no derived; a batch mixing them with anything else is refused; the app.freeze re-base rule is unchanged'],
  ['panelBus.setVolume', 'allow narrowly: panelBusId names an existing bus of the open document, volumeDb finite -60..+6, keys panelBusId, volumeDb (+ actor, group)'],
  ['panelBus.setMute', 'allow narrowly: panelBusId names an existing bus of the open document, muted boolean, keys panelBusId, muted (+ actor, group)'],
  ['panelBus.setSolo', 'allow narrowly: panelBusId names an existing bus of the open document, solo boolean, keys panelBusId, solo (+ actor, group)'],
  ['scene.setLevelStreaming', 'allow: the session\'s meter stream flag only'],
  ['panelBus.setLevelStreaming', 'allow: the session\'s meter stream flag only'],
  ['project.open', `allow narrowly: only path = ${TRIAL_CORE_EDIT_PACKAGE_ENV} (absolute, no . or .. segment), whose real path at send equals the package's; never under the real home's live S&S data or album folders`],
  ['project.save', `allow narrowly: only while the package of ${TRIAL_CORE_EDIT_PACKAGE_ENV} is the one this guard let open; params {}`],
  ['project.close', `allow narrowly: only while the package of ${TRIAL_CORE_EDIT_PACKAGE_ENV} is the one this guard let open; params {}`],
  ['actions.append', `allow narrowly: only while the package of ${TRIAL_CORE_EDIT_PACKAGE_ENV} is the one this guard let open; keys entries (1-256 objects, each with a string kind), actor (a string); actions.compact stays denied`],
]);

/** S-731: the most entries one `actions.append` carries (the core's). */
export const TRIAL_ACTIONS_MAX_ENTRIES = 256;

/** Pure (S-731): the song's action log in edit mode: an append into the edit package only, narrow keys. */
export function actionsAppendVerdict(params: Record<string, unknown>, edit: TrialEditConfig, ctx: TrialEditContext): TrialVerdict {
  const refuse = (why: string): TrialVerdict => ({ allow: false, reason: `actions.append (edit mode): ${why}` });
  const keys = keyRefusal(params, ['entries'], ['actor']);
  if (keys) return refuse(keys);
  if (params.actor !== undefined && typeof params.actor !== 'string') return refuse('actor must be a string');
  const entries = params.entries;
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > TRIAL_ACTIONS_MAX_ENTRIES) {
    return refuse(`entries must be 1-${TRIAL_ACTIONS_MAX_ENTRIES} entries`);
  }
  if (!entries.every((e: unknown) => isRecord(e) && typeof e.kind === 'string' && e.kind !== '')) return refuse('every entry is an object with a string kind');
  if (!editPackageOpen(edit, ctx)) return refuse(`only while the package of ${TRIAL_CORE_EDIT_PACKAGE_ENV} is the one this guard let open`);
  return { allow: true, reason: 'actions.append (edit mode): the edit package\'s action log' };
}

/** Pure: a package path normalised for comparison (absolute, resolved, no trailing separator). */
export function normalizeTrialPackagePath(p: string): string {
  const r = path.resolve(p);
  return r.length > 1 ? r.replace(/[\\/]+$/, '') : r;
}

/** Pure: does a value obey the rule (level and pan finite and in range, a boolean)? */
function valueRefusal(rule: 'level' | 'pan' | 'bool', key: string, v: unknown): string | null {
  if (rule === 'bool') return typeof v === 'boolean' ? null : `${key} must be a boolean`;
  if (typeof v !== 'number' || !Number.isFinite(v)) return `${key} must be a finite number`;
  const [lo, hi] = rule === 'level' ? [TRIAL_EDIT_LEVEL_MIN_DB, TRIAL_EDIT_LEVEL_MAX_DB] : [-1, 1];
  return v < lo || v > hi ? `${key} ${v} is outside ${lo}..${hi}` : null;
}

/** Pure: keys of `o` outside `required ∪ optional`, or a required key missing. */
function keyRefusal(o: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): string | null {
  const allowed = new Set([...required, ...optional]);
  const extra = Object.keys(o).filter((k) => !allowed.has(k));
  if (extra.length > 0) return `unexpected key ${extra.join(', ')}`;
  const missing = required.filter((k) => !Object.prototype.hasOwnProperty.call(o, k));
  return missing.length > 0 ? `missing key ${missing.join(', ')}` : null;
}

/** Pure: the write envelope's optional keys are well formed (actor, group: strings; baseSeq: an integer). */
function envelopeRefusal(o: Record<string, unknown>): string | null {
  if (o.actor !== undefined && typeof o.actor !== 'string') return 'actor must be a string';
  if (o.group !== undefined && typeof o.group !== 'string') return 'group must be a string';
  if (o.baseSeq !== undefined && !Number.isInteger(o.baseSeq)) return 'baseSeq must be an integer';
  return null;
}

/** Pure: one mix intent `{command, params}` of edit mode, or why not. */
export function mixIntentRefusal(intent: unknown, ctx: TrialEditContext): string | null {
  if (!isRecord(intent)) return 'not an intent';
  const shape = keyRefusal(intent, ['command', 'params']);
  if (shape) return shape;
  if (typeof intent.command !== 'string') return 'command must be a string';
  const command = intent.command;
  const rule = MIX_COMMANDS.get(command);
  if (!rule) return `${command} is not one of ${[...MIX_COMMANDS.keys()].join(', ')}`;
  const p = intent.params;
  if (!isPlainObject(p)) return `${command}: params is not a plain object`;
  const keys = keyRefusal(p, ['strip', rule.key]);
  if (keys) return `${command}: ${keys}`;
  if (typeof p.strip !== 'string' || p.strip === '') return `${command}: strip must be a uuid`;
  const v = valueRefusal(rule.value, rule.key, p[rule.key]);
  if (v) return `${command}: ${v}`;
  const kind = ctx.stripKind(p.strip);
  if (kind === null) return `${command}: strip ${p.strip} is not a track, bus or scene of the open document`;
  if (!rule.kinds.includes(kind)) return `${command}: not on a ${kind} (only a ${rule.kinds.join(' or ')})`;
  return null;
}

/** Pure: does this `intent.submit` request carry a mix command (so the edit rule, not the re-base rule, judges it)? */
function isMixSubmit(params: Record<string, unknown>): boolean {
  const isMix = (c: unknown): boolean => typeof c === 'string' && c.startsWith('mix.');
  if (params.command === 'intent.batch') {
    const intents = isRecord(params.params) && Array.isArray(params.params.intents) ? params.params.intents : [];
    return intents.some((m) => isRecord(m) && isMix(m.command));
  }
  return isMix(params.command);
}

/** Pure: an `intent.submit` of mix writes in edit mode: a lone one, or an `intent.batch` of ONLY the four. */
export function mixSubmitVerdict(params: Record<string, unknown>, ctx: TrialEditContext): TrialVerdict {
  const refuse = (why: string): TrialVerdict => ({ allow: false, reason: `intent.submit (edit mode): ${why}` });
  const env = envelopeRefusal(params);
  if (env) return refuse(env);
  if (params.command === 'intent.batch') {
    const outer = keyRefusal(params, ['command', 'params'], ['actor', 'group', 'baseSeq', 'batchId', 'firstBaseSeq', 'firstBaseEpoch']);
    if (outer) return refuse(outer);
    const inner = params.params;
    if (!isRecord(inner) || keyRefusal(inner, ['intents']) || !Array.isArray(inner.intents) || inner.intents.length === 0) return refuse('an empty or malformed batch');
    for (const [i, m] of inner.intents.entries()) {
      const why = mixIntentRefusal(m, ctx);
      if (why) return refuse(`intent ${i}: ${why} (a batch holds only the four mix writes)`);
    }
    return { allow: true, reason: `intent.submit (edit mode): a batch of ${inner.intents.length} mix writes`, edit: 'mix' };
  }
  const outer = keyRefusal(params, ['command', 'params'], ['actor', 'group', 'baseSeq', 'batchId', 'firstBaseSeq', 'firstBaseEpoch']);
  if (outer) return refuse(outer);
  const why = mixIntentRefusal({ command: params.command, params: params.params }, ctx);
  if (why) return refuse(why);
  return { allow: true, reason: `intent.submit (edit mode): ${String(params.command)}`, edit: 'mix' };
}

/** Pure: a panel bus strip write in edit mode: an EXISTING bus of the open document, exact keys, value in range. */
export function busStripVerdict(method: string, params: Record<string, unknown>, ctx: TrialEditContext): TrialVerdict {
  const rule = BUS_STRIP_METHODS.get(method);
  if (!rule) return { allow: false, reason: `${method} is not a bus strip write` };
  const refuse = (why: string): TrialVerdict => ({ allow: false, reason: `${method} (edit mode): ${why}` });
  const keys = keyRefusal(params, ['panelBusId', rule.key], ['actor', 'group']);
  if (keys) return refuse(keys);
  const env = envelopeRefusal(params);
  if (env) return refuse(env);
  if (typeof params.panelBusId !== 'string' || params.panelBusId === '') return refuse('panelBusId must be a uuid');
  const v = valueRefusal(rule.value, rule.key, params[rule.key]);
  if (v) return refuse(v);
  if (ctx.stripKind(params.panelBusId) !== 'bus') return refuse(`${params.panelBusId} is not an existing bus of the open document`);
  return { allow: true, reason: `${method} (edit mode): an existing bus`, edit: 'mix' };
}

/** Pure: the package path rule of `project.open` / `save` / `close` in edit mode. */
export function packageVerdict(method: string, params: Record<string, unknown>, edit: TrialEditConfig, ctx: TrialEditContext): TrialVerdict {
  if (method === 'project.open') {
    const keys = keyRefusal(params, ['path']);
    if (keys || typeof params.path !== 'string') return { allow: false, reason: `project.open (edit mode): ${keys ?? 'path must be a string'}` };
    const refuse = (why: string): TrialVerdict => ({ allow: false, reason: `project.open (edit mode): ${why}` });
    if (!path.isAbsolute(params.path)) return refuse('the path must be absolute');
    if (hasDotSegment(params.path)) return refuse('a path with a . or .. segment is refused');
    const roots = edit.protectedRoots ?? [];
    const given = normalizeTrialPackagePath(params.path);
    if (!edit.packagePaths.has(given)) return refuse(`only the package ${TRIAL_CORE_EDIT_PACKAGE_ENV} names`);
    if (underTrialProtectedRoot(given, roots)) return refuse('a path under the live S&S data or the album is refused');
    // At SEND time: the request's real path must be the package's real path (a symlink swapped since boot is refused).
    const resolve = ctx.realpath ?? ((): null => null);
    const real = resolve(params.path);
    if (real === null) return refuse('the path does not resolve');
    const realN = normalizeTrialPackagePath(real);
    if (underTrialProtectedRoot(realN, roots)) return refuse('the path resolves under the live S&S data or the album');
    if (edit.protectedIds && edit.protectedIds.size > 0) {
      if (!ctx.statId) return refuse('no stat at send, so the protected folders cannot be checked');
      try {
        if (trialUnderProtectedId(real, edit.protectedIds, ctx.statId, false)) return refuse('the path is inside the live S&S data or the album by its file identity');
      } catch {
        return refuse('a stat of the path or an ancestor failed, so the protected folders cannot be ruled out');
      }
    }
    const pkgReal = resolve(edit.packagePath ?? [...edit.packagePaths][0] ?? '');
    if (pkgReal === null || normalizeTrialPackagePath(pkgReal) !== realN) return refuse(`the path does not resolve to the package ${TRIAL_CORE_EDIT_PACKAGE_ENV} names`);
    return { allow: true, reason: 'project.open (edit mode): the edit package', edit: 'open' };
  }
  const keys = keyRefusal(params, []);
  if (keys) return { allow: false, reason: `${method} (edit mode): ${keys}` };
  const pkgReal = ctx.realpath?.(edit.packagePath ?? '') ?? null;
  const isPackage = ctx.openPath !== null && (edit.packagePaths.has(ctx.openPath) || (pkgReal !== null && normalizeTrialPackagePath(pkgReal) === ctx.openPath));
  if (!isPackage) {
    return { allow: false, reason: `${method} (edit mode): only while the package ${TRIAL_CORE_EDIT_PACKAGE_ENV} names is the one this guard let open` };
  }
  return { allow: true, reason: `${method} (edit mode): the edit package`, ...(method === 'project.close' ? { edit: 'close' as const } : {}) };
}

/** Pure: edit mode's verdict, or null when edit mode does not judge this method (the standard rules then do). */
export function editModeVerdict(method: string, params: Record<string, unknown>, edit: TrialEditConfig, ctx: TrialEditContext): TrialVerdict | null {
  if (method === 'intent.submit') return isMixSubmit(params) ? mixSubmitVerdict(params, ctx) : null;
  if (BUS_STRIP_METHODS.has(method)) return busStripVerdict(method, params, ctx);
  if (LEVEL_STREAMING_METHODS.has(method)) return { allow: true, reason: `${method} (edit mode): session meters only` };
  if (method === 'project.open' || EDIT_MODE_HARD_DENY_OVERRIDES.has(method)) return packageVerdict(method, params, edit, ctx);
  if (method === 'actions.append') return actionsAppendVerdict(params, edit, ctx);
  return null;
}

// ---------- guard 4: render mode (S-711) ----------

/** The stem recipe the app registers under (core-arrangement-transport.ts CORE_STEM_RECIPE; literal: leaf module). */
export const TRIAL_STEM_RECIPE = 'sas-app/arranger-stem-v1';

/** The render options a registered stem may carry (coreStemRenderOptions plus the device rate renderCoreStems adds). */
export const TRIAL_STEM_OPTION_KEYS: readonly string[] = Object.freeze([
  'loopBars', 'bpm', 'timeSigNumerator', 'timeSigDenominator', 'bitDepth', 'normaliseByRMS', 'peakLimitEnabled',
  'neutralizePan', 'neutralizeVolume', 'trackIds', 'sampleRate',
]);

/** S-711 r2: the free space a render needs on the scratch root's volume (disk is tight on this machine). */
export const TRIAL_RENDER_MIN_FREE_BYTES = 20 * 1024 ** 3;
/** S-711 r2: the most outputs one arrangement render may write (the core allows 256). */
export const TRIAL_RENDER_MAX_OUTPUTS = 64;
/** S-711 r2: the longest tail a render may add, seconds (the export's own bound). */
export const TRIAL_RENDER_MAX_TAIL_SECONDS = 30;

/** The keys `arrangement.renderStart` may carry (arr_render.rs `parse`), and an output's. */
const RENDER_START_KEYS: readonly string[] = ['path', 'busKeys', 'trackKeys', 'outputs', 'sampleRate', 'bitDepth', 'startSeconds', 'endSeconds', 'tailSeconds', 'allowIncomplete', 'blockFrames'];
const RENDER_OUTPUT_KEYS: readonly string[] = ['path', 'busKeys', 'trackKeys', 'preBus'];

/** The only hard-denied names render mode admits, under its rules (every other hard denial stays). */
export const RENDER_MODE_HARD_DENY_OVERRIDES: ReadonlySet<string> = new Set(['scene.renderOnly', 'arrangement.renderStart', 'arrangement.renderCancel']);

/** Every method whose verdict render mode changes, with its rule (the method table's render column). */
export const RENDER_MODE_RULES: ReadonlyMap<string, string> = new Map<string, string>([
  ['scene.renderOnly', `allow narrowly: only a layer stem registration (keys sceneId, options, register; register exactly {kind: 'stem', sceneId = sceneId, trackId, recipe: '${TRIAL_STEM_RECIPE}'}; options only the stem recipe's keys with trackIds = [trackId]; a scene and a track of the open document), only while the edit package is open (the stem lands in its arrangement/media.json and stems/), only when the core's render cache folder resolves under ${TRIAL_RENDER_OUT_ENV}, with 20 GiB free there, and only for a track with no enabled External slot unless ${TRIAL_RENDER_EXTERNALS_ENV}=1 (a stem render instantiates fresh instances of them)`],
  ['arrangement.play', 'allow narrowly: keys fromSeconds (finite, >= 0), arrangementId (a string); only while the edit package is open'],
  ['arrangement.stop', 'allow: keys returnToStart (boolean) only'],
  ['arrangement.setPosition', 'allow: keys seconds (finite, >= 0), rollIn (boolean) only'],
  ['arrangement.setLoopRange', 'allow narrowly: {clear: true} or {startFrame, endFrame} (whole frames, start < end), + arrangementId; only while the edit package is open (the loop is kept in its session file)'],
  ['arrangement.setRenderLock', 'allow: keys held (boolean), kind (a string) only; the session render lock (it stops playback)'],
  ['arrangement.setLevelStreaming', 'allow: keys enabled (boolean), intervalMs (a number) only; session meters'],
  ['arrangement.renderStart', `allow narrowly: path or outputs[] (at most ${TRIAL_RENDER_MAX_OUTPUTS}; keys as the core parses them), every output path absolute, no . or .. segment, its folder ${TRIAL_RENDER_OUT_ENV} itself or a folder this guard made under it (real path and dev:ino, rechecked at send), not in the edit package, not under the protected folders by string or file identity, and not an existing link or folder; tailSeconds 0..${TRIAL_RENDER_MAX_TAIL_SECONDS}, startSeconds / endSeconds finite and >= 0; 20 GiB free on the scratch root's volume; only while the edit package is open`],
  ['arrangement.renderStatus', 'allow: keys jobId (a string) only (read-only)'],
  ['arrangement.renderCancel', 'allow narrowly: keys jobId only, and only a job this guard let start'],
]);

/** Pure: is the package this guard let open the edit package? (the save / close rule of edit mode) */
function editPackageOpen(edit: TrialEditConfig, ctx: TrialEditContext): boolean {
  const pkgReal = ctx.realpath?.(edit.packagePath ?? '') ?? null;
  return ctx.openPath !== null && (edit.packagePaths.has(ctx.openPath) || (pkgReal !== null && normalizeTrialPackagePath(pkgReal) === ctx.openPath));
}

/** Pure: is a normalised path strictly inside a normalised folder (compared case-insensitively: refuse more)? */
function strictlyInside(p: string, dir: string): boolean {
  const lp = p.toLowerCase();
  const ld = dir.toLowerCase();
  return lp !== ld && (lp.startsWith(`${ld}/`) || ld === '/');
}

/**
 * Pure: a folder is a safe render destination at send time. The scratch root must still be the folder of boot (its
 * real path AND its dev:ino); the folder must not be under a D-452 folder by string or identity, nor in the edit
 * package. `mode`:
 * - `exact` (a render output's folder, an export's folder): the folder's real path is the root's own, or a folder THIS
 *   guard made under it ({@link trialMakeRenderFolder}, matched by real path and dev:ino), so no folder swapped in
 *   after the check is ever written to;
 * - `under` (the core's render cache, made by the app at the core launch): strictly under the root's real path.
 * Returns the refusal, or null.
 */
function renderFolderRefusal(folder: string, edit: TrialEditConfig, render: TrialRenderConfig, ctx: TrialEditContext, mode: 'exact' | 'under'): string | null {
  const resolve = ctx.realpath ?? ((): null => null);
  const roots = edit.protectedRoots ?? [];
  if (!path.isAbsolute(folder) || hasDotSegment(folder)) return 'it must be absolute, with no . or .. segment';
  if (underTrialProtectedRoot(normalizeTrialPackagePath(folder), roots)) return 'it is under the live S&S data or the album';
  const outNow = resolve(render.outPath);
  if (outNow === null || normalizeTrialPackagePath(outNow) !== render.outReal) return `${TRIAL_RENDER_OUT_ENV} no longer resolves to the folder it named at boot`;
  if (!ctx.statId || !render.outId) return 'no stat at send, so the scratch root cannot be identified';
  let outIdNow: string;
  try {
    outIdNow = ctx.statId(render.outReal);
  } catch {
    return `${TRIAL_RENDER_OUT_ENV} cannot be stat'ed`;
  }
  if (outIdNow !== render.outId) return `${TRIAL_RENDER_OUT_ENV} is not the folder it was at boot (its file identity changed)`;
  const real = resolve(folder);
  if (real === null) return 'its folder does not resolve';
  const realN = normalizeTrialPackagePath(real);
  if (underTrialProtectedRoot(realN, roots)) return 'it resolves under the live S&S data or the album';
  const pkgReal = resolve(edit.packagePath ?? '');
  const pkgN = pkgReal !== null ? normalizeTrialPackagePath(pkgReal) : null;
  if (pkgN !== null && (realN.toLowerCase() === pkgN.toLowerCase() || strictlyInside(realN, pkgN))) return 'it is inside the edit package';
  if (mode === 'exact') {
    let id: string;
    try {
      id = ctx.statId(realN);
    } catch {
      return 'its folder cannot be stat\'ed';
    }
    const isRoot = realN === render.outReal && id === render.outId;
    const made = ctx.renderFolders?.get(realN);
    if (!isRoot && !(made !== undefined && made === id)) return `it is neither ${TRIAL_RENDER_OUT_ENV} itself nor a folder this guard made under it`;
  } else if (!strictlyInside(realN, render.outReal)) {
    return `it is not under ${TRIAL_RENDER_OUT_ENV}`;
  }
  if (edit.protectedIds && edit.protectedIds.size > 0) {
    try {
      if (trialUnderProtectedId(real, edit.protectedIds, ctx.statId, false)) return 'it is inside the live S&S data or the album by its file identity';
    } catch {
      return 'a stat of it or an ancestor failed, so the protected folders cannot be ruled out';
    }
  }
  return null;
}

/** Pure: the scratch root's volume has at least {@link TRIAL_RENDER_MIN_FREE_BYTES} free, or why not. */
function freeSpaceRefusal(render: TrialRenderConfig, ctx: TrialEditContext): string | null {
  const free = ctx.freeBytes ? ctx.freeBytes(render.outReal) : null;
  if (free === null || !Number.isFinite(free)) return 'the free space of the scratch root\'s volume is unknown';
  if (free < TRIAL_RENDER_MIN_FREE_BYTES) return `only ${(free / 1024 ** 3).toFixed(1)} GiB free on the scratch root's volume (a render needs ${TRIAL_RENDER_MIN_FREE_BYTES / 1024 ** 3} GiB)`;
  return null;
}

/** Pure: one render output path, or why not. */
function renderOutputRefusal(p: unknown, edit: TrialEditConfig, render: TrialRenderConfig, ctx: TrialEditContext): string | null {
  if (typeof p !== 'string' || p === '') return 'path must be a string';
  if (!path.isAbsolute(p)) return 'the path must be absolute';
  if (hasDotSegment(p)) return 'a path with a . or .. segment is refused';
  const folder = renderFolderRefusal(path.dirname(p), edit, render, ctx, 'exact');
  if (folder) return `${p}: ${folder}`;
  const kind = ctx.lstatKind ? ctx.lstatKind(p) : 'other';
  if (kind === 'other') return `${p}: an existing link, folder or unreadable path is refused`;
  return null;
}

/** Pure: a finite number at or above `min`. */
function finiteAtLeast(v: unknown, min: number): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v >= min;
}

/** Pure: `scene.renderOnly` in render mode: a layer stem registration of the open edit package, nothing else. */
export function stemRenderVerdict(params: Record<string, unknown>, edit: TrialEditConfig, render: TrialRenderConfig, ctx: TrialEditContext): TrialVerdict {
  const refuse = (why: string): TrialVerdict => ({ allow: false, reason: `scene.renderOnly (render mode): ${why}` });
  const keys = keyRefusal(params, ['sceneId', 'options', 'register']);
  if (keys) return refuse(keys);
  const { sceneId, options, register } = params;
  if (typeof sceneId !== 'string' || sceneId === '') return refuse('sceneId must be a uuid');
  if (!isPlainObject(register)) return refuse('register must be an object (only a stem registration renders)');
  const rk = keyRefusal(register, ['kind', 'sceneId', 'trackId', 'recipe']);
  if (rk) return refuse(`register: ${rk}`);
  if (register.kind !== 'stem') return refuse('register.kind must be stem');
  if (register.sceneId !== sceneId) return refuse('register.sceneId must be the sceneId');
  if (typeof register.trackId !== 'string' || register.trackId === '') return refuse('register.trackId must be a uuid');
  if (register.recipe !== TRIAL_STEM_RECIPE) return refuse(`register.recipe must be ${TRIAL_STEM_RECIPE}`);
  if (!isPlainObject(options)) return refuse('options must be an object');
  const extra = Object.keys(options).filter((k) => !TRIAL_STEM_OPTION_KEYS.includes(k));
  if (extra.length > 0) return refuse(`options: unexpected key ${extra.join(', ')}`);
  if (!Array.isArray(options.trackIds) || options.trackIds.length !== 1 || options.trackIds[0] !== register.trackId) return refuse('options.trackIds must be [register.trackId]');
  if (ctx.stripKind(sceneId) !== 'scene') return refuse(`${sceneId} is not a scene of the open document`);
  if (ctx.stripKind(register.trackId) !== 'track') return refuse(`${register.trackId} is not a track of the open document`);
  if (!editPackageOpen(edit, ctx)) return refuse(`only while the package ${TRIAL_CORE_EDIT_PACKAGE_ENV} names is the one this guard let open`);
  const cache = ctx.renderCacheDir ?? null;
  if (cache === null) return refuse('the core\'s render cache folder is unknown');
  const cacheWhy = renderFolderRefusal(cache, edit, render, ctx, 'under');
  if (cacheWhy) return refuse(`the core's render cache folder ${cache}: ${cacheWhy}`);
  // r3 (NIT): the track must be in the scene the request names, whatever the opt-in says
  const n = ctx.enabledExternals ? ctx.enabledExternals(sceneId, register.trackId) : null;
  if (n === null) return refuse(`${register.trackId} is not a track of the scene ${sceneId} (or its chain cannot be read)`);
  // r2 (red team LOW/INFO): a stem render hosts FRESH instances of the track's enabled External slots (render_job.rs
  // prepare_fresh_all); only with SAS_TRIAL_RENDER_EXTERNALS=1 is that allowed.
  if (!render.externals) {
    if (n > 0) return refuse(`the track has ${n} enabled External plugin(s), which a stem render instantiates; set ${TRIAL_RENDER_EXTERNALS_ENV}=1 to allow it for this run`);
  }
  const space = freeSpaceRefusal(render, ctx);
  if (space) return refuse(space);
  return { allow: true, reason: 'scene.renderOnly (render mode): a layer stem of the edit package' };
}

/** Pure: `arrangement.renderStart` in render mode: every output under the scratch root. */
export function arrangementRenderVerdict(params: Record<string, unknown>, edit: TrialEditConfig, render: TrialRenderConfig, ctx: TrialEditContext): TrialVerdict {
  const refuse = (why: string): TrialVerdict => ({ allow: false, reason: `arrangement.renderStart (render mode): ${why}` });
  const keys = keyRefusal(params, [], RENDER_START_KEYS);
  if (keys) return refuse(keys);
  const hasOutputs = params.outputs !== undefined && params.outputs !== null;
  if (hasOutputs === (params.path !== undefined)) return refuse('exactly one of path or outputs');
  if (hasOutputs && (params.busKeys !== undefined || params.trackKeys !== undefined)) return refuse('busKeys / trackKeys go inside outputs[]');
  const paths: unknown[] = [];
  if (hasOutputs) {
    if (!Array.isArray(params.outputs) || params.outputs.length === 0 || params.outputs.length > TRIAL_RENDER_MAX_OUTPUTS) return refuse(`outputs must be 1-${TRIAL_RENDER_MAX_OUTPUTS} objects`);
    for (const [i, o] of params.outputs.entries()) {
      if (!isPlainObject(o)) return refuse(`outputs[${i}] must be an object`);
      const ok = keyRefusal(o, ['path'], RENDER_OUTPUT_KEYS);
      if (ok) return refuse(`outputs[${i}]: ${ok}`);
      paths.push(o.path);
    }
  } else {
    paths.push(params.path);
  }
  // r2 (red team MEDIUM): the render's size is bounded: a finite tail of at most 30 s, a finite start and end >= 0
  if (params.tailSeconds !== undefined && !(finiteAtLeast(params.tailSeconds, 0) && (params.tailSeconds as number) <= TRIAL_RENDER_MAX_TAIL_SECONDS)) {
    return refuse(`tailSeconds must be a finite number from 0 to ${TRIAL_RENDER_MAX_TAIL_SECONDS}`);
  }
  for (const k of ['startSeconds', 'endSeconds'] as const) {
    if (params[k] !== undefined && !finiteAtLeast(params[k], 0)) return refuse(`${k} must be a finite number >= 0`);
  }
  if (params.startSeconds !== undefined && params.endSeconds !== undefined && (params.startSeconds as number) >= (params.endSeconds as number)) return refuse('startSeconds must be before endSeconds');
  for (const p of paths) {
    const why = renderOutputRefusal(p, edit, render, ctx);
    if (why) return refuse(why);
  }
  const space = freeSpaceRefusal(render, ctx);
  if (space) return refuse(space);
  if (!editPackageOpen(edit, ctx)) return refuse(`only while the package ${TRIAL_CORE_EDIT_PACKAGE_ENV} names is the one this guard let open`);
  return { allow: true, reason: `arrangement.renderStart (render mode): ${paths.length} output(s) under ${TRIAL_RENDER_OUT_ENV}`, edit: 'render' };
}

/**
 * Pure: render mode's verdict, or null when it does not judge this method. Every other `arrangement.*` method that is
 * not a named read is refused here (an env extra can never add an arrangement write while render mode is on).
 */
export function renderModeVerdict(method: string, params: Record<string, unknown>, edit: TrialEditConfig, render: TrialRenderConfig, ctx: TrialEditContext): TrialVerdict | null {
  const refuse = (why: string): TrialVerdict => ({ allow: false, reason: `${method} (render mode): ${why}` });
  const ok = (why: string): TrialVerdict => ({ allow: true, reason: `${method} (render mode): ${why}` });
  const shaped = (required: readonly string[], optional: readonly string[], check: () => string | null): TrialVerdict => {
    const k = keyRefusal(params, required, optional);
    if (k) return refuse(k);
    const c = check();
    return c ? refuse(c) : ok(RENDER_MODE_RULES.get(method)?.split(':')[0] ?? 'allowed');
  };
  switch (method) {
    case 'scene.renderOnly':
      return stemRenderVerdict(params, edit, render, ctx);
    case 'arrangement.renderStart':
      return arrangementRenderVerdict(params, edit, render, ctx);
    case 'arrangement.play':
      return shaped([], ['fromSeconds', 'arrangementId'], () => {
        if (params.fromSeconds !== undefined && !finiteAtLeast(params.fromSeconds, 0)) return 'fromSeconds must be a finite number >= 0';
        if (params.arrangementId !== undefined && typeof params.arrangementId !== 'string') return 'arrangementId must be a string';
        return editPackageOpen(edit, ctx) ? null : `only while the package ${TRIAL_CORE_EDIT_PACKAGE_ENV} names is open`;
      });
    case 'arrangement.stop':
      return shaped([], ['returnToStart'], () => (params.returnToStart !== undefined && typeof params.returnToStart !== 'boolean' ? 'returnToStart must be a boolean' : null));
    case 'arrangement.setPosition':
      return shaped(['seconds'], ['rollIn'], () => {
        if (!finiteAtLeast(params.seconds, 0)) return 'seconds must be a finite number >= 0';
        return params.rollIn !== undefined && typeof params.rollIn !== 'boolean' ? 'rollIn must be a boolean' : null;
      });
    case 'arrangement.setLoopRange':
      return shaped([], ['clear', 'startFrame', 'endFrame', 'arrangementId'], () => {
        if (params.arrangementId !== undefined && typeof params.arrangementId !== 'string') return 'arrangementId must be a string';
        if (params.clear !== undefined) {
          if (params.clear !== true || params.startFrame !== undefined || params.endFrame !== undefined) return 'clear must be true and alone';
        } else if (!Number.isInteger(params.startFrame) || !Number.isInteger(params.endFrame) || (params.startFrame as number) < 0 || (params.startFrame as number) >= (params.endFrame as number)) {
          return 'startFrame and endFrame must be whole frames, 0 <= start < end';
        }
        return editPackageOpen(edit, ctx) ? null : `only while the package ${TRIAL_CORE_EDIT_PACKAGE_ENV} names is open`;
      });
    case 'arrangement.setRenderLock':
      return shaped(['held'], ['kind'], () => (typeof params.held !== 'boolean' ? 'held must be a boolean' : params.kind !== undefined && typeof params.kind !== 'string' ? 'kind must be a string' : null));
    case 'arrangement.setLevelStreaming':
      return shaped(['enabled'], ['intervalMs'], () => (typeof params.enabled !== 'boolean' ? 'enabled must be a boolean' : params.intervalMs !== undefined && !finiteAtLeast(params.intervalMs, 0) ? 'intervalMs must be a finite number >= 0' : null));
    case 'arrangement.renderStatus':
      return shaped(['jobId'], [], () => (typeof params.jobId !== 'string' || params.jobId === '' ? 'jobId must be a string' : null));
    case 'arrangement.renderCancel':
      return shaped(['jobId'], [], () => (typeof params.jobId !== 'string' || !(ctx.renderJobs ?? new Set<string>()).has(params.jobId) ? 'only a render job this guard let start' : null));
    default:
      if (method.startsWith('arrangement.') && !EXPLICIT_ALLOW.has(method)) return refuse(isHardDenied(method) ?? 'arrangement writes stay refused in render mode');
      return null;
  }
}

/**
 * Pure (S-711): render mode's config from its two env values, or null; plus what was ignored. Render mode needs edit
 * mode on (so the allowlist too), `arrangement`, and a scratch root (absolute, no . or .. segment, existing) that is
 * not under (by string or file identity) a D-452 folder and contains neither the real home nor a D-452 folder.
 */
export function parseTrialRender(
  renderAllow: string | undefined,
  outRoot: string | undefined,
  edit: TrialEditConfig | null,
  packaged: boolean,
  realpath: (p: string) => string | null = () => null,
  realHome?: string | null,
  statId?: TrialStatId,
  externals?: string
): { render: TrialRenderConfig | null; ignored: string[] } {
  const a = renderAllow?.trim() ?? '';
  const out = outRoot?.trim() ?? '';
  const off = (why: string): { render: null; ignored: string[] } => ({ render: null, ignored: [`${TRIAL_CORE_RENDER_ALLOW_ENV}: ${why}: render mode stays off`] });
  if (a === '') return { render: null, ignored: out !== '' ? [`${TRIAL_RENDER_OUT_ENV} applies only with ${TRIAL_CORE_RENDER_ALLOW_ENV}=arrangement`] : [] };
  if (packaged) return { render: null, ignored: [`${TRIAL_CORE_RENDER_ALLOW_ENV} is ignored in a packaged app`] };
  if (!edit) return off(`it applies only with edit mode (${TRIAL_CORE_EDIT_ALLOW_ENV}=mix and ${TRIAL_CORE_EDIT_PACKAGE_ENV})`);
  if (a !== 'arrangement') return off(`${a} is not arrangement`);
  if (out === '' || !path.isAbsolute(out)) return off(`it needs ${TRIAL_RENDER_OUT_ENV}=<an absolute scratch folder>`);
  if (hasDotSegment(out)) return off(`${TRIAL_RENDER_OUT_ENV} has a . or .. segment`);
  if (realHome === null || realHome === undefined) return off('the real home cannot be read, so the protected folders are unknown');
  const roots = edit.protectedRoots ?? trialProtectedRoots(realHome);
  const given = normalizeTrialPackagePath(out);
  const real = realpath(out);
  if (real === null) return off(`${TRIAL_RENDER_OUT_ENV} does not exist`);
  const realN = normalizeTrialPackagePath(real);
  const d452 = `${TRIAL_RENDER_OUT_ENV} is under the live S&S data or the album`;
  if (underTrialProtectedRoot(given, roots) || underTrialProtectedRoot(realN, roots)) return off(d452);
  const homeN = normalizeTrialPackagePath(realpath(realHome) ?? realHome);
  const holds = (outer: string, p: string): boolean => p.toLowerCase() === outer.toLowerCase() || strictlyInside(p, outer);
  if ([given, realN].some((o) => holds(o, homeN) || roots.some((r) => holds(o, r)))) return off(`${TRIAL_RENDER_OUT_ENV} holds the real home or a protected folder`);
  let outId: string | undefined;
  if (statId) {
    try {
      outId = statId(real);
      const ids = edit.protectedIds ?? trialProtectedRootIds(roots, statId);
      if (trialUnderProtectedId(real, ids, statId, false)) return off(d452);
      const outIds = new Set([statId(real)]);
      for (const inner of [realHome, ...roots]) if (trialUnderProtectedId(inner, outIds, statId, true)) return off(`${TRIAL_RENDER_OUT_ENV} holds the real home or a protected folder (by file identity)`);
    } catch (err: unknown) {
      return off(`a protected folder's stat failed (${errCode(err) ?? 'error'})`);
    }
  }
  const ext = externals?.trim() ?? '';
  return { render: { mode: 'arrangement', outPath: given, outReal: realN, ...(outId ? { outId } : {}), externals: ext === '1' }, ignored: ext !== '' && ext !== '1' ? [`${TRIAL_RENDER_EXTERNALS_ENV}=${ext} is not 1: External plugins stay off for stem renders`] : [] };
}

/** No document: no strip is known (fail closed). */
const NO_EDIT_CONTEXT: TrialEditContext = { stripKind: () => null, openPath: null };

/**
 * Pure: the allowlist's verdict on one request to a non-C++ peer. Order: edit mode's own methods (when on), hard deny,
 * the two narrow rules, the named allows, the env extras, else refused (an unknown method included).
 */
export function classifyCoreMethod(
  method: string,
  params: Record<string, unknown>,
  cfg: TrialAllowConfig,
  state: TrialAllowanceState = new Map(),
  ctx: TrialEditContext = NO_EDIT_CONTEXT
): TrialVerdict {
  // S-704: edit mode judges its own methods first (it admits hard-denied names only in EDIT_MODE_HARD_DENY_OVERRIDES).
  if (cfg.edit) {
    const e = editModeVerdict(method, params, cfg.edit, ctx);
    if (e) return e;
    // S-711: render mode next (it admits hard-denied names only in RENDER_MODE_HARD_DENY_OVERRIDES).
    if (cfg.render) {
      const r = renderModeVerdict(method, params, cfg.edit, cfg.render, ctx);
      if (r) return r;
    }
  }
  const hard = isHardDenied(method);
  if (hard) return { allow: false, reason: hard };
  if (method === 'track.unfreezeSwap') return unfreezeVerdict(params, cfg.unfreezeTrackId, state);
  if (method === 'intent.submit') return rebaseSubmitVerdict(params, cfg.unfreezeTrackId, state);
  const named = EXPLICIT_ALLOW.get(method);
  if (named) return { allow: true, reason: named };
  if (cfg.extras.has(method)) return { allow: true, reason: `added by ${TRIAL_CORE_METHOD_ALLOW_ENV}` };
  return { allow: false, reason: 'not on the trial allowlist' };
}

/** Pure: the allowlist config from the env, or null when the guard is off; plus what was ignored. */
export function parseTrialAllow(allow: string | undefined, unfreeze: string | undefined, packaged: boolean): { cfg: TrialAllowConfig | null; ignored: string[] } {
  if (allow === undefined || allow.trim() === '') {
    return { cfg: null, ignored: unfreeze && unfreeze.trim() !== '' ? [`${TRIAL_CORE_UNFREEZE_ALLOW_ENV} applies only with ${TRIAL_CORE_METHOD_ALLOW_ENV}`] : [] };
  }
  if (packaged) return { cfg: null, ignored: [`${TRIAL_CORE_METHOD_ALLOW_ENV} is ignored in a packaged app`] };
  const extras = new Set<string>();
  const ignored: string[] = [];
  for (const raw of allow.split(',')) {
    const m = raw.trim();
    if (m === '' || m === '1' || m === '0') continue;
    const hard = isHardDenied(m);
    // S-731 (#74): the song's action log is written only in edit mode (its own narrow rule), and never compacted.
    if (hard || m === 'intent.submit' || m === 'track.unfreezeSwap' || m === 'actions.append' || m === 'actions.compact') {
      ignored.push(`${TRIAL_CORE_METHOD_ALLOW_ENV}: ${m} cannot be added (${hard ?? 'it has its own narrow rule'})`);
      continue;
    }
    extras.add(m);
  }
  const u = unfreeze?.trim() ?? '';
  return { cfg: { extras, unfreezeTrackId: u === '' ? null : u }, ignored };
}

/**
 * Pure (S-704): edit mode's config from its two env values, or null; plus what was ignored. Edit mode needs the
 * allowlist on, `mix`, and an absolute package path with no `.`/`..` segment that is not (nor resolves) under the D-452
 * folders of `realHome` (the process passes os.userInfo().homedir; null = unreadable: off); it is ignored in a packaged
 * app. `realpath` (the process passes fs.realpathSync) adds the package's real path to the accepted forms.
 */
export function parseTrialEdit(
  editAllow: string | undefined,
  editPackage: string | undefined,
  allowlistOn: boolean,
  packaged: boolean,
  realpath: (p: string) => string | null = () => null,
  realHome?: string | null,
  statId?: TrialStatId
): { edit: TrialEditConfig | null; ignored: string[] } {
  const a = editAllow?.trim() ?? '';
  const pkg = editPackage?.trim() ?? '';
  if (a === '') return { edit: null, ignored: pkg !== '' ? [`${TRIAL_CORE_EDIT_PACKAGE_ENV} applies only with ${TRIAL_CORE_EDIT_ALLOW_ENV}=mix`] : [] };
  if (packaged) return { edit: null, ignored: [`${TRIAL_CORE_EDIT_ALLOW_ENV} is ignored in a packaged app`] };
  if (!allowlistOn) return { edit: null, ignored: [`${TRIAL_CORE_EDIT_ALLOW_ENV} applies only with ${TRIAL_CORE_METHOD_ALLOW_ENV}`] };
  if (a !== 'mix') return { edit: null, ignored: [`${TRIAL_CORE_EDIT_ALLOW_ENV}=${a} is not mix`] };
  if (pkg === '' || !path.isAbsolute(pkg)) return { edit: null, ignored: [`${TRIAL_CORE_EDIT_ALLOW_ENV}=mix needs ${TRIAL_CORE_EDIT_PACKAGE_ENV}=<an absolute package path>`] };
  // The process always passes the real home; null (unreadable) keeps edit mode off (fail closed, D-452).
  if (realHome === null) return { edit: null, ignored: [`${TRIAL_CORE_EDIT_ALLOW_ENV}: the real home cannot be read, so the protected folders are unknown: edit mode stays off`] };
  const roots = realHome ? trialProtectedRoots(realHome) : [];
  const given = normalizeTrialPackagePath(pkg);
  const forbidden = `${TRIAL_CORE_EDIT_PACKAGE_ENV} is under the live S&S data or the album: edit mode stays off`;
  if (hasDotSegment(pkg) || underTrialProtectedRoot(given, roots)) {
    return { edit: null, ignored: [hasDotSegment(pkg) ? `${TRIAL_CORE_EDIT_PACKAGE_ENV} has a . or .. segment: edit mode stays off` : forbidden] };
  }
  const forms = new Set([given]);
  const real = realpath(pkg);
  if (real) {
    if (underTrialProtectedRoot(normalizeTrialPackagePath(real), roots)) return { edit: null, ignored: [forbidden] };
    forms.add(normalizeTrialPackagePath(real));
  }
  const edit: TrialEditConfig = { mode: 'mix', packagePaths: forms, packagePath: given, protectedRoots: roots };
  if (statId) {
    // D-452 MED-1: identity by stat (firmlink aliases share it); a stat error other than "missing" keeps edit mode off.
    try {
      const ids = trialProtectedRootIds(roots, statId);
      if (trialUnderProtectedId(real ?? given, ids, statId, true)) return { edit: null, ignored: [forbidden] };
      edit.protectedIds = ids;
    } catch (err: unknown) {
      return { edit: null, ignored: [`${TRIAL_CORE_EDIT_ALLOW_ENV}: a protected folder's stat failed (${errCode(err) ?? 'error'}): edit mode stays off`] };
    }
  }
  return { edit, ignored: [] };
}

/** The REAL home (the account's, not $HOME), or null when it cannot be read (then no root is known: see the tests). */
function realHomeOrNull(): string | null {
  try {
    return os.userInfo().homedir;
  } catch {
    return null;
  }
}

/** The stat identity of a path (stat only, bigint so a large inode is exact); throws as fs.statSync does. */
function statIdentity(p: string): string {
  const st = fs.statSync(p, { bigint: true });
  return `${st.dev}:${st.ino}`;
}

let freeBytesOverride: ((p: string) => number | null) | null = null;

/** Tests only: the free space the guard reads (null: the real statfs). */
export function _setTrialFreeBytesForTests(fn: ((p: string) => number | null) | null): void {
  if (!process.env.JEST_WORKER_ID) throw new Error('_setTrialFreeBytesForTests is for jest only');
  freeBytesOverride = fn;
}

/** S-711 r2: free bytes on the volume holding `p` (statfs), or null. */
function freeBytes(p: string): number | null {
  if (freeBytesOverride) return freeBytesOverride(p);
  try {
    const st = fs.statfsSync(p);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}

/** S-711: what is at a path without following a link: missing, a regular file, or anything else (refused). */
function lstatKind(p: string): 'missing' | 'file' | 'other' {
  try {
    return fs.lstatSync(p).isFile() ? 'file' : 'other';
  } catch (err: unknown) {
    return errCode(err) === 'ENOENT' ? 'missing' : 'other';
  }
}

function realpathOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

// ---------- process state ----------

let scanIgnoredLogged = false;
let allowCache: { key: string; cfg: TrialAllowConfig | null } | null = null;
const allowances = new Map<TrialAllowance, 'reserved' | 'spent'>();
/** S-704: the package edit mode let open (normalised), until its close is answered. */
let editOpenPath: string | null = null;
/** S-704: every accepted mix write's reply seq this run (the groundwork of a later intent.history rule). */
const acceptedMixSeqs: Array<{ method: string; seq: number }> = [];
/** S-711: the render jobs render mode let start (renderCancel names only these). */
const renderJobs = new Set<string>();
/** S-711 r2: the render folders this guard made (real path -> dev:ino). */
const renderFolders = new Map<string, string>();
/** S-711: the engine core's render cache folder, as the engine manager passed it at the core's launch. */
let coreRenderCacheDir: string | null = null;

/**
 * S-711: the engine manager notes the render cache folder it passes the core (audio-engine-manager.ts, the core
 * launch). Render mode admits a stem render only when this folder resolves under the scratch root; unnoted = refused.
 */
export function noteTrialCoreRenderCacheDir(dir: string | null): void {
  coreRenderCacheDir = dir;
}

/** This process: the trial core mode (SAS_TRIAL_NO_CORE_PLUGIN_SCAN=1 in a dev app, or --no-plugin-scan in any). An ignored value is logged once. */
export function trialCoreModeOn(): boolean {
  if (smokeEnabled() || noPluginScanAsked()) return true;
  const r = oneSwitch(TRIAL_NO_CORE_PLUGIN_SCAN_ENV, process.env[TRIAL_NO_CORE_PLUGIN_SCAN_ENV], isPackagedApp());
  if (r.ignored && !scanIgnoredLogged) {
    scanIgnoredLogged = true;
    console.warn(`[TrialCoreGuards] ${r.ignored}`);
  }
  return r.on;
}

/** Guard 1 at a sender: true = do not send this `plugin.scan` to the core (one log line per suppressed scan). */
export function suppressCorePluginScan(where: string): boolean {
  if (!trialCoreModeOn()) return false;
  console.warn(`[TrialCoreGuards] ${noPluginScanAsked() ? NO_PLUGIN_SCAN_FLAG : `${TRIAL_NO_CORE_PLUGIN_SCAN_ENV}=1`}: plugin.scan to the engine core suppressed (${where})`);
  return true;
}

function allowConfig(): TrialAllowConfig | null {
  return allowConfigWith((line) => console.warn(line));
}

function allowConfigWith(warn: (line: string) => void): TrialAllowConfig | null {
  const allow = process.env[TRIAL_CORE_METHOD_ALLOW_ENV];
  const unfreeze = process.env[TRIAL_CORE_UNFREEZE_ALLOW_ENV];
  const editAllow = process.env[TRIAL_CORE_EDIT_ALLOW_ENV];
  const editPackage = process.env[TRIAL_CORE_EDIT_PACKAGE_ENV];
  const renderAllow = process.env[TRIAL_CORE_RENDER_ALLOW_ENV];
  const renderOut = process.env[TRIAL_RENDER_OUT_ENV];
  const renderExternals = process.env[TRIAL_RENDER_EXTERNALS_ENV];
  const blank = (v: string | undefined): boolean => v === undefined || v.trim() === '';
  if ([allow, unfreeze, editAllow, editPackage, renderAllow, renderOut, renderExternals].every(blank)) return null;
  const packaged = isPackagedApp();
  const key = [allow, unfreeze, editAllow, editPackage, renderAllow, renderOut, renderExternals].map((v) => v ?? '').join('\u0000') + `\u0000${packaged}`;
  if (allowCache && allowCache.key === key) return allowCache.cfg;
  const parsed = parseTrialAllow(allow, unfreeze, packaged);
  for (const line of parsed.ignored) warn(`[TrialCoreGuards] ${line}`);
  const editParsed =
    process.platform === 'win32' && parsed.cfg !== null && !blank(editAllow)
      ? { edit: null, ignored: [TRIAL_EDIT_UNPROTECTED_ON_WINDOWS] }
      : parseTrialEdit(editAllow, editPackage, parsed.cfg !== null, packaged, realpathOrNull, realHomeOrNull(), statIdentity);
  for (const line of editParsed.ignored) warn(`[TrialCoreGuards] ${line}`);
  const renderParsed = parseTrialRender(renderAllow, renderOut, parsed.cfg ? editParsed.edit : null, packaged, realpathOrNull, realHomeOrNull(), statIdentity, renderExternals);
  for (const line of renderParsed.ignored) warn(`[TrialCoreGuards] ${line}`);
  const cfg = parsed.cfg && editParsed.edit ? { ...parsed.cfg, edit: editParsed.edit, render: renderParsed.render } : parsed.cfg;
  if (cfg) {
    const extra = cfg.extras.size > 0 ? ` + ${[...cfg.extras].join(', ')}` : '';
    const unf = cfg.unfreezeTrackId ? `; one unfreeze of ${cfg.unfreezeTrackId}` : '; no unfreeze';
    warn(`[TrialCoreGuards] ${TRIAL_CORE_METHOD_ALLOW_ENV}: active, the engine core serves the trial allowlist only${extra}${unf}`);
    if (cfg.edit) warn(trialEditBootLine(cfg.edit));
    if (cfg.render) warn(trialRenderBootLine(cfg.render));
  }
  allowCache = { key, cfg };
  return cfg;
}

/**
 * Edit mode (and render mode, which needs it) stays off on Windows: {@link trialProtectedRoots} names only the macOS
 * folders of the live data, so a trial could write into the live ones under AppData unnoticed. It goes once that list
 * names them, tested by real path, letter case and 8.3 short name.
 */
export const TRIAL_EDIT_UNPROTECTED_ON_WINDOWS = `${TRIAL_CORE_EDIT_ALLOW_ENV}: on Windows the live S&S folders are not protected from a trial yet: edit mode stays off`;

/** S-704: edit mode's boot line (a trial driver asserts on it). */
export function trialEditBootLine(edit: TrialEditConfig): string {
  return `[TrialCoreGuards] ${TRIAL_CORE_EDIT_ALLOW_ENV}=mix: edit mode, track/bus/scene level, pan, mute, solo + meters + save/close of ${[...edit.packagePaths].join(' (= ')}${edit.packagePaths.size > 1 ? ')' : ''} only; undo/redo refused`;
}

/** S-711: render mode's boot line (a trial driver asserts on it). */
export function trialRenderBootLine(render: TrialRenderConfig): string {
  return `[TrialCoreGuards] ${TRIAL_CORE_RENDER_ALLOW_ENV}=arrangement: render mode, layer stems into the edit package + arrangement play/stop + renders under ${render.outReal} only; arrangement writes, undo/redo and plugin state refused`;
}

/** S-711: is render mode on in this process? */
export function trialRenderModeActive(): boolean {
  return Boolean(allowConfig()?.render);
}

/** The send-time context of render mode's folder checks (the gate's, without a document). */
function renderFolderContext(): TrialEditContext {
  return { stripKind: () => null, openPath: editOpenPath, realpath: realpathOrNull, statId: statIdentity, renderFolders, lstatKind, freeBytes };
}

/**
 * S-711 r2 (red team HIGH): the app-side check of a folder a render will write into (the export's `path`), BEFORE any
 * filesystem effect. Null = not a trial run (the allowlist is off): the caller goes on as before. Otherwise a refusal,
 * or `{ok}`: the allowlist on and render mode off refuses every export; render mode admits only the scratch root
 * itself or a folder this guard made under it, with the free-space floor.
 */
export function trialRenderFolderRefusal(parent: string): { refused: string } | { ok: true } | null {
  const cfg = allowConfig();
  if (!cfg) return null;
  if (!cfg.edit || !cfg.render) return { refused: `an export is refused in this trial run (${TRIAL_CORE_METHOD_ALLOW_ENV}) unless ${TRIAL_CORE_RENDER_ALLOW_ENV}=arrangement is on` };
  const why = renderFolderRefusal(parent, cfg.edit, cfg.render, renderFolderContext(), 'exact');
  if (why) return { refused: `${parent}: ${why}` };
  const space = freeSpaceRefusal(cfg.render, renderFolderContext());
  return space ? { refused: space } : { ok: true };
}

/**
 * S-711 r3: is the folder just made `<parentReal>/<name>` in the checked parent (its real parent's path AND dev:ino)?
 * The refusal, or null. Pure over the two probes.
 */
export function madeFolderRefusal(made: string, parentReal: string, parentId: string, realpath: (p: string) => string | null, statId: TrialStatId): string | null {
  const real = realpath(made);
  if (real === null) return 'the new folder does not resolve';
  const up = normalizeTrialPackagePath(path.dirname(real));
  if (up !== parentReal) return 'the new folder is not in the folder that was checked';
  try {
    if (statId(up) !== parentId) return 'the folder that was checked was replaced while the new folder was made';
  } catch {
    return 'the checked folder cannot be stat\'ed';
  }
  return null;
}

/**
 * S-711 r2/r3: make ONE new folder directly in a folder {@link trialRenderFolderRefusal} admits (never recursive, never
 * an existing one), as `<the checked parent's real path>/<name>`; then check that it landed there (real parent path and
 * dev:ino), else remove it (empty, so rmdir) and throw. Remembered by real path and dev:ino, so a render may write in it
 * and {@link trialRemoveRenderFolder} may remove it. Returns its real path.
 */
export function trialMakeRenderFolder(folder: string): string {
  const parent = trialRenderFolderRefusal(path.dirname(folder));
  if (parent === null) throw new Error('trialMakeRenderFolder: not a trial run');
  if ('refused' in parent) throw new Error(`the export folder is refused for this trial run: ${parent.refused}`);
  const name = path.basename(folder);
  if (hasDotSegment(folder) || name === '' || name === '.' || name === '..') throw new Error('the export folder name is refused');
  const parentReal = normalizeTrialPackagePath(fs.realpathSync(path.dirname(folder)));
  const parentId = statIdentity(parentReal);
  const target = path.join(parentReal, name);
  fs.mkdirSync(target, { mode: 0o700 }); // not recursive: the parent exists (checked); an existing name throws
  const why = madeFolderRefusal(target, parentReal, parentId, realpathOrNull, statIdentity);
  if (why) {
    try {
      fs.rmdirSync(target);
    } catch {
      // left: it was not where it was checked, so it is not ours to remove recursively
    }
    throw new Error(`the export folder was refused after it was made: ${why}`);
  }
  const real = normalizeTrialPackagePath(fs.realpathSync(target));
  renderFolders.set(real, statIdentity(real));
  return real;
}

/**
 * S-711 r3: remove a folder {@link trialMakeRenderFolder} made (the export's discard), by its recorded real path and
 * only while its dev:ino is the recorded one. Returns whether it was removed; anything else is left alone.
 */
export function trialRemoveRenderFolder(real: string): boolean {
  const id = renderFolders.get(real);
  if (id === undefined) return false;
  try {
    if (statIdentity(real) !== id || realpathOrNull(real) !== real) return false;
    fs.rmSync(real, { recursive: true, force: true });
    renderFolders.delete(real);
    return true;
  } catch {
    return false;
  }
}

/** S-704: is edit mode on in this process? */
export function trialEditModeActive(): boolean {
  return Boolean(allowConfig()?.edit);
}

/** S-704: every accepted mix write's reply seq this run, in order. */
export function trialEditAcceptedMixSeqs(): ReadonlyArray<{ method: string; seq: number }> {
  return acceptedMixSeqs.slice();
}

/** S-704: the package edit mode let open (normalised), or null. */
export function trialEditOpenPath(): string | null {
  return editOpenPath;
}

/** Is the allowlist on in this process? */
export function trialAllowlistActive(): boolean {
  return allowConfig() !== null;
}

/** The JSON-RPC error a refused method answers with (typed: `data.errorCode`, never retryable). */
export interface TrialRefusedError {
  code: number;
  message: string;
  data: { errorCode: string; retryable: false; details: { method: string; reason: string } };
}

/** The gate's answer: refused, or sent with what to do once the write's outcome is known. */
export type TrialGate =
  | { refused: TrialRefusedError }
  | {
      refused: null;
      written(): void;
      unsent(): void;
      /** S-704: the reply arrived (edit mode records a mix write's seq, and the edit package's open and close). */
      replied(response: { result?: unknown; error?: unknown }): void;
    };

const PASS: TrialGate = { refused: null, written: () => undefined, unsent: () => undefined, replied: () => undefined };

/** What the request writer passes the gate: the open document's strips (read only when edit mode is on). */
export interface TrialGateContext {
  stripKind?: (id: string) => TrialStripKind | null;
  /** S-711 r2/r3: the enabled External slots of a track in a scene of the open document (read only for a stem render). */
  enabledExternals?: (sceneId: string, trackId: string) => number | null;
}

/** A reply that applied: no JSON-RPC error and no `{success: false}`. */
function replyApplied(response: { result?: unknown; error?: unknown }): boolean {
  if (response.error !== undefined && response.error !== null) return false;
  return !(isRecord(response.result) && response.result.success === false);
}

/** S-704: the edit-mode bookkeeping of one answered request. */
function recordEditReply(kind: 'mix' | 'open' | 'close' | 'render', method: string, params: Record<string, unknown>, response: { result?: unknown; error?: unknown }): void {
  if (!replyApplied(response)) return;
  if (kind === 'open') {
    const real = typeof params.path === 'string' ? realpathOrNull(params.path) : null;
    editOpenPath = typeof params.path === 'string' ? normalizeTrialPackagePath(real ?? params.path) : null;
    return;
  }
  if (kind === 'close') {
    editOpenPath = null;
    return;
  }
  if (kind === 'render') {
    const job = isRecord(response.result) ? response.result.jobId : undefined;
    if (typeof job === 'string' && job !== '') renderJobs.add(job);
    return;
  }
  const r = response.result;
  if (!isRecord(r) || typeof r.seq !== 'number' || r.changed === false) return;
  const label = method === 'intent.submit' ? String(params.command) : method;
  acceptedMixSeqs.push({ method: label, seq: r.seq });
  console.warn(`[TrialCoreGuards] ${TRIAL_CORE_EDIT_ALLOW_ENV}: ${label} accepted at seq ${r.seq}`);
}

/**
 * Guard 2 at the request writer, for a request to any peer not known to be the C++ engine: refused (one log line), or
 * sent. A one-time allowance is reserved now; `written()` spends it, `unsent()` (never written) releases it.
 */
export function coreMethodGate(method: string, params: Record<string, unknown>, gateCtx: TrialGateContext = {}): TrialGate {
  const cfg = allowConfig();
  if (!cfg) return PASS;
  const ctx: TrialEditContext = cfg.edit
    ? {
        stripKind: gateCtx.stripKind ?? ((): TrialStripKind | null => null),
        openPath: editOpenPath,
        realpath: realpathOrNull,
        statId: statIdentity,
        renderCacheDir: coreRenderCacheDir,
        renderJobs,
        lstatKind,
        renderFolders,
        freeBytes,
        enabledExternals: gateCtx.enabledExternals ?? ((): number | null => null),
      }
    : NO_EDIT_CONTEXT;
  const v = classifyCoreMethod(method, params, cfg, allowances, ctx);
  if (!v.allow) {
    console.warn(`[TrialCoreGuards] ${TRIAL_CORE_METHOD_ALLOW_ENV}: ${method} refused before sending: ${v.reason}`);
    return {
      refused: {
        code: -32000,
        message: `${method} is refused for this trial run (${TRIAL_CORE_METHOD_ALLOW_ENV}): ${v.reason}`,
        data: { errorCode: TRIAL_METHOD_REFUSED, retryable: false, details: { method, reason: v.reason } },
      },
    };
  }
  const uses = v.uses ?? [];
  const edit = v.edit;
  if (uses.length === 0 && !edit) return PASS;
  for (const u of uses) allowances.set(u, 'reserved');
  return {
    refused: null,
    written: (): void => {
      if (uses.length === 0) return;
      for (const u of uses) allowances.set(u, 'spent');
      console.warn(`[TrialCoreGuards] ${TRIAL_CORE_METHOD_ALLOW_ENV}: ${method} written; spent: ${uses.join(', ')}`);
    },
    unsent: (): void => {
      for (const u of uses) if (allowances.get(u) === 'reserved') allowances.delete(u);
    },
    replied: (response): void => {
      if (edit) recordEditReply(edit, method, params, response);
    },
  };
}

/** The boot line of guard 1 (a trial driver asserts on it). */
export const TRIAL_NO_CORE_SCAN_BOOT_LINE = `[TrialCoreGuards] ${TRIAL_NO_CORE_PLUGIN_SCAN_ENV}=1: active (no plugin.scan to the engine core, no track pool on the core)`;

/** The same for a start with the flag. */
export const NO_PLUGIN_SCAN_BOOT_LINE = `[TrialCoreGuards] ${NO_PLUGIN_SCAN_FLAG}: active (no plugin.scan to the engine core, no track pool on the core)`;

/**
 * At boot (index.ts, before the engine connects): one line per active guard, or why a set switch is ignored. Guard 2's
 * line names the extras and the one allowed unfreeze uuid; guard 3's (edit mode) names the package. Returns the lines
 * logged (tests).
 */
export function logTrialCoreGuardBootLines(): string[] {
  const lines: string[] = [];
  const warn = (line: string): void => {
    lines.push(line);
    console.warn(line);
  };
  if (noPluginScanAsked()) warn(NO_PLUGIN_SCAN_BOOT_LINE);
  else if (trialCoreModeOn()) warn(TRIAL_NO_CORE_SCAN_BOOT_LINE);
  allowCache = null; // the boot line always prints, even when a request already read the config
  allowConfigWith(warn);
  return lines;
}

/** Tests only. */
export function _resetTrialCoreGuardsForTests(): void {
  scanIgnoredLogged = false;
  allowCache = null;
  allowances.clear();
  editOpenPath = null;
  acceptedMixSeqs.length = 0;
  renderJobs.clear();
  renderFolders.clear();
  coreRenderCacheDir = null;
  freeBytesOverride = null;
}
