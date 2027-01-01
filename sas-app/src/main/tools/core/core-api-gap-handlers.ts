/**
 * S-572 (Steve, D-475: "The end goal is EVERY UI feature should be able to be controlled via an API ... if you find
 * something you want to test and isn't exposed via an API please add it on demand"): the trial's UI actions that had
 * no API on a project of the engine core, each through the SAME path its button takes:
 *   - Save / Save As: `project_save`, `project_save_as` run saveCoreProject / saveCoreProjectAs (the project menu's
 *     Save and Save As, without the dialog: the path is the caller's);
 *   - a track's effects: `fx_list_plugins`, `fx_add_plugin`, `fx_remove_plugin`, `fx_set_bypass`, `fx_move_plugin`
 *     run the OWNING panel's host methods (getTrackPlugins, loadTrackExternalFx, removeTrackExternalFx,
 *     setTrackExternalFxEnabled, moveTrackExternalFx) through the plugin host's invoke chain, as the panel's FX
 *     section does. A track no panel owns (converted, imported) is refused: its effects have no panel to run them;
 *   - a panel bus's effects: `dsl_bus_set_fx` (add / remove / enable / bypass / move) and `dsl_bus_inspect` run the
 *     panel's bus host methods (loadPanelBusFx & co, getPanelBusState) on the active scene; S-573: `clear` runs the
 *     panel's disengagePanelBus, and the inspect lists the bus's Duck and Motion.
 * The legacy tools are unchanged; these run only on a core project (the registry's core route).
 */

import { copyMadeOfOpenSong } from '../../services/lost-files';
import * as os from 'os';
import * as path from 'path';

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { InstrumentDescriptor, PanelBusMotionState, PanelBusSidechainState, PanelBusState, PluginSynthInfo, TrackExternalFxEntry } from '../../../shared/types/plugin-sdk.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { mkRemediation } from '../../services/next-steps-engine';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { coreScenes, findCoreTrack, type CoreDocument, type CoreScene } from '../../services/core-document';
import { coreTrackOwner } from '../../services/core-host-methods';
import { isProjectArchivePath, SASPROJECT_EXTENSION, toSasprojectPath } from '../../../shared/types/project-ref';
import { findTrackBySelector } from '../lib/prerequisites';
import { resolvePanel } from '../bus-tools';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

