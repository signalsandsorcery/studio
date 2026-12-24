/**
 * S-661 (D-499: one implementation per operation): the arrangement PANE on a project of the engine core.
 *
 * Before this, every pane door ran the legacy ArrangementController for "the bound project", which a core project
 * never is (`resolveBoundProject()` is null there), so `arrangement:getView` answered NO_PROJECT and the pane said
 * "unavailable"; the editing doors were refused by the write gate. Each door now forks here (ipc-handlers/
 * arrangement.ts) and runs the SAME path its agent tool runs on core:
 *
 *   - the view: the core's arrangement (`readCoreArrangement`: `arrangement.getDoc`, the catalog the core validates
 *     against, the undo top) and its transport (`arrangement.getState`: cued, playing, position, loop, stems);
 *   - an editor gesture's raw `Op[]`: the S-636 edit store (`openCoreArrangementStore().apply`, ONE
 *     `arrangement.applyOps {source: 'edit', label}` = one undo step). Its `baseSeq` is the head read when the IPC
 *     arrives, not the head the renderer's ops were made on (the pane sends no seq): an edit that lands between the
 *     IPC's read and its write is refused, but one that landed before the IPC is not detected here (the contract's
 *     applyOps drops ops that no longer fit). A true compare-and-set needs the view's seq passed back (not done);
 *   - undo / redo / "Undo these N": the core handlers of arrangement_undo / arrangement_redo (D12 batch ids);
 *   - Arrange (enterMode) and "Render stale": arrangement_start's core handler (make the arrangement, then render and
 *     register the missing or stale layer stems as a job); leaving stops the arrangement's transport;
 *   - the ruler loop: arrangement_set_loop's core handler; a scene's level: arrangement_set_scene_gain's.
 *
 * Arrange mode is app session state on a core project (the core has no such mode): which project the pane is
 * arranging. Pushes: the pane hears `arrangement:doc-changed` after every arrangement edit on core (its own, an
 * agent's), `arrangement:mode-changed`, and a `built` playback event when a stem job ends (it reloads the view).
 * Nothing here reads or writes the music DB.
 */

import type { AssignTakesOutcome, AssignTakesRequest } from '../../shared/types/assign-takes.types';
import type { KickLevelsOutcome, KickLevelsRequest } from '../../shared/types/kick-levels.types';
import type { Op } from '@signalsandsorcery/arranger-contract';

import type { ArrangementEditResult, ArrangementIpcReply, ArrangementStemsStatusEvent, ArrangementViewState, ViewStemStatus } from '../../shared/types/arrangement-editor.types';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import { activeCoreDocument } from './core-document-runtime';
import { findCoreTrack } from './core-document';
import { CORE_ARRANGEMENT_ABSENCE_WORDS, coreProjectArrangementId, coreSceneCatalog, readCoreArrangement } from './core-arrangement-doc';
import { coreArrangementState, coreStemCounts, cueCoreArrangement, layersNeedingStems, type CoreArrangementState, type CoreLayer } from './core-arrangement-transport';
import { refreshArrangedLayers, renderTheRest, stopRefreshingLayers, type RefreshHost } from './core-arrangement-refresh';
import { arrangementEditInTurn, openCoreArrangementStore } from './core-arrangement-store';
import { heardDelaySeconds } from './heard-delay';

type Reply<T> = ArrangementIpcReply<T>;

function fail<T>(error: string, errorCode?: string, userMessage?: string): Reply<T> {
  return { ok: false, error, ...(errorCode ? { errorCode } : {}), ...(userMessage ? { userMessage } : {}) };
}

/** The engine could not take the edit now, after it was offered again and again (arrangement-doc-client.ts). */
const BUSY = new Set<unknown>(['WRITER_BUSY', 'ENGINE_BUSY', 'ENGINE_BUSY_ARR_APPLY']);
const BUSY_WORDS = 'Your last change to the arrangement was not made: the project is busy saving. Please make it again in a moment.';

function failOf<T>(r: OperationResult): Reply<T> {
  const words = BUSY.has(r.changes?.coreErrorCode) ? BUSY_WORDS : r.message || r.error || 'The new engine refused it';
  return fail(words, typeof r.error === 'string' ? r.error : undefined, words);
}

