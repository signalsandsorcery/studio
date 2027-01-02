/**
 * Local arrangement editor IPC (S-061). On a core project each door forks to the core (core-arrangement-ipc.ts,
 * core-arrangement-pane.ts); with no core project the legacy doors answer NO_PROJECT (S-591C: the legacy arrangement
 * runtime and controller are gone). Every handler replies `{ ok: true, data }` or `{ ok: false, error, errorCode? }`;
 * none throws across IPC.
 *
 * Push channels (main → renderer, see the preload `arrangement.on*`):
 * arrangement:doc-changed / :mode-changed / :playback-event / :stems-status /
 * :prep-progress (the runtime), arrangement:clipboard-changed (the session
 * clipboard, S-097) and engine:arrangement* / engine:playbackOwnerChanged
 * (EngineStateManager relays).
 *
 * Agents reach the same capabilities through the arrangement_* tools
 * (tool-coverage-ledger.ts maps each channel).
 */
import { ipcMain } from 'electron';
import type { LeftOut } from '../../shared/left-out';
import type { Op } from '@signalsandsorcery/arranger-contract';

import type {
  ArrangementExportContext,
  ArrangementIpcReply,
  ArrangementPeaksRequest,
} from '../../shared/types/arrangement-editor.types';
import type { KickLevelsOutcome, KickLevelsRequest } from '../../shared/types/kick-levels.types';
import type { AssignTakesOutcome, AssignTakesRequest } from '../../shared/types/assign-takes.types';
import { arrangementClipboard, isArrangementClipboard } from '../services/arranger/arrangement-clipboard';
import { userIntentHandler, userProvenance } from '../services/user-intent';
import type { Provenance } from '../../shared/types/domain-events';
import type { SceneLevelAnnounce } from '../services/scene-level-service';
import { setArrangementLevelStream } from '../services/arrangement-level-stream';
import { getCurrentCoreProject } from '../services/core-project-state';
import { windowGone } from './window-gone';
import type { SongPublishRequest } from '../../shared/types/song-publish.types';
import type { TransitionWish } from '../../shared/types/song-transitions.types';

let transitionsAnnounced = false;
function tellWindows(channel: string, payload: unknown): void {
  void import('electron').then(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.webContents.send(channel, payload);
  });
}

/** S-522: the core-project fork of the transport doors (core-arrangement-ipc.ts), loaded only on a core project. */
function coreIpc(): Promise<typeof import('../services/core-arrangement-ipc')> | null {
  return getCurrentCoreProject() !== null ? import('../services/core-arrangement-ipc') : null;
}

/** S-661: the core-project fork of the pane's view and edit doors (core-arrangement-pane.ts), only on a core project. */
function corePane(): Promise<typeof import('../services/core-arrangement-pane')> | null {
  return getCurrentCoreProject() !== null ? import('../services/core-arrangement-pane') : null;
}

/** S-661: the open core project's ref id (the clipboard's key there), or null. */
function coreProjectKey(): string | null {
  return getCurrentCoreProject()?.id ?? null;
}

/** S-390: a scene-level announcement's author: the gesture's provenance (a CLI's ui.* command announces as the agent). */
function announceAs(provenance: Provenance): SceneLevelAnnounce {
  return provenance === 'cli' ? 'agent' : provenance;
}

/**
 * S-372 (D-164): the bound project for the arranger IPC. `resolveBoundProject()` answers during the
 * BIND WINDOW too — the in-memory project, else the DB's bound row, as `binding:getState` reports it
 * to the renderer about a second before main's cache is set. Reading the cache alone answered
 * NO_PROJECT there, and the pane (loading once per project) stayed "unavailable" after a restart.
 */
async function boundProjectId(): Promise<string | null> {
  const { projectBindingService } = await import('../../music-engine/services/project-binding-service');
  return projectBindingService.resolveBoundProject()?.id ?? null;
}

/**
 * The project to answer for, or the refusal. `expected` (optional, from the renderer): the project the
 * window shows. When main resolves ANOTHER one (a switch in flight), the reply is a retryable
 * PROJECT_MISMATCH — never another project's arrangement in this window, and never a seed or an
 * edit of it on this window's behalf.
 */