function fail(action: string, message: string, error: string, fix: string, retryable = false): OperationResult {
  return { success: false, action, message, error, remediation: mkRemediation('validation_failed', { reason: message, fix, retryable }) };
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function docOrFail(action: string): { doc: CoreDocument } | { fail: OperationResult } {
  const a = activeCoreDocument();
  if (!a) return { fail: { success: false, action, message: 'The project document is not loaded yet.', error: 'not_loaded', remediation: mkRemediation('engine_unreachable', { retryable: true }) } };
  return { doc: a.doc };
}

/** The active loop-a scene (the panels' active scene), else the first one. */
function activeScene(doc: CoreDocument): CoreScene | null {
  const active = doc.session.decks['loop-a'].activeSceneId;
  const all = coreScenes(doc.project);
  return all.find((s) => s.scene.id === active)?.scene ?? all[0]?.scene ?? null;
}

/**
 * `sceneId` is the PANEL'S ACTIVE SCENE for the invoke chain (runPrelude repoints every panel to it and fires
 * onSceneChanged): only the bus calls pass one (the active scene, unchanged); a track's effect calls pass `undefined`
 * so an edit on a background scene's track never moves the panels' scene under the user (mgmt re-read).
 */
async function invokeHost<T>(pluginId: string, method: string, args: unknown[], sceneId: string | undefined): Promise<T> {
  const { invokePluginHostMethod } = await import('../../ipc-plugin-host');
  return (await invokePluginHostMethod(pluginId, method, args, sceneId)) as T;
}

// ---------------------------------------------------------------------------------------------------------------
// Save / Save As
// ---------------------------------------------------------------------------------------------------------------

/** #233 item 10: a save's message, followed by its warnings' own words when there are any. */
function withSaveWarnings(said: string, warnings: readonly { code: string; message?: string }[] | undefined): string {
  if (!warnings || warnings.length === 0) return said;
  return `${said} Warning: ${warnings.map((w) => (typeof w.message === 'string' && w.message !== '' ? w.message : w.code)).join(' ')}`;
}

const projectSave: Handler = async () => {
  const action = 'project_save';
  const { saveCoreProject } = await import('../../services/core-project-session');
  const r = await saveCoreProject();
  if (!r.success) {
    // S-614 (S-588 S2): a refused save keeps the project writable; the reply carries the UI's words and the code.
    if (r.refused === true) {
      return { ...fail(action, r.error ?? 'The project was not saved', r.errorCode ?? 'save_refused', 'Fix what the message names (project_get_status shows the refusal); saving starts again by itself.'), changes: { refused: true, code: r.code ?? null } };
    }
    return fail(action, r.error ?? 'The project was not saved', r.errorCode ?? 'save_failed', 'Fix what the message names, or use project_save_as to write a copy.', r.errorCode === 'ENGINE_BUSY');
  }
  return {
    success: true,
    action,
    message: withSaveWarnings(r.nothingToSave ? 'Nothing to save: every edit is already on disk.' : `Saved ${r.filePath ?? ''}`.trim(), r.warnings),
    // #233 item 10 (D-499): the core's save warnings, unchanged (`SAVE_EDITS_PENDING`: a slot's latest edits are not in
    // the saved state; play the scene for a moment, or save again).
    changes: { filePath: r.filePath, nothingToSave: r.nothingToSave === true, warnings: r.warnings ?? [] },
    // saveCoreProject already compared the pre-write mark. Keep the notification for UI and SSE.
    events: [makeDomainEvent('project:saved', { projectId: r.projectId ?? '', dirtyStateHandled: true })],
  };
};

/**
 * S-614 (D-499 headless): `project_get_status` on a core project: the bound project plus every banner state the UI
 * shows (read-only and refused notices, a commit refusal in force, set-aside edits, the last close that did not save),
 * in the same words, and the scenes from the held document.
 */
const projectGetStatus: Handler = async () => {
  const action = 'project_get_status';
  const [{ coreProjectStatus }, { getCurrentCoreProject }, { closeStatusFields }] = await Promise.all([
    import('../../services/core-project-session'),
    import('../../services/core-project-state'),
    import('../../services/core-close-status'),
  ]);
  const cur = getCurrentCoreProject();
  if (!cur) {
    return { success: true, action, message: 'No project bound', changes: { bound: false, ...closeStatusFields() } };
  }
  const status = coreProjectStatus(cur);
  const a = activeCoreDocument();
  const scenes = a ? coreScenes(a.doc.project).map((p) => ({ id: p.scene.id, name: p.scene.name })) : null;
  const banner = status.banner as { title: string; message: string } | null;
  return {
    success: true,
    action,
    message: `Project bound: ${cur.name}${banner ? ` (${banner.title}: ${banner.message})` : ''}`,
    changes: { ...status, activeSceneId: a ? a.doc.session.decks['loop-a'].activeSceneId : null, ...(scenes ? { scenes } : {}) },
  };
};

/**
 * mgmt re-read: a Save As target the API never writes: under the app's own data (userData: the music DB, the legacy
 * engine's working files, caches) or inside a legacy project (a `.sas` / `.sasproj` path segment, D-452 album safety).
 * Null when the target may be asked of the core (which still refuses an existing target).
 */
export async function unsafeSaveAsTarget(target: string, userDataOverride?: string, verb = 'Save As'): Promise<string | null> {
  let userData = userDataOverride;
  if (userData === undefined) {
    try {
      const { app } = await import('electron');
      userData = app.getPath('userData');
    } catch {
      userData = undefined;
    }
  }
  const inside = (root: string): boolean => {
    const rel = path.relative(path.resolve(root), target);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  if (userData && inside(userData)) return `${verb} never writes inside the app's own data folder (${userData})`;
  const segments = path.dirname(target).split(path.sep);
  const legacy = segments.find((seg) => /\.(sas|sasproj)$/i.test(seg));
  if (legacy) return `${verb} never writes inside a legacy project ("${legacy}")`;
  return null;
}

const projectSaveAs: Handler = async (params) => {
  const action = 'project_save_as';
  const raw = typeof params.outputPath === 'string' ? params.outputPath.trim() : '';
  if (!raw) return fail(action, "project_save_as requires a non-empty 'outputPath'", 'missing_output_path', `Pass outputPath="~/Music/My Song.${SASPROJECT_EXTENSION}".`);
  if (/^~[^/]/.test(raw)) return fail(action, `"${raw}" names another user's home; only ~ or ~/… is expanded`, 'fs_path_invalid', 'Pass an absolute path or ~/….');
  const expanded = raw === '~' || raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(1)) : raw;
  const target = path.resolve(toSasprojectPath(expanded));
  const unsafe = await unsafeSaveAsTarget(target);
  if (unsafe) return fail(action, unsafe, 'fs_path_invalid', 'Pick a folder of your own, outside the app\'s data and outside any legacy project.');
  // C-7 amendment 3: `replace: true` is the caller's own word that the project at outputPath may be replaced. Only the
  // boolean counts (the registry reads the command line's text "true" as it; "yes", a number or an object is refused).
  if (params.replace !== undefined && typeof params.replace !== 'boolean') {
    return fail(action, "'replace' must be true or false", 'invalid_replace', 'Pass replace=true to replace the project at outputPath, or leave it out.');
  }
  const replace = params.replace === true;
  if (params.leaveOut !== undefined && typeof params.leaveOut !== 'boolean') {
    return fail(action, "'leaveOut' must be true or false", 'invalid_leave_out', 'Pass leaveOut=true to save without files that are gone, or leave it out.');
  }
  const leaveOut = params.leaveOut === true;
  const { saveCoreProjectAs } = await import('../../services/core-project-session');
  const r = replace || leaveOut
    ? await saveCoreProjectAs(target, { ...(replace ? { replace } : {}), ...(leaveOut ? { leaveOut } : {}) })
    : await saveCoreProjectAs(target);
  if (!r.success) {
    const hint = r.errorCode === 'SAVE_AS_EXISTS' && !replace
      ? 'Pick another path, or pass replace=true to replace the project that is there.'
      : r.errorCode === 'SAVE_AS_SOUNDS_MISSING'
        ? "Put the files back into the project's folder, or pass leaveOut=true to save without them (changes.missing names each)."
        : r.retryable ? 'Try again once what the message names is over.' : 'Pick another path, or fix what the message names.';
    const failed = fail(action, r.error ?? 'Save As failed', r.errorCode ?? 'save_as_failed', hint, r.errorCode === 'ENGINE_BUSY' || r.retryable === true);
    return r.missing ? { ...failed, changes: { missing: r.missing } } : failed;
  }
  const made = copyMadeOfOpenSong(r);
  return {
    success: true,
    action,
    message: withSaveWarnings(`${r.replaced ? 'Replaced the project' : 'Saved a copy'} at ${r.filePath ?? target}; it is the open project now.${made ? ` ${made}` : ''}`, r.warnings),
    changes: { filePath: r.filePath ?? target, projectId: r.projectId, ...(r.replaced ? { replaced: true } : {}),
      ...(r.fromSession ? { fromSession: true } : {}), ...(r.leftOut ? { leftOut: r.leftOut } : {}), ...(r.undoMissing ? { undoMissing: r.undoMissing } : {}), warnings: r.warnings ?? [] },
    events: [makeDomainEvent('project:saved', { projectId: r.projectId ?? '', dirtyStateHandled: true })],
  };
};

/**
 * #233 item 10 follow-up: `project_export` on a core project runs the core's `project.export` (a whole-package copy,
 * a save point: stopped plugin edits rebuilt first, their warnings carried unchanged, D-499). The legacy `freeze`
 * (audio renders embedded) has no core equivalent: refused, worded.
 */
const projectExport: Handler = async (params) => {
  const action = 'project_export';
  const raw = typeof params.outputPath === 'string' ? params.outputPath.trim() : '';
  if (!raw) return fail(action, "project_export requires a non-empty 'outputPath'", 'missing_output_path', `Pass outputPath="~/Backups/My Song.${SASPROJECT_EXTENSION}".`);
  if (params.freeze === true) {
    return fail(action, 'freeze is not available for a .sasproject project: the export copies the whole package (its audio included)', 'freeze_unsupported', 'Call project_export without freeze.');
  }
  if (/^~[^/]/.test(raw)) return fail(action, `"${raw}" names another user's home; only ~ or ~/… is expanded`, 'fs_path_invalid', 'Pass an absolute path or ~/….');
  const expanded = raw === '~' || raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(1)) : raw;
  const oneFile = isProjectArchivePath(expanded);
  const target = path.resolve(oneFile ? expanded : toSasprojectPath(expanded));
  const unsafe = await unsafeSaveAsTarget(target, undefined, 'An export');
  if (unsafe) return fail(action, unsafe, 'fs_path_invalid', 'Pick a folder of your own, outside the app\'s data and outside any legacy project.');
  if (oneFile) {
    const { exportProjectArchive } = await import('../../services/project-archive');
    const file = await exportProjectArchive(target);
    if (!file.success) return fail(action, file.error ?? 'Export failed', file.errorCode ?? 'export_failed', 'Pick another path, or fix what the message names.', file.errorCode === 'ENGINE_BUSY');
    const notes = file.notes ?? [];
    return {
      success: true,
      action,
      message: withSaveWarnings([`Exported the project as one file to ${target}; the project you have open stays open where it was.`, ...notes].join(' '), file.warnings),
      changes: { filePath: target, format: 'zip', bytes: file.bytes, frozen: false, notes, warnings: file.warnings ?? [] },
    };
  }
  const { exportCoreProject } = await import('../../services/core-project-session');
  const r = await exportCoreProject(target);
  if (!r.success) return fail(action, r.error ?? 'Export failed', r.errorCode ?? 'export_failed', 'Pick another path, or fix what the message names.', r.errorCode === 'ENGINE_BUSY');
  return {
    success: true,
    action,
    message: withSaveWarnings(`Exported a copy to ${r.filePath ?? target}; the project you have open stays open where it was.`, r.warnings),
    changes: { filePath: r.filePath ?? target, frozen: false, warnings: r.warnings ?? [] },
  };
};