/** Test seam + production: the core handler of an agent tool, marked core-routed as ToolRegistry.execute marks it. */
type ToolRunner = (name: string, params: Record<string, unknown>) => Promise<OperationResult>;

async function runCoreTool(name: string, params: Record<string, unknown>): Promise<OperationResult> {
  const { CORE_TOOL_HANDLERS } = await import('../tools/core/core-tool-handlers');
  const handler = CORE_TOOL_HANDLERS[name];
  if (!handler) return { success: false, action: name, message: `${name} has no core handler`, error: 'unsupported_in_core_project' };
  const { runCoreRouted } = await import('./core-routed-call');
  return runCoreRouted(name, () => handler(params));
}

let toolRunner: ToolRunner = runCoreTool;

export function _setCorePaneToolRunnerForTests(next: ToolRunner | null): void {
  toolRunner = next ?? runCoreTool;
}

/**
 * S-912: who is PLAYING, as the legacy view's `owner` means it (the playback rules' owner: null when nothing plays).
 * The core's `getState.owner` is the output's holder instead, 'composition' even at rest, so passing it through made
 * the pane read "N stale, will refresh when stopped" with no Render button while nothing played.
 */
type PlaybackOwnerRead = () => Promise<'composition' | 'arrangement' | null>;

async function rulesPlaybackOwner(): Promise<'composition' | 'arrangement' | null> {
  try {
    const { getPlaybackRuleEngine } = await import('./playback-rule-engine');
    return getPlaybackRuleEngine().getPlaybackOwner();
  } catch {
    return null;
  }
}

let playbackOwner: PlaybackOwnerRead = rulesPlaybackOwner;

export function _setCorePanePlaybackOwnerForTests(next: PlaybackOwnerRead | null): void {
  playbackOwner = next ?? rulesPlaybackOwner;
}

// ---------------------------------------------------------------------------------------------------------------
// Session state: arrange mode, redo depth (the core reports no redo top)
// ---------------------------------------------------------------------------------------------------------------

let arrangingProject: string | null = null;
const redoDepth = new Map<string, number>();
/** Bumped by every session change: a stem job's pending reload from the previous project never fires. */
let sessionGen = 0;

export function _resetCorePaneForTests(): void {
  arrangingProject = null;
  redoDepth.clear();
  sessionGen += 1;
  toolRunner = runCoreTool;
  playbackOwner = rulesPlaybackOwner;
  broadcaster = defaultBroadcast;
  stopListening?.();
  stopListening = null;
  stopRefreshingLayers();
}

/** A core project closed or another opened: the pane's session state is that project's. */
export function noteCorePaneSessionChanged(): void {
  stopRefreshingLayers();
  arrangingProject = null;
  redoDepth.clear();
  sessionGen += 1;
}

// ---------------------------------------------------------------------------------------------------------------
// Pushes
// ---------------------------------------------------------------------------------------------------------------

type Broadcast = (channel: string, payload: unknown) => void;

function defaultBroadcast(channel: string, payload: unknown): void {
  void import('electron')
    .then(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(channel, payload);
      }
    })
    .catch(() => undefined);
}

let broadcaster: Broadcast = defaultBroadcast;

export function _setCorePaneBroadcastForTests(next: Broadcast | null): void {
  broadcaster = next ?? defaultBroadcast;
}

function undoView(arrangementId: string, top: { label?: string | null } | null): ArrangementViewState['undo'] {
  return { canUndo: top !== null, canRedo: (redoDepth.get(arrangementId) ?? 0) > 0, undoLabel: top?.label ?? null, redoLabel: null };
}

/** `arrangement:doc-changed` with the core's document now (after any arrangement edit on core). */
async function pushDocChanged(source: string): Promise<void> {
  const read = await readCoreArrangement();
  const active = activeCoreDocument();
  if (!read.ok || !active) return;
  broadcaster('arrangement:doc-changed', {
    projectId: active.state.id,
    arrangementId: read.data.arrangementId,
    source,
    doc: read.data.doc,
    undo: undoView(read.data.arrangementId, read.data.undoTop),
  });
}

let stopListening: (() => void) | null = null;