async function projectFor(expected?: unknown): Promise<{ ok: true; projectId: string } | { ok: false; reply: { ok: false; error: string; errorCode: string } }> {
  const projectId = await boundProjectId();
  if (!projectId) return { ok: false, reply: { ok: false, error: 'No project is bound.', errorCode: 'NO_PROJECT' } };
  if (typeof expected === 'string' && expected && expected !== projectId) {
    return { ok: false, reply: { ok: false, error: 'The project is still switching.', errorCode: 'PROJECT_MISMATCH' } };
  }
  return { ok: true, projectId };
}

/** Run `work` for the bound project (no controller needed), folding every failure into the reply. */
async function withBoundProject<T>(work: (projectId: string) => T): Promise<ArrangementIpcReply<T>> {
  try {
    const bound = await projectFor();
    if (!bound.ok) return bound.reply;
    return { ok: true, data: work(bound.projectId) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Run async `work` for the bound (legacy) project, folding every failure into the reply. */
async function withBoundProjectAsync<T>(work: (projectId: string) => Promise<T>): Promise<ArrangementIpcReply<T>> {
  try {
    const bound = await projectFor();
    if (!bound.ok) return bound.reply;
    return { ok: true, data: await work(bound.projectId) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * S-591C: the refusal every legacy (non-core) arranger door already gave. The legacy arrangement runtime and its
 * controller could never be built once the music DB was retired (D-672: `getArrangementRuntime()` read `getDatabase()`),
 * and no legacy project is ever bound (`resolveBoundProject()` is null), so those doors answered NO_PROJECT first.
 */
const NO_PROJECT_REPLY = { ok: false as const, error: 'No project is bound.', errorCode: 'NO_PROJECT' };
function noLegacyArrangement(): Promise<typeof NO_PROJECT_REPLY> {
  return Promise.resolve(NO_PROJECT_REPLY);
}

function isPeaksRequest(value: unknown): value is ArrangementPeaksRequest {
  if (!value || typeof value !== 'object') return false;
  const req = value as Record<string, unknown>;
  const strings = (v: unknown): boolean => Array.isArray(v) && v.every((s) => typeof s === 'string');
  const keys = (v: unknown): boolean =>
    !!v && typeof v === 'object' && Object.values(v as Record<string, unknown>).every((s) => typeof s === 'string');
  return (
    (req.have === undefined || keys(req.have)) &&
    (req.trackIds === undefined || strings(req.trackIds)) &&
    (req.fine === undefined || typeof req.fine === 'boolean')
  );
}

function isOpArray(value: unknown): value is Op[] {
  return Array.isArray(value) && value.every((o) => !!o && typeof o === 'object' && typeof (o as { op?: unknown }).op === 'string');
}

export function registerArrangementHandlers(): void {
  // S-372: the renderer names the project it shows; another one resolved here is a retryable mismatch.
  ipcMain.handle('arrangement:getView', async (_e, expectedProjectId: unknown) => {
    const core = corePane();
    return core ? (await core).coreIpcView(expectedProjectId) : noLegacyArrangement();
  });
  // S-661: agents' arrangement edits on a core project reach the pane as doc-changed pushes.
  void import('../services/core-arrangement-pane').then((m) => m.listenForCoreArrangementEdits()).catch(() => undefined);

  // The session clipboard (S-097): the editor's ⌘C / ⌘X keep it here, so ⌘V
  // works across the project's arrangements and agents' arrangement_copy /
  // arrangement_paste share it. Changes are pushed to every window.
  // S-661: on a core project the clipboard is keyed by the core project's ref id (no legacy bound project there).
  const withClipboardProject = <T,>(work: (projectId: string) => T): Promise<ArrangementIpcReply<T>> => {
    const core = coreProjectKey();
    if (core === null) return withBoundProject(work);
    try {
      return Promise.resolve({ ok: true, data: work(core) });
    } catch (err) {
      return Promise.resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
  ipcMain.handle('arrangement:clipboardGet', () => withClipboardProject((projectId) => arrangementClipboard.get(projectId)));
  ipcMain.handle('arrangement:clipboardSet', userIntentHandler('arrangement:clipboardSet', (_e, clipboard: unknown) =>
    withClipboardProject((projectId) => {
      if (clipboard !== null && !isArrangementClipboard(clipboard)) throw new Error('Not an arrangement clipboard.');
      arrangementClipboard.set(projectId, clipboard, 'editor');
      return true as const;
    }))
  );
  arrangementClipboard.onChange((change) => {
    void import('electron').then(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('arrangement:clipboard-changed', change);
      }
    });
  });

  // S-270 (Steve, D-106 / D-107) / S-321 (D-129): "Match scene levels" (overall loudness by default, or
  // the kick) — the stems measured, each scene's level solved and set (D-167: not undoable, like bus volume; the same runner as arrangement_normalize_kick_levels); a
  // hand-set scene level; "Hear without" (playback only).
  ipcMain.handle('arrangement:normalizeKickLevels', userIntentHandler('arrangement:normalizeKickLevels', async (_e, req: unknown): Promise<ArrangementIpcReply<KickLevelsOutcome>> => {
    const pane = corePane();
    if (!pane) return noLegacyArrangement();
    return (await pane).coreIpcMatchSceneLevels((typeof req === 'object' && req !== null ? req : {}) as KickLevelsRequest);
  }));
  // S-318 / S-320 (lyrics per verse): takes play by position (contract 0.11.0); this puts them back in order
  // (clears picks) or pins / unpins one section's take — the same runner as arrangement_assign_takes; one
  // undo step. `apply: false` plans only (the button asks it to know whether there is anything to reset).
  ipcMain.handle('arrangement:assignTakes', userIntentHandler('arrangement:assignTakes', async (_e, req: unknown): Promise<ArrangementIpcReply<AssignTakesOutcome>> => {
    const pane = corePane();
    if (!pane) return noLegacyArrangement();
    return (await pane).coreIpcAssignTakes((typeof req === 'object' && req !== null ? req : {}) as AssignTakesRequest);
  }));
  ipcMain.handle('arrangement:setSceneGain', userIntentHandler('arrangement:setSceneGain', async (_e, sceneId: unknown, gainDb: unknown): Promise<ArrangementIpcReply<true>> => {
    const pane = corePane();
    if (pane) {
      if (typeof sceneId !== 'string' || !(gainDb === null || (typeof gainDb === 'number' && Number.isFinite(gainDb)))) {
        return { ok: false, error: 'setSceneGain(sceneId, gainDb | null)' };
      }
      return (await pane).coreIpcSetSceneGain(sceneId, gainDb);
    }
    const reply = await withBoundProjectAsync(async (projectId) => {
      if (typeof sceneId !== 'string' || !(gainDb === null || (typeof gainDb === 'number' && Number.isFinite(gainDb)))) {
        throw new Error('setSceneGain(sceneId, gainDb | null)');
      }
      const { setSceneGain } = await import('../services/arranger/kick-levels-runner');
      return setSceneGain(projectId, sceneId, gainDb, announceAs(userProvenance()));
    });
    if (!reply.ok) return reply;
    const r = reply.data;
    return r.ok ? { ok: true, data: true } : { ok: false, error: r.error, errorCode: r.errorCode, userMessage: r.userMessage };
  }));
  ipcMain.handle('arrangement:setSceneGainsBypassed', userIntentHandler('arrangement:setSceneGainsBypassed', async (_e, bypassed: unknown) => {
    // S-593: on a core project, "Hear without" is the core's session switch (arrangement_set_hear_without's handler).
    const pane = corePane();
    if (pane) return (await pane).coreIpcSetHearWithout(bypassed === true);
    return noLegacyArrangement();
  }));

  ipcMain.handle('arrangement:applyOps', userIntentHandler('arrangement:applyOps', async (_e, arrangementId: unknown, ops: unknown, label: unknown) => {
    const pane = corePane();
    if (pane) {
      if (typeof arrangementId !== 'string' || !isOpArray(ops)) return { ok: false as const, error: 'applyOps(arrangementId, ops[], label)' };
      return (await pane).coreIpcApplyOps(arrangementId, ops, typeof label === 'string' ? label : 'Edit arrangement');
    }
    return noLegacyArrangement();
  }));
  ipcMain.handle('arrangement:undo', userIntentHandler('arrangement:undo', async (_e, arrangementId: unknown) => {
    const pane = corePane();
    return pane ? (await pane).coreIpcUndo(String(arrangementId)) : noLegacyArrangement();
  }));
  // S-199 "Undo these N": revert the batch another device made (remote batches aren't undo entries).
  ipcMain.handle('arrangement:undoRemote', userIntentHandler('arrangement:undoRemote', async (_e, arrangementId: unknown, seq: unknown) => {
    const pane = corePane();
    if (pane) return (await pane).coreIpcUndoRemote(String(arrangementId));
    void seq;
    return noLegacyArrangement();
  }));
  ipcMain.handle('arrangement:redo', userIntentHandler('arrangement:redo', async (_e, arrangementId: unknown) => {
    const pane = corePane();
    return pane ? (await pane).coreIpcRedo(String(arrangementId)) : noLegacyArrangement();
  }));

  // S-105: one arrangement per project — no create / rename / delete / select
  // (enterMode seeds it on the first Arrange).

  // S-372: entering arrange mode may SEED the project's arrangement — only ever for the project the window shows.
  ipcMain.handle('arrangement:enterMode', userIntentHandler('arrangement:enterMode', async (_e, expectedProjectId: unknown) => {
    const pane = corePane();
    return pane ? (await pane).coreIpcEnterMode(expectedProjectId) : noLegacyArrangement();
  }));
  ipcMain.handle('arrangement:leaveMode', userIntentHandler('arrangement:leaveMode', async () => {
    const pane = corePane();
    return pane ? (await pane).coreIpcLeaveMode() : noLegacyArrangement();
  }));

  // S-176: 'pending' = queued behind the arrangement's prep (it starts by itself; a play-pending
  // event carries the words); a refusal carries `userMessage`.
  ipcMain.handle('arrangement:play', userIntentHandler('arrangement:play', async (_e, fromSeconds: unknown): Promise<ArrangementIpcReply<true | 'pending'>> => {
    const core = coreIpc();
    if (core) return (await core).coreIpcPlay(typeof fromSeconds === 'number' && Number.isFinite(fromSeconds) ? fromSeconds : undefined);
    return noLegacyArrangement();
  }));
  ipcMain.handle('arrangement:stop', userIntentHandler('arrangement:stop', async (_e, returnToStart: unknown) => {
    const core = coreIpc();
    return core ? (await core).coreIpcStop(returnToStart === true) : noLegacyArrangement();
  }));
  ipcMain.handle('arrangement:seek', userIntentHandler('arrangement:seek', async (_e, seconds: unknown) => {
    const at = typeof seconds === 'number' && Number.isFinite(seconds) ? seconds : 0;
    const core = coreIpc();
    return core ? (await core).coreIpcSeek(at) : noLegacyArrangement();
  }));
  // S-178: the ruler loop (the editor's markers) — stored per arrangement, applied live.
  ipcMain.handle('arrangement:setLoopRange', userIntentHandler('arrangement:setLoopRange', async (_e, loop: unknown) => {
    const l = loop as { startBeat?: unknown; endBeat?: unknown; enabled?: unknown } | null;
    const valid = !!l && typeof l.startBeat === 'number' && typeof l.endBeat === 'number' && typeof l.enabled === 'boolean' && Number.isFinite(l.startBeat) && Number.isFinite(l.endBeat);
    const pane = corePane();
    if (pane) {
      if (!valid || !l) return { ok: false as const, error: 'loop must be { startBeat, endBeat, enabled }' };
      return (await pane).coreIpcSetLoopRange({ startBeat: l.startBeat as number, endBeat: l.endBeat as number, enabled: l.enabled as boolean });
    }
    return noLegacyArrangement();
  }));
  ipcMain.handle('arrangement:setLoop', userIntentHandler('arrangement:setLoop', async (_e, instanceId: unknown) => {
    const id = typeof instanceId === 'string' && instanceId ? instanceId : null;
    const core = coreIpc();
    return core ? (await core).coreIpcSetLoop(id) : noLegacyArrangement();
  }));
  ipcMain.handle('arrangement:setLevelStreaming', async (_e, enabled: unknown) => {
    const core = coreIpc();
    return core ? setArrangementLevelStream(enabled === true, (await core).coreIpcLevelStreaming) : noLegacyArrangement();
  });
  // S-217: the playhead's resync read (the renderer asks ~every 0.75 s while playing; one at a time).
  ipcMain.handle('arrangement:getPosition', async () => {
    const core = coreIpc();
    return core ? (await core).coreIpcPosition() : noLegacyArrangement();
  });
  ipcMain.handle('arrangement:acknowledgeNewLayer', (_e, trackId: unknown) =>
    // S-661: a core project has no new-layer review list (the view's newLayers is empty there).
    coreProjectKey() !== null ? Promise.resolve({ ok: true as const, data: true as const }) : (void trackId, noLegacyArrangement())
  );
  // The lanes' waveforms (S-101): drawing data only, cached beside the stems.
  ipcMain.handle('arrangement:getPeaks', async (_e, req: unknown) => {
    // S-664: on a core project the stems are the package's (arrangement/media.json, read-only) plus this session's
    // registrations; the peaks cache is the machine's (<userData>/core-stem-peaks), never the package's.
    if (coreProjectKey() !== null) {
      try {
        const { coreIpcPeaks } = await import('../services/arranger/core-stem-peaks');
        return { ok: true as const, data: await coreIpcPeaks(isPeaksRequest(req) ? req : {}) };
      } catch (err: unknown) {
        return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
      }
    }
    return noLegacyArrangement();
  });
  ipcMain.handle('arrangement:renderStale', userIntentHandler('arrangement:renderStale', async () => {
    const pane = corePane();
    return pane ? (await pane).coreIpcRenderStale() : noLegacyArrangement();
  }));

  // S-591C: the legacy arranger cloud sync doors (S-065: status, toggle, sync now, notes, proposals, share, uploads,
  // web-scene prep) are removed with the sync service (it failed with LEGACY_DB_RETIRED on every call).

  // S-133: the Export dialog's own Export / Cancel buttons. arrangement_export is
  // irreversible (it writes files outside the app), so over tools:execute it asks
  // the user for approval — but the user just clicked Export in OUR dialog. These
  // run the SAME tool handlers, without the gate, for this dialog only;
  // tools:execute keeps gating every irreversible tool exactly as before.
  ipcMain.handle('arrangement:export', async (_e, params: unknown) => {
    const p = params && typeof params === 'object' && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
    // S-522: on a core project the core handler (the core's render job: the mix and the panel stems).
    if (getCurrentCoreProject() !== null) {
      const { CORE_TRANSPORT_TOOL_HANDLERS } = await import('../tools/core/core-transport-handlers');
      return CORE_TRANSPORT_TOOL_HANDLERS.arrangement_export(p);
    }
    const { arrangement_export } = await import('../tools/arrangement-export-tools');
    return arrangement_export.handler(p);
  });
  ipcMain.handle('arrangement:exportCancel', async (_e, jobId: unknown) => {
    const p = typeof jobId === 'string' && jobId ? { jobId } : {};
    if (getCurrentCoreProject() !== null) {
      const { CORE_TRANSPORT_TOOL_HANDLERS } = await import('../tools/core/core-transport-handlers');
      return CORE_TRANSPORT_TOOL_HANDLERS.arrangement_export_cancel(p);
    }
    const { arrangement_export_cancel } = await import('../tools/arrangement-export-tools');
    return arrangement_export_cancel.handler(p);
  });

  // The Transitions tab. What is made, chosen and removed is kept beside the project, not in its document: no Undo.
  const transitions = async (): Promise<typeof import('../tools/core/core-song-transitions').coreSongTransitions> => {
    const { coreSongTransitions } = await import('../tools/core/core-song-transitions');
    if (!transitionsAnnounced) {
      transitionsAnnounced = true;
      coreSongTransitions.onProgress((progress) => tellWindows('arrangement:transitions-progress', progress));
      coreSongTransitions.onChanged(() => tellWindows('arrangement:transitions-changed', null));
    }
    return coreSongTransitions;
  };
  ipcMain.handle('arrangement:transitions:list', async () => (await transitions()).list());
  ipcMain.handle('arrangement:transitions:make', userIntentHandler('arrangement:transitions:make', async (_e, wishes: TransitionWish[]) => (await transitions()).make(wishes)));
  ipcMain.handle('arrangement:transitions:stop', async (_e, pair?: string) => (await transitions()).stop(pair));
  ipcMain.handle('arrangement:transitions:choose', userIntentHandler('arrangement:transitions:choose', async (_e, pair: string, options: string[]) => (await transitions()).choose(pair, options)));
  ipcMain.handle('arrangement:transitions:remove', userIntentHandler('arrangement:transitions:remove', async (_e, option: string) => (await transitions()).remove(option)));
  ipcMain.handle('arrangement:transitions:sound', async (_e, option: string) => (await transitions()).sound(option));

  // The Publish dialog: the user's click there is the approval that publish_song, take_down_song and update_song_glyphs ask for.
  const publisher = async (): Promise<typeof import('../tools/core/core-song-publish').coreSongPublisher> => (await import('../tools/core/core-song-publish')).coreSongPublisher;
  ipcMain.handle('arrangement:publish:context', async () => (await publisher()).context());
  ipcMain.handle('arrangement:publish:start', userIntentHandler('arrangement:publish:start', async (e, request: SongPublishRequest) => {
    const gone = windowGone(e.sender);
    try {
      return await (await publisher()).start(request, (percent, message) => tellWindows('arrangement:publish-progress', { percent, message }), gone.signal);
    } finally {
      gone.forget();
    }
  }));
  ipcMain.handle('arrangement:publish:stop', async () => (await publisher()).stop());
  ipcMain.handle('arrangement:publish:state', async (_e, id: string) => (await publisher()).state(id));
  ipcMain.handle('arrangement:publish:takeDown', userIntentHandler('arrangement:publish:takeDown', async (_e, id: string) => (await publisher()).takeDown(id)));
  ipcMain.handle('arrangement:publish:updateGlyphs', userIntentHandler('arrangement:publish:updateGlyphs', async (_e, id: string, reset?: boolean) => (await publisher()).updateGlyphs(id, reset)));

  // S-062 Export dialog: its shell (defaults + the folder picker).
  ipcMain.handle('arrangement:exportContext', async (): Promise<ArrangementIpcReply<ArrangementExportContext>> => {
    try {
      const { defaultExportFolder } = await import('../services/arranger/arrangement-export-folder');
      // S-167: what the export leaves out (the rows you don't hear). Not readable just now: the dialog opens without it.
      let left: LeftOut = { silencedRows: [], soloedRows: [], silentScenes: [], heardAnyway: [] };
      if (getCurrentCoreProject() !== null) {
        const { mutedInCompose, readCoreArrangement } = await import('../services/core-arrangement-doc');
        const { activeCoreDocument } = await import('../services/core-document-runtime');
        const arrangement = await readCoreArrangement().catch(() => null);
        const composed = activeCoreDocument();
        if (arrangement?.ok) left = (await import('../../shared/left-out')).leftOut(arrangement.data.doc, arrangement.data.catalog, composed ? mutedInCompose(composed.doc.project) : new Set());
      }
      // The Name field's prefill: the project's last export name, else "<Project> Bounce".
      const bound = getCurrentCoreProject();
      const { exportNameFor } = await import('../services/arranger/export-name');
      const defaultName = bound ? exportNameFor(bound.uuid, bound.name) : undefined;
      // S-525 (red team S-4): on a core project the running export is the core handler's own (its job id per export).
      let runningJobId: string | null = null; // S-591C: no legacy export runs any more
      if (getCurrentCoreProject() !== null) {
        const { runningCoreExportJobId } = await import('../tools/core/core-transport-handlers');
        runningJobId = runningCoreExportJobId();
      }
      return { ok: true, data: { defaultFolder: defaultExportFolder(), runningJobId, ...left, defaultName } };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipcMain.handle('arrangement:chooseExportFolder', async (_e, current: unknown): Promise<ArrangementIpcReply<string | null>> => {
    try {
      const { BrowserWindow, dialog } = await import('electron');
      const options: Electron.OpenDialogOptions = {
        title: 'Export the arrangement to…',
        buttonLabel: 'Choose',
        properties: ['openDirectory', 'createDirectory'],
        ...(typeof current === 'string' && current ? { defaultPath: current } : {}),
      };
      const win = BrowserWindow.getFocusedWindow();
      const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      return { ok: true, data: picked.canceled || picked.filePaths.length === 0 ? null : picked.filePaths[0] };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}