// ---------------------------------------------------------------------------------------------------------------
// A track's effects (through the owning panel)
// ---------------------------------------------------------------------------------------------------------------

async function ownedTrack(
  action: string,
  selector: unknown
): Promise<{ ok: true; trackId: string; trackName: string; owner: string } | { ok: false; fail: OperationResult }> {
  const d = docOrFail(action);
  if ('fail' in d) return { ok: false, fail: d.fail };
  const sel = typeof selector === 'string' ? selector.trim() : '';
  if (!sel) return { ok: false, fail: fail(action, 'a track selector is required', 'missing_track', 'Pass track="<name or id>".') };
  const found = await findTrackBySelector(sel, action);
  if (!found.ok) return { ok: false, fail: found.errorResult };
  const place = findCoreTrack(d.doc.project, found.trackId);
  if (!place) return { ok: false, fail: { success: false, action, message: `Track not found: ${sel}`, error: 'track_not_found', remediation: mkRemediation('track_not_found') } };
  const owner = coreTrackOwner(place.track);
  if (!owner) {
    return {
      ok: false,
      fail: fail(action, `'${place.track.name}' belongs to no panel, so its effects have no panel to run them on these projects yet`, 'track_not_owned', 'Use a track a panel made (drums, synths, ...).'),
    };
  }
  return { ok: true, trackId: place.track.id, trackName: place.track.name, owner };
}