const refreshHost: RefreshHost = {
  arranging: () => arrangingProject,
  changed: (projectId, state) => pushCoreStemsChanged(projectId, state),
  late: (projectId, layers) => {
    const project = activeCoreDocument()?.doc.project;
    if (!project || activeCoreDocument()?.state.id !== projectId) return;
    const names = layers.map(({ trackId }) => `"${findCoreTrack(project, trackId)?.track.name ?? trackId}"`);
    const more = names.length > 5 ? ` and ${names.length - 5} more` : '';
    const userMessage = `The song got to layers that are still being rendered: ${names.slice(0, 5).join(', ')}${more}. They come in as soon as they are ready.`;
    broadcaster('arrangement:playback-event', { type: 'error', stage: 'play', message: userMessage, userMessage });
  },
};

/** Play began without these layers of the song: they are rendered while it goes on. */
export const renderWhilePlaying = (left: readonly CoreLayer[]): void => renderTheRest(left, refreshHost);

/**
 * Agents' arrangement edits on core (the S-636 tools emit `arrangement:edited`) reach the pane as a doc-changed push,
 * as the legacy workspace's onChange does. Installed once at registration.
 */
export async function listenForCoreArrangementEdits(): Promise<void> {
  if (stopListening) return;
  const { DomainEventBus } = await import('./domain-event-bus');
  const bus = DomainEventBus.getInstance();
  const offEdits = bus.subscribe('arrangement:edited', (): void => {
    if (!activeCoreDocument()) return;
    void pushDocChanged('agent').catch(() => undefined);
  });
  const offChanges = bus.subscribe('core:document-changed', (event): void => {
    refreshArrangedLayers(String((event.payload as { projectId?: unknown }).projectId), refreshHost);
  });
  stopListening = (): void => {
    offEdits();
    offChanges();
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------------------------------------------

function stemsOf(s: CoreArrangementState | null): Pick<ArrangementViewState, 'stems' | 'stemCounts'> {
  if (!s) return { stems: {}, stemCounts: { total: 0, stale: 0, rendering: 0, upToDate: false, busy: false } };
  const stems: Record<string, ViewStemStatus> = {};
  for (const m of s.missingStems) stems[m.trackId] = 'missing';
  for (const t of s.tracks) stems[t.trackId] = t.missingStem ? 'missing' : t.stemFresh ? 'fresh' : 'stale';
  const c = coreStemCounts(s);
  return { stems, stemCounts: { total: c.total, stale: c.stale + c.missing, rendering: 0, upToDate: c.upToDate, busy: s.stemsLoading } };
}

/**
 * The legacy pipeline's `arrangement:stems-status` from the core's state: each layer the cue names with its stem
 * state (as the view's `stems` reads it) and the counts the pane's Render button reads.
 */
export function coreStemsStatusEvent(projectId: string, s: CoreArrangementState): ArrangementStemsStatusEvent {
  const { stems, stemCounts } = stemsOf(s);
  const sceneOf = new Map<string, string>();
  for (const m of s.missingStems) sceneOf.set(m.trackId, m.sceneId);
  for (const t of s.tracks) sceneOf.set(t.trackId, t.sceneId);
  const project = activeCoreDocument()?.doc.project;
  const layers = Object.entries(stems).map(([trackId, state]) => ({
    trackId,
    sceneId: sceneOf.get(trackId) ?? '',
    name: (project ? findCoreTrack(project, trackId)?.track.name : undefined) ?? '',
    state,
  }));
  return { projectId, layers, staleCount: stemCounts.stale, renderingCount: 0, upToDate: stemCounts.upToDate, rendering: false };
}

/**
 * A stem render on core registered stems (a Play that rendered what it needed, an export, an agent's
 * arrangement_play): the pane hears the layers' new states. Its view's `stems` change with them, and the lanes ask
 * for their waveforms again on that change (useLanePeaks); without it a Play that rendered every stem itself left the
 * lanes empty. Only for the project still open (a switch mid-render is another project's pane).
 */
export function pushCoreStemsChanged(projectId: string, s: CoreArrangementState): void {
  if (activeCoreDocument()?.state.id !== projectId) return;
  broadcaster('arrangement:stems-status', coreStemsStatusEvent(projectId, s));
}

/** The session ({@link sessionGen}) that waits for its files: a song opened meanwhile waits for its own. */
let waitingSession: number | null = null;

/**
 * The page says "Preparing…" while the engine reads the layers' files. The engine does not tell when it is done, so this
 * does. Files that do not come (a missing drive) are asked for ever more slowly, at last every five seconds.
 */
export async function tellWhenLoaded(projectId: string): Promise<void> {
  const session = sessionGen;
  if (waitingSession === session) return;
  waitingSession = session;
  const from = Date.now();
  try {
    while (session === sessionGen) {
      await new Promise((next) => setTimeout(next, Math.min(5_000, Math.max(200, (Date.now() - from) / 10))));
      if (session !== sessionGen) return;
      const s = await coreArrangementState();
      if (!s.ok) return;
      if (s.data.stemsLoading) continue;
      if (session === sessionGen) pushCoreStemsChanged(projectId, s.data);
      return;
    }
  } finally {
    if (waitingSession === session) waitingSession = null;
  }
}

/** `arrangement:getView` on a core project (`expected`: the project the window shows). */
export async function coreIpcView(expected?: unknown): Promise<Reply<ArrangementViewState>> {
  const active = activeCoreDocument();
  if (!active) return fail('The project document is not loaded yet.', 'NO_PROJECT');
  const projectId = active.state.id;
  if (typeof expected === 'string' && expected && expected !== projectId) return fail('The project is still switching.', 'PROJECT_MISMATCH');
  const which = coreProjectArrangementId(active.doc);
  const bpm = active.doc.project.tempo;
  const base = {
    projectId,
    newLayers: [],
    buildProgress: null,
    arrangeMode: arrangingProject === projectId,
    bpm,
    loopInstanceId: null,
    rowMuteLive: true,
    latencySeconds: heardDelaySeconds(),
  };
  if (!which.ok) {
    if (which.absence !== 'none') return fail(CORE_ARRANGEMENT_ABSENCE_WORDS[which.absence], which.absence === 'no-project' ? 'NO_PROJECT' : 'NO_ARRANGEMENT');
    // No arrangement yet: the pane offers "Start arrangement" (enterMode makes it).
    return {
      ok: true,
      data: {
        ...base,
        arrangements: [],
        selectedId: null,
        doc: null,
        catalog: coreSceneCatalog(active.doc.project),
        undo: { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null },
        stems: {},
        stemCounts: { total: 0, stale: 0, rendering: 0, upToDate: false, busy: false },
        built: false,
        owner: null,
        playing: false,
        positionSeconds: 0,
        loop: null,
      },
    };
  }
  const read = await readCoreArrangement();
  if (!read.ok) return fail(read.error, read.errorCode);
  const d = read.data;
  const st = await coreArrangementState();
  let s = st.ok ? st.data : null;
  const rules = await playbackOwner();
  // S-912: the core reports a layer's stem (missing, stale, fresh) only for the arrangement it has cued. A project
  // just opened has none cued, so the view said "no stems" and the pane offered no Render button: a migrated song
  // (every stem missing) showed empty lanes and nothing to press. Unless the arrangement plays, the view cues it (the
  // cue Play and Seek run: a setLoopRange naming it, the loop the core holds for it kept) and reads its stems.
  // r2: whatever the decks play. A cue is not a play (the core hands the output over only on arrangement.play), and
  // skipping it while a deck played left a song whose stems are all missing with no Render button (Steve, S-912 r2).
  if (s && !(s.built && s.arrangementId === d.arrangementId) && !s.playing) {
    const cued = await cueCoreArrangement(d.arrangementId);
    if (cued.ok) s = cued.data;
  }
  const built = !!s && s.built && s.arrangementId === d.arrangementId;
  const fpb = s && s.sampleRate > 0 ? (s.sampleRate * 60) / Math.max(1e-9, bpm) : null;
  const loop =
    built && s && s.loopRange && fpb
      ? { startBeat: s.loopRange.startFrame / fpb, endBeat: s.loopRange.endFrame / fpb, enabled: true }
      : { startBeat: 0, endBeat: d.summary.totalQn, enabled: false };
  // S-912: the legacy meaning (who plays), not the core's output holder ('composition' at rest).
  const owner = built && s?.playing && s.owner === 'arrangement' ? 'arrangement' : rules === 'arrangement' || rules === 'composition' ? rules : null;
  const listing = active.doc.arrangements?.find((a) => a.id === d.arrangementId);
  if (built && s?.stemsLoading) void tellWhenLoaded(projectId);
  return {
    ok: true,
    data: {
      ...base,
      arrangements: [{ id: d.arrangementId, name: listing?.name ?? d.summary.name, instanceCount: d.summary.instances.length, updatedAt: '' }],
      selectedId: d.arrangementId,
      doc: d.doc,
      catalog: d.catalog,
      undo: undoView(d.arrangementId, d.undoTop),
      ...stemsOf(built ? s : null),
      built,
      owner,
      playing: built && !!s?.playing,
      positionSeconds: built && s ? s.positionSeconds : 0,
      loop,
      ...(s && s.sampleRate > 0 ? { sampleRate: s.sampleRate } : {}),
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Edits
// ---------------------------------------------------------------------------------------------------------------

async function editResult(arrangementId: string, ok: boolean, label: string | undefined, extra: Partial<ArrangementEditResult> = {}): Promise<Reply<ArrangementEditResult>> {
  const read = await readCoreArrangement();
  const doc = read.ok ? read.data.doc : null;
  const top = read.ok ? read.data.undoTop : null;
  return { ok: true, data: { ok, doc, dropped: [], undo: undoView(arrangementId, top), ...(label ? { label } : {}), ...extra } };
}

/** `arrangement:applyOps` on a core project: ONE batch through the edit store (one undo step), based on the head read now. */
export function coreIpcApplyOps(arrangementId: string, ops: readonly Op[], label: string): Promise<Reply<ArrangementEditResult>> {
  return arrangementEditInTurn(() => applyOpsNow(arrangementId, ops, label));
}

async function applyOpsNow(arrangementId: string, ops: readonly Op[], label: string): Promise<Reply<ArrangementEditResult>> {
  const open = await openCoreArrangementStore('arrangement_apply_ops');
  if (!open.ok) return failOf(open.result);
  if (open.arrangementId !== arrangementId) return fail('That arrangement is not this project\'s.', 'NO_ARRANGEMENT');
  const r = await open.store.apply('arrangement_apply_ops', ops, label);
  if (!r.ok) return failOf(r.refused);
  const res = r.result;
  if (res.applied.length > 0) {
    redoDepth.set(arrangementId, 0);
    void pushDocChanged('edit').catch(() => undefined);
  }
  return {
    ok: true,
    data: {
      ok: res.applied.length > 0,
      doc: res.doc,
      dropped: res.dropped.map((x) => ({ op: x.op.op, reason: x.reason, ...(x.detail ? { detail: x.detail } : {}) })),
      undo: undoView(arrangementId, open.store.undoState().canUndo ? { label: open.store.undoState().undoLabel } : null),
      label,
    },
  };
}

function step(kind: 'undo' | 'redo' | 'undoRemote', arrangementId: string): Promise<Reply<ArrangementEditResult>> {
  return arrangementEditInTurn(() => stepNow(kind, arrangementId));
}

async function stepNow(kind: 'undo' | 'redo' | 'undoRemote', arrangementId: string): Promise<Reply<ArrangementEditResult>> {
  const which = coreProjectArrangementId();
  if (!which.ok) return fail(CORE_ARRANGEMENT_ABSENCE_WORDS[which.absence], 'NO_ARRANGEMENT');
  if (which.arrangementId !== arrangementId) return fail('That arrangement is not this project\'s.', 'NO_ARRANGEMENT');
  const before = await readCoreArrangement();
  const label = kind === 'undo' && before.ok ? before.data.undoTop?.label ?? undefined : undefined;
  const r = await toolRunner(kind === 'redo' ? 'arrangement_redo' : 'arrangement_undo', kind === 'undoRemote' ? { fromOtherDevice: true } : {});
  if (!r.success) {
    // Nothing to step is the legacy's empty result (ok: false, the document unchanged), not an error banner.
    if (r.error === 'no_change') {
      if (kind === 'redo') redoDepth.set(arrangementId, 0);
      return editResult(arrangementId, false, undefined);
    }
    return failOf(r);
  }
  if (kind === 'undo') redoDepth.set(arrangementId, (redoDepth.get(arrangementId) ?? 0) + 1);
  if (kind === 'redo') redoDepth.set(arrangementId, Math.max(0, (redoDepth.get(arrangementId) ?? 0) - 1));
  void pushDocChanged(kind).catch(() => undefined);
  const kept = typeof r.changes?.keptRemote === 'number' ? r.changes.keptRemote : 0;
  return editResult(arrangementId, true, kind === 'undoRemote' ? 'Undo the changes from another device' : label, kept > 0 ? { keptRemote: kept } : {});
}

export const coreIpcUndo = (arrangementId: string): Promise<Reply<ArrangementEditResult>> => step('undo', arrangementId);
export const coreIpcRedo = (arrangementId: string): Promise<Reply<ArrangementEditResult>> => step('redo', arrangementId);
/** "Undo these N": the latest batch from another device (a `seq` is not offered on core: no sync records chunk seqs). */
export const coreIpcUndoRemote = (arrangementId: string): Promise<Reply<ArrangementEditResult>> => step('undoRemote', arrangementId);

// ---------------------------------------------------------------------------------------------------------------
// Arrange mode, stems
// ---------------------------------------------------------------------------------------------------------------

/** When a stem job ends the pane reloads its view (`built`), as the legacy build announces. */
export function reloadWhenDone(r: OperationResult): void {
  const jobId = typeof r.changes?.jobId === 'string' ? r.changes.jobId : null;
  if (!jobId) return;
  const gen = sessionGen;
  void import('./job-manager')
    .then(({ JobManager }) => JobManager.getInstance().waitForCompletion(jobId, 20 * 60_000))
    .then(() => {
      // The project closed (or another opened) while the job ran: its reload is not this pane's any more.
      if (gen === sessionGen) broadcaster('arrangement:playback-event', { type: 'built', planId: '' });
    })
    .catch(() => undefined);
}

/** Compose stops (the composition and the arrangement never play together). */
export async function stopComposing(): Promise<void> {
  try {
    const { coreDeckStopAll } = await import('./core-deck-play');
    await coreDeckStopAll();
  } catch (err) {
    console.warn(`[CoreArrangementPane] the decks did not stop before arrange mode: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The page arranges `projectId` from now on, or composes again (null), whoever asked: its button or an agent's tool. */
export function setArranging(projectId: string | null): void {
  if (arrangingProject === projectId) return;
  arrangingProject = projectId;
  if (projectId === null) stopRefreshingLayers();
  broadcaster('arrangement:mode-changed', { projectId, arrangeMode: projectId !== null });
}

/** `arrangement:enterMode` on a core project: compose stops; arrangement_start's core path (make + stems job). */
export async function coreIpcEnterMode(expected?: unknown): Promise<Reply<ArrangementViewState>> {
  const active = activeCoreDocument();
  if (!active) return fail('The project document is not loaded yet.', 'NO_PROJECT');
  if (typeof expected === 'string' && expected && expected !== active.state.id) return fail('The project is still switching.', 'PROJECT_MISMATCH');
  await stopComposing();
  const r = await toolRunner('arrangement_start', {});
  if (!r.success) return failOf(r);
  setArranging(active.state.id);
  reloadWhenDone(r);
  return coreIpcView(expected);
}

/** `arrangement:leaveMode` on a core project: the arrangement stops (it stays cued). */
export async function coreIpcLeaveMode(): Promise<Reply<ArrangementViewState>> {
  const st = await coreArrangementState();
  if (st.ok && st.data.playing) await toolRunner('arrangement_stop', {});
  setArranging(null);
  return coreIpcView();
}

/**
 * Asked before a project is opened again after the engine ended by itself; the answer, run once it is open, cues its
 * arrangement again when the arrange editor was on it. The page then reads the view again: it still shows the
 * arrangement playing, and no engine is left to say that it stopped.
 */
export function arrangeAgainAfterRestart(): () => Promise<void> {
  const projectId = arrangingProject;
  return async () => {
    if (projectId === null) return;
    const r = await coreIpcEnterMode(projectId);
    if (!r.ok) broadcaster('arrangement:mode-changed', { projectId: null, arrangeMode: false });
    broadcaster('arrangement:playback-event', { type: 'built', planId: '' });
  };
}

async function prepUnderWay(): Promise<boolean> {
  try {
    const { getActiveRenderKind } = await import('./transition-render-lock');
    return getActiveRenderKind() === 'arrangement-prep';
  } catch {
    return false;
  }
}

/** `arrangement:renderStale` on a core project: the missing / stale layer stems, by arrangement_start's job. */
export async function coreIpcRenderStale(): Promise<Reply<{ started: boolean; stale: number; deferred?: 'playing' }>> {
  const which = coreProjectArrangementId();
  if (!which.ok) return fail(CORE_ARRANGEMENT_ABSENCE_WORDS[which.absence], 'NO_ARRANGEMENT');
  const st = await coreArrangementState();
  if (!st.ok) return fail(st.error, st.errorCode);
  const stale = st.data.built && st.data.arrangementId === which.arrangementId ? layersNeedingStems(st.data).length : 0;
  if (st.data.built && stale === 0) return { ok: true, data: { started: false, stale: 0 } };
  if (st.data.playing) return { ok: true, data: { started: false, stale, deferred: 'playing' } };
  // S-912 r2: a stems job already under way (a second press, or Play rendering them) is that job: never a second one
  // racing it for the render lock.
  if (await prepUnderWay()) return { ok: true, data: { started: false, stale } };
  const r = await toolRunner('arrangement_start', {});
  if (!r.success) return failOf(r);
  reloadWhenDone(r);
  return { ok: true, data: { started: true, stale } };
}

// ---------------------------------------------------------------------------------------------------------------
// Ruler loop, scene level
// ---------------------------------------------------------------------------------------------------------------

/** `arrangement:setLoopRange` on a core project: arrangement_set_loop's core handler; answers the view. */
export async function coreIpcSetLoopRange(loop: { startBeat: number; endBeat: number; enabled: boolean }): Promise<Reply<ArrangementViewState>> {
  const r = await toolRunner('arrangement_set_loop', loop.enabled ? { startBeat: loop.startBeat, endBeat: loop.endBeat } : { enabled: false });
  if (!r.success) return failOf(r);
  return coreIpcView();
}

/** S-593: `arrangement:setSceneGainsBypassed` ("Hear without") on a core project: arrangement_set_hear_without's core handler. */
export async function coreIpcSetHearWithout(on: boolean): Promise<Reply<true>> {
  const r = await toolRunner('arrangement_set_hear_without', { on });
  return r.success ? { ok: true, data: true } : failOf(r);
}

/** "Takes in order", and one section's take: `arrangement_assign_takes`, its reply in the button's shape. */
export async function coreIpcAssignTakes(req: AssignTakesRequest): Promise<Reply<AssignTakesOutcome>> {
  const { apply, sceneId, instanceId, take } = req;
  const r = await toolRunner('arrangement_assign_takes', { apply, scene: sceneId, instanceId, take });
  if (!r.success) return failOf(r);
  const { status, assignments, applied, dropped, pruned, summary } = r.changes as unknown as Omit<AssignTakesOutcome, 'groups'> & {
    assignments: AssignTakesOutcome['groups'];
  };
  return { ok: true, data: { status, groups: assignments, applied, dropped, pruned, summary } };
}

/** "Match scene levels" (`arrangement:normalizeKickLevels`): the tool's body, awaited (the button shows it is measuring). */
export async function coreIpcMatchSceneLevels(req: KickLevelsRequest): Promise<Reply<KickLevelsOutcome>> {
  const { matchCoreScenes } = await import('./core-scene-match');
  return matchCoreScenes(req, 'user');
}

/** `arrangement:setSceneGain` on a core project: arrangement_set_scene_gain's core handler (the scene strip). */
export async function coreIpcSetSceneGain(sceneId: string, gainDb: number | null): Promise<Reply<true>> {
  const r = await toolRunner('arrangement_set_scene_gain', { scene: sceneId, gainDb });
  return r.success ? { ok: true, data: true } : failOf(r);
}