function indexArg(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
}

/** Where the effect tools work: a track's effects, or with `panel` those on that panel's bus in the active scene. */
interface FxPlace {
  owner: string;
  /** The track's id, or the scene's for a bus. */
  id: string;
  /** Its name in an answer. */
  at: string;
  /** The ids an answer names it by. */
  ids: Record<string, string>;
  scene: string | undefined;
  calls: { add: string; remove: string; enable: string; move: string };
  list(): Promise<Array<{ index: number }>>;
}

const TRACK_FX = { add: 'loadTrackExternalFx', remove: 'removeTrackExternalFx', enable: 'setTrackExternalFxEnabled', move: 'moveTrackExternalFx' } as const;
const BUS_FX = { add: 'loadPanelBusFx', remove: 'removePanelBusFx', enable: 'setPanelBusFxEnabled', move: 'movePanelBusFx' } as const;

async function fxPlace(action: string, params: Record<string, unknown>): Promise<{ ok: true; place: FxPlace } | { ok: false; fail: OperationResult }> {
  if (params.panel === undefined) {
    const t = await ownedTrack(action, params.track);
    if (!t.ok) return t;
    const list = async (): Promise<Array<{ index: number }>> => {
      const chain = await invokeHost<PluginSynthInfo[]>(t.owner, 'getTrackPlugins', [t.trackId], undefined);
      const fx = await invokeHost<TrackExternalFxEntry[]>(t.owner, 'getTrackExternalFx', [t.trackId], undefined);
      return chain.map((p) => ({ ...p, id: fx.find((f) => f.index === p.index)?.pluginId ?? p.name }));
    };
    return { ok: true, place: { owner: t.owner, id: t.trackId, at: `'${t.trackName}'`, ids: { trackId: t.trackId }, scene: undefined, calls: TRACK_FX, list } };
  }
  if (typeof params.track === 'string' && params.track.trim()) return { ok: false, fail: fail(action, 'Pass track or panel, not both', 'ambiguous_place', 'Leave out the one you do not mean.') };
  const c = await busContext(action, params.panel);
  if (!c.ok) return c;
  const list = async (): Promise<Array<{ index: number }>> =>
    (await invokeHost<PanelBusState>(c.pluginId, 'getPanelBusState', [c.sceneId], c.sceneId)).fx.map((f) => ({ ...f, id: f.pluginId }));
  return { ok: true, place: { owner: c.pluginId, id: c.sceneId, at: `the ${c.panel} bus`, ids: { panel: c.panel, sceneId: c.sceneId }, scene: c.sceneId, calls: BUS_FX, list } };
}

const fxListPlugins: Handler = async (params) => {
  const action = 'fx_list_plugins';
  const p = await fxPlace(action, params);
  if (!p.ok) return p.fail;
  const { place } = p;
  try {
    const plugins = await place.list();
    return { success: true, action, message: `${plugins.length} plugin(s) on ${place.at}`, changes: { ...place.ids, plugins } };
  } catch (err: unknown) {
    return fail(action, `Failed to list plugins: ${errText(err)}`, 'list_failed', 'Retry; if it persists, reopen the project.', true);
  }
};

const fxAddPlugin: Handler = async (params) => {
  const action = 'fx_add_plugin';
  const p = await fxPlace(action, params);
  if (!p.ok) return p.fail;
  const { place } = p;
  const pluginId = typeof params.pluginId === 'string' ? params.pluginId.trim() : '';
  if (!pluginId) return fail(action, 'pluginId required', 'Missing pluginId', 'Pass pluginId from list_plugins.');
  const at = params.index === undefined ? null : indexArg(params.index);
  if (params.index !== undefined && at === null) return fail(action, 'index must be a 0-based integer', 'bad_index', 'Omit index for the end of the chain.');
  try {
    // Checked before anything is added, so a wrong slot adds nothing.
    if (at !== null && at > (await place.list()).length) return fail(action, `There is no slot ${at} on ${place.at}`, 'bad_index', 'Pass a slot from fx_list_plugins, or omit index for the end.');
    const e = await invokeHost<TrackExternalFxEntry>(place.owner, place.calls.add, [place.id, pluginId], place.scene);
    let index = e.index;
    if (at !== null && at !== index) {
      await invokeHost<void>(place.owner, place.calls.move, [place.id, index, at], place.scene);
      index = at;
    }
    return {
      success: true,
      action,
      message: `Added '${e.name}' to ${place.at} at slot ${index}`,
      changes: { ...place.ids, pluginIndex: index, pluginId: e.pluginId, name: e.name }
    };
  } catch (err: unknown) {
    return fail(action, `Failed to add '${pluginId}': ${errText(err)}`, 'add_failed', 'Check the plugin id with list_plugins (an instrument is refused here).');
  }
};

const fxRemovePlugin: Handler = async (params) => {
  const action = 'fx_remove_plugin';
  const p = await fxPlace(action, params);
  if (!p.ok) return p.fail;
  const { place } = p;
  const i = indexArg(params.pluginIndex);
  if (i === null) return fail(action, 'pluginIndex must be a 0-based integer', 'bad_index', 'Pass pluginIndex from fx_list_plugins.');
  try {
    await invokeHost<void>(place.owner, place.calls.remove, [place.id, i], place.scene);
    return { success: true, action, message: `Removed slot ${i} from ${place.at}`, changes: { ...place.ids, removedIndex: i } };
  } catch (err: unknown) {
    return fail(action, `Failed to remove slot ${i}: ${errText(err)}`, 'remove_failed', 'Pass the index of an effect from fx_list_plugins (the instrument is not an effect).');
  }
};

const fxSetBypass: Handler = async (params) => {
  const action = 'fx_set_bypass';
  const p = await fxPlace(action, params);
  if (!p.ok) return p.fail;
  const { place } = p;
  const i = indexArg(params.pluginIndex);
  if (i === null) return fail(action, 'pluginIndex must be a 0-based integer', 'bad_index', 'Pass pluginIndex from fx_list_plugins.');
  if (typeof params.bypass !== 'boolean') return fail(action, 'bypass must be true or false', 'bad_bypass', 'Pass bypass=true to bypass, false to enable.');
  try {
    await invokeHost<void>(place.owner, place.calls.enable, [place.id, i, !params.bypass], place.scene);
    return {
      success: true,
      action,
      message: `${params.bypass ? 'Bypassed' : 'Enabled'} slot ${i} on ${place.at}`,
      changes: { ...place.ids, pluginIndex: i, enabled: !params.bypass }
    };
  } catch (err: unknown) {
    return fail(action, `Failed to set slot ${i}: ${errText(err)}`, 'bypass_failed', 'Pass the index of an effect from fx_list_plugins.');
  }
};

const fxMovePlugin: Handler = async (params) => {
  const action = 'fx_move_plugin';
  const p = await fxPlace(action, params);
  if (!p.ok) return p.fail;
  const { place } = p;
  const from = indexArg(params.fromIndex);
  const to = indexArg(params.toIndex);
  if (from === null || to === null) return fail(action, 'fromIndex and toIndex must be 0-based integers', 'bad_index', 'Pass both from fx_list_plugins.');
  try {
    await invokeHost<void>(place.owner, place.calls.move, [place.id, from, to], place.scene);
    return { success: true, action, message: `Moved slot ${from} to ${to} on ${place.at}`, changes: { ...place.ids, fromIndex: from, toIndex: to } };
  } catch (err: unknown) {
    return fail(action, `Failed to move slot ${from}: ${errText(err)}`, 'move_failed', 'Pass indices of effects from fx_list_plugins.');
  }
};

// ---------------------------------------------------------------------------------------------------------------
// A panel bus's effects (the active scene)
// ---------------------------------------------------------------------------------------------------------------

function busChanges(panel: string, sceneId: string, s: PanelBusState): Record<string, unknown> {
  return { panel, sceneId, engaged: s.engaged, volumeDb: s.volume, muted: s.muted, soloed: s.soloed, fx: s.fx };
}

export async function busContext(
  action: string,
  rawPanel: unknown
): Promise<{ ok: true; panel: string; pluginId: string; sceneId: string } | { ok: false; fail: OperationResult }> {
  const d = docOrFail(action);
  if ('fail' in d) return { ok: false, fail: d.fail };
  const p = resolvePanel(rawPanel, action);
  if (!p.ok) return { ok: false, fail: p.errorResult };
  const scene = activeScene(d.doc);
  if (!scene) return { ok: false, fail: fail(action, 'The project has no scene', 'no_scene', 'Create a scene first (scene_create).') };
  return { ok: true, panel: p.panel, pluginId: p.pluginId, sceneId: scene.id };
}

/** One bus effect by its chain index, or by its name (several matches: a clarification, never a guess). */
function pickBusFx(action: string, s: PanelBusState, params: Record<string, unknown>): { ok: true; index: number } | { ok: false; fail: OperationResult } {
  const i = indexArg(params.index);
  if (i !== null) {
    return s.fx.some((f) => f.index === i) ? { ok: true, index: i } : { ok: false, fail: fail(action, `No bus effect at index ${i}`, 'unsupported_value', 'Use an index from dsl_bus_inspect.') };
  }
  const name = typeof params.fx === 'string' ? params.fx.trim().toLowerCase() : '';
  if (!name) return { ok: false, fail: fail(action, 'Pass fx (a bus effect name) or index', 'missing_fx', 'See dsl_bus_inspect for the chain.') };
  const hits = s.fx.filter((f) => f.name.toLowerCase().includes(name) || f.pluginId.toLowerCase() === name);
  if (hits.length === 1 && hits[0]) return { ok: true, index: hits[0].index };
  if (hits.length === 0) return { ok: false, fail: fail(action, `No bus effect matches "${String(params.fx)}" (chain: ${s.fx.map((f) => f.name).join(', ') || 'empty'})`, 'unsupported_value', 'Use a name from dsl_bus_inspect.') };
  return {
    ok: false,
    fail: { success: false, action, message: `"${String(params.fx)}" matches ${hits.length} bus effects: ${hits.map((f) => `${f.name} (index ${f.index})`).join(', ')}`, error: 'clarification_needed', remediation: mkRemediation('validation_failed', { fix: 'Pass index instead.', retryable: false }) },
  };
}

const busInspect: Handler = async (params) => {
  const action = 'dsl_bus_inspect';
  const c = await busContext(action, params.panel);
  if (!c.ok) return c.fail;
  try {
    const s = await invokeHost<PanelBusState>(c.pluginId, 'getPanelBusState', [c.sceneId], c.sceneId);
    // S-573: the Duck and Motion, as the legacy inspect lists them (a read that fails leaves them out)
    let sidechain: PanelBusSidechainState | null = null;
    let motion: PanelBusMotionState | null = null;
    try {
      sidechain = await invokeHost<PanelBusSidechainState>(c.pluginId, 'getPanelBusSidechain', [c.sceneId], c.sceneId);
    } catch {
      sidechain = null;
    }
    try {
      motion = await invokeHost<PanelBusMotionState>(c.pluginId, 'getPanelBusMotion', [c.sceneId], c.sceneId);
    } catch {
      motion = null;
    }
    return {
      success: true,
      action,
      message: `${c.panel} bus: ${s.engaged ? `${s.volume.toFixed(1)} dB${s.muted ? ', muted' : ''}${s.soloed ? ', soloed' : ''}, ${s.fx.length} effect(s)` : 'not engaged'}${sidechain?.engaged ? `, sidechain ${Math.round(sidechain.amount * 100)}% ${sidechain.presetId}` : ''}${motion?.engaged ? `, motion ${Math.round(motion.amount * 100)}% ${motion.target} ${motion.mode}` : ''}`,
      changes: {
        ...busChanges(c.panel, c.sceneId, s),
        ...(sidechain ? { sidechain: { engaged: sidechain.engaged, amount: sidechain.amount, preset: sidechain.presetId, source: sidechain.source ?? 'kicks', length: sidechain.length ?? 'preset', kickOnsetCount: sidechain.kickOnsetCount } } : {}),
        ...(motion ? { motion: { engaged: motion.engaged, amount: motion.amount, target: motion.target, mode: motion.mode, shape: motion.shape, filter: motion.filter, rateQn: motion.rateQn, patternQn: motion.patternQn } } : {}),
      },
    };
  } catch (err: unknown) {
    return fail(action, `Panel bus read failed: ${errText(err)}`, 'bus_read_failed', 'Retry once the project has loaded.', true);
  }
};

const busSetFx: Handler = async (params) => {
  const action = 'dsl_bus_set_fx';
  const c = await busContext(action, params.panel);
  if (!c.ok) return c.fail;
  const verb = String(params.action ?? '').toLowerCase();
  if (verb === 'clear') {
    // S-573: the panel's disengagePanelBus (core-plugin-hosting.ts: panelBus.destroy, the tracks back to the scene and
    // the bus with its effects, Duck and Motion removed in ONE core batch, so one undo brings it back).
    try {
      await invokeHost<void>(c.pluginId, 'disengagePanelBus', [c.sceneId], c.sceneId);
    } catch (err: unknown) {
      return fail(action, `Panel bus clear failed: ${errText(err)}`, 'bus_op_failed', 'Read the message; dsl_bus_inspect shows the bus.');
    }
    return {
      success: true,
      action,
      message: `${c.panel} bus disengaged — FX removed, tracks back to flat routing.`,
      changes: { panel: c.panel, sceneId: c.sceneId, engaged: false },
      events: [makeDomainEvent('bus:updated', { panel: c.panel, sceneId: c.sceneId, op: 'clear' })],
    };
  }
  if (!['add', 'remove', 'enable', 'bypass', 'move'].includes(verb)) {
    return fail(action, `Unknown action "${String(params.action)}"`, 'unsupported_value', 'action = add | remove | enable | bypass | move.');
  }
  try {
    if (verb === 'add') {
      const want = typeof params.fx === 'string' ? params.fx.trim() : '';
      if (!want) return fail(action, 'add needs fx (a scanned effect name or plugin id)', 'missing_fx', 'Pass fx="Replika" (see the scanned FX list).');
      const list = await invokeHost<InstrumentDescriptor[]>(c.pluginId, 'getAvailableFx', [], c.sceneId);
      const lower = want.toLowerCase();
      const exact = list.filter((d) => d.pluginId === want || d.name.toLowerCase() === lower);
      const hits = exact.length > 0 ? exact : list.filter((d) => d.name.toLowerCase().includes(lower));
      if (hits.length === 0) return fail(action, `No scanned effect matches "${want}"`, 'unsupported_value', 'Check the name against the scanned FX list (a rescan finds newly installed plugins).');
      if (hits.length > 1) {
        return { success: false, action, message: `"${want}" matches ${hits.length} effects: ${hits.slice(0, 8).map((d) => d.name).join(', ')}`, error: 'clarification_needed', remediation: mkRemediation('validation_failed', { fix: 'Pass the exact name or plugin id.', retryable: false }) };
      }
      const chosen = hits[0] as InstrumentDescriptor;
      await invokeHost(c.pluginId, 'loadPanelBusFx', [c.sceneId, chosen.pluginId], c.sceneId);
    } else {
      const before = await invokeHost<PanelBusState>(c.pluginId, 'getPanelBusState', [c.sceneId], c.sceneId);
      const pick = pickBusFx(action, before, params);
      if (!pick.ok) return pick.fail;
      if (verb === 'remove') await invokeHost(c.pluginId, 'removePanelBusFx', [c.sceneId, pick.index], c.sceneId);
      else if (verb === 'enable' || verb === 'bypass') await invokeHost(c.pluginId, 'setPanelBusFxEnabled', [c.sceneId, pick.index, verb === 'enable'], c.sceneId);
      else {
        const to = indexArg(params.toIndex);
        if (to === null) return fail(action, 'move needs toIndex (a chain index from dsl_bus_inspect)', 'missing_to_index', 'Pass toIndex.');
        await invokeHost(c.pluginId, 'movePanelBusFx', [c.sceneId, pick.index, to], c.sceneId);
      }
    }
    const after = await invokeHost<PanelBusState>(c.pluginId, 'getPanelBusState', [c.sceneId], c.sceneId);
    return {
      success: true,
      action,
      message: `${c.panel} bus: ${verb} done (${after.fx.length} effect(s))`,
      changes: busChanges(c.panel, c.sceneId, after),
      events: [makeDomainEvent('bus:updated', { panel: c.panel, sceneId: c.sceneId, op: verb })],
    };
  } catch (err: unknown) {
    return fail(action, `Panel bus operation failed: ${errText(err)}`, 'bus_op_failed', 'Read the message; dsl_bus_inspect shows the chain.');
  }
};

/** Spread into CORE_TOOL_HANDLERS. */
export const CORE_API_GAP_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  project_get_status: projectGetStatus,
  project_save: projectSave,
  project_save_as: projectSaveAs,
  project_export: projectExport,
  fx_list_plugins: fxListPlugins,
  fx_add_plugin: fxAddPlugin,
  fx_remove_plugin: fxRemovePlugin,
  fx_set_bypass: fxSetBypass,
  fx_move_plugin: fxMovePlugin,
  dsl_bus_inspect: busInspect,
  dsl_bus_set_fx: busSetFx,
};
